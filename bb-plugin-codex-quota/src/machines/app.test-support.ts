import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { vi } from "vitest";
import { accountsFixture, machineFixture, reportsFixture } from "./machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import type { MachineAccounts, MachineReports } from "./machines-contract.js";
import type { CalendarQuery, CalendarReport } from "../history/calendar/calendar-contract.js";
import type { QuotaStatus } from "../quota/contract.js";
import { emptyActivity } from "../activity/activity-contract.js";
import { importUnavailable } from "../history/import/import-contract.js";

export const metadataFixture = function metadataFixture(
  ids = ["host_a", "host_b"],
  quota?: QuotaStatus,
): MachineAccounts {
  const machines = ids.map((id, index) => ({
    ...machineFixture(id),
    name: `Host ${String.fromCodePoint(65 + index)}`,
  }));
  return quota
    ? {
        accounts: [
          {
            activity: emptyActivity("unavailable"),
            identity: "verified",
            key: "shared",
            machines: ids,
            provider: "codex",
            quota,
          },
        ],
        machines,
        truncated: false,
      }
    : {
        accounts: machines.map((machine) => ({
          activity: emptyActivity("auth-required"),
          identity: "unknown",
          key: `unknown-${machine.id}`,
          machines: [machine.id],
          provider: "codex",
          quota: { reason: "auth-required", snapshot: null, state: "unavailable" },
        })),
        machines,
        truncated: false,
      };
};
export const reportFixture = function reportFixture(
  report: CalendarReport,
  id = "host_a",
): MachineReports {
  return {
    cache: "saved",
    machines: [
      {
        cached: false,
        machine: { id, name: "Host A", status: "connected" },
        preparation: { progress: "ready", state: "settled" },
        report,
      },
    ],
    truncated: false,
  };
};
export const missingHistory = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
} as const;
export const dashboardFixture = async function dashboardFixture() {
  const app = await loadPluginApp(() => import("../plugin/app.js"));
  const data = accountsFixture();
  const machineAccounts = vi.fn((_input: unknown): Promise<unknown> => Promise.resolve(data));
  const machineReports = vi.fn((input: unknown): Promise<unknown> =>
    resolveSyncFixture(() => reportsFixture((input as { query: CalendarQuery }).query)),
  );
  const machineReportSnapshot = vi.fn((_input: unknown): Promise<unknown> =>
    Promise.resolve({ cache: "saved", machines: [], truncated: false }),
  );
  const machinePreparation = vi.fn((_input: unknown): Promise<unknown> =>
    Promise.resolve({ progress: "ready", state: "settled" }),
  );
  let generation = 0;
  const selectHost = vi.fn((input: unknown) =>
    resolveSyncFixture(() => ({
      generation: (generation += 1),
      hostId: (input as { hostId: string }).hostId,
    })),
  );
  const historyReadiness = vi.fn((_input: unknown): Promise<unknown> =>
    Promise.resolve(missingHistory),
  );
  const historicalImport = vi.fn((_input: unknown): Promise<unknown> =>
    resolveSyncFixture(() => importUnavailable("not-configured")),
  );
  const collectorControl = vi.fn((_input: unknown): Promise<unknown> =>
    Promise.resolve(missingHistory),
  );
  const options = {
    rpc: {
      collectorControl,
      historicalImport,
      historyReadiness,
      machineAccountsV2: machineAccounts,
      machinePreparation,
      machineReportSnapshot,
      machineReports,
      selectHost,
    },
  };
  const page = () => renderSlot(app.navPanels[0], { subPath: "" }, options);
  const settings = () => renderSlot(app.settingsSections[0], {}, options);
  return { app, data, machineAccounts, options, page, settings, ...options.rpc };
};
