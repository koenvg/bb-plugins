import { createNativeUsage } from "./native/native-usage.js";
import { createAntigravityUsage } from "./native/antigravity-usage.js";
import { createHostDayCache, readHostCalendar } from "./calendar/calendar-host.js";
import { calendarUnavailable } from "./calendar/calendar-contract.js";
import type { CalendarQuery, CalendarReport } from "./calendar/calendar-contract.js";
import { historyUnavailable } from "./history-contract.js";
import type { HistoryReadiness, CollectorAction, LegacyConfirmation } from "./history-contract.js";
import { createImportOperation } from "./import/import-host.js";
import type { ImportContext } from "./import/import-host.js";
import { importUnavailable } from "./import/import-contract.js";
import type { ImportCommand, ImportView } from "./import/import-contract.js";
import { createHistoryMaintenance } from "./history-maintenance.js";
import type { HistoryDependencies, HistoryReadContext } from "./history-maintenance.js";
import { abortable } from "../activity/activity-cancellation.js";
import { prepareHostReport } from "./report-preparation-host.js";
import type { hostPreparationSchema } from "./report-preparation-contract.js";
import type { z } from "zod";
import { maintenanceUnavailable } from "./collector-maintenance-contract.js";
import type { RepairResult } from "./collector-maintenance-contract.js";

export type { HistoryReadContext } from "./history-maintenance.js";

export interface HostHistory {
  read: (context: HistoryReadContext) => Promise<HistoryReadiness>;
  repairExisting: (context: HistoryReadContext) => Promise<RepairResult>;
  report: (query: CalendarQuery, context: HistoryReadContext) => Promise<CalendarReport>;
  prepare?: (context: HistoryReadContext) => Promise<z.infer<typeof hostPreparationSchema>>;
  control: (
    action: CollectorAction,
    context: HistoryReadContext,
    confirmation?: LegacyConfirmation,
  ) => Promise<HistoryReadiness>;
  controlImport: (command: ImportCommand, context: ImportContext) => Promise<ImportView>;
  dispose: () => void;
}

/** Own the history queue, cancellation and import epochs, not the caller. */
export const createHostHistory = function createHostHistory(
  deps: HistoryDependencies = {},
): HostHistory {
  let queue = Promise.resolve<unknown>(null);
  const lifecycle = new AbortController();
  const dayCache = createHostDayCache();
  const nativeSources = [
    createNativeUsage({
      home: deps.codexHome,
      lines: deps.nativeLines,
      now: deps.now,
      read: deps.nativeRead,
    }),
    createAntigravityUsage({
      home: deps.antigravityHome,
      lines: deps.antigravityLines ?? deps.nativeLines,
      now: deps.now,
      read: deps.antigravityRead,
      storage: deps.storage,
    }),
  ];
  const maintenance = createHistoryMaintenance(deps);
  const importOperation = createImportOperation({
    bodyRead: deps.bodyRead,
    now: deps.now,
    storage: deps.storage,
  });
  const importControllers = new Map<string, AbortController>();
  const importEpochs = new Map<string, number>();
  const serialize = <T, C extends { signal: AbortSignal }>(
    context: C,
    work: (context: C) => Promise<T>,
    canceled: T,
    drain = false,
  ): Promise<T> => {
    const signal = AbortSignal.any([context.signal, lifecycle.signal]);
    const scoped = { ...context, signal };
    const result = queue.then(() => (signal.aborted ? canceled : work(scoped)));
    // Cancellation releases the caller, not the database queue. Even an uncooperative
    // adapter must finish before another operation can enter storage.
    queue = result.catch(() => null);
    // Import callers hold worker leases and must wait for actual database cleanup.
    return drain ? result : abortable(result, signal, canceled);
  };
  return {
    control: (action, context, confirmation) =>
      serialize(
        context,
        (scoped) => maintenance(scoped, action, confirmation),
        historyUnavailable("selection-changed"),
      ),
    controlImport: (command, context) => {
      if (command.action === "cancel" && !context.signal.aborted && !lifecycle.signal.aborted) {
        importEpochs.set(context.hostId, (importEpochs.get(context.hostId) ?? 0) + 1);
        importControllers.get(context.hostId)?.abort();
      }
      const epoch = importEpochs.get(context.hostId) ?? 0;
      return serialize(
        context,
        async (scoped) => {
          const controller = new AbortController();
          if ((importEpochs.get(scoped.hostId) ?? 0) !== epoch) {
            controller.abort();
          }
          const signal = AbortSignal.any([scoped.signal, controller.signal]);
          importControllers.set(scoped.hostId, controller);
          try {
            return await importOperation(command, { ...scoped, signal });
          } finally {
            if (importControllers.get(scoped.hostId) === controller) {
              importControllers.delete(scoped.hostId);
            }
          }
        },
        importUnavailable("selection-changed"),
        true,
      );
    },
    dispose() {
      dayCache.clear();
      lifecycle.abort();
      void queue
        .finally(async () => {
          for (const source of nativeSources) {
            await source.dispose();
          }
        })
        .catch(() => undefined);
    },
    prepare: (context) =>
      serialize(context, (scoped) => prepareHostReport(scoped, deps, nativeSources), {
        reason: "selection-changed",
        state: "unavailable",
      } as const),
    read: (context) =>
      serialize(context, (scoped) => maintenance(scoped), historyUnavailable("selection-changed")),
    repairExisting: (context) =>
      serialize(
        context,
        (scoped) => maintenance.repairExisting(scoped),
        maintenanceUnavailable(
          "canceled",
          context.signal.aborted || lifecycle.signal.aborted ? "not-started" : "may-have-run",
        ),
      ),
    report: (query, context) =>
      serialize(
        context,
        (scoped) => readHostCalendar({ ...scoped, calendar: query }, { ...deps, dayCache }),
        calendarUnavailable("selection-changed"),
      ),
  };
};
