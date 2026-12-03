import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, legacyQuotaView, quotaViewSchema } from "../quota/contract.js";
import { activityViewSchema, emptyActivity } from "../activity/activity-contract.js";
import {
  maintenanceRequestSchema,
  maintenanceResultSchema,
} from "../history/collector-maintenance-contract.js";
import { createCollectorMaintenance } from "../history/collector-maintenance-routing.js";

import {
  historyReadinessSchema,
  historyUnavailable,
  historyRequestSchema,
  collectorRequestSchema,
} from "../history/history-contract.js";
import { createSelectedHost } from "../selection/selected-host.js";
import { createIdentityHistoryCall } from "../history/identity/identity-server.js";
import { importRequestSchema, importViewSchema } from "../history/import/import-contract.js";
import { createImportHandler } from "../history/import/import-routing.js";
import {
  calendarQuerySchema,
  calendarReportSchema,
  calendarUnavailable,
  sameCalendarQuery,
} from "../history/calendar/calendar-contract.js";
import {
  preparationRequestSchema,
  preparationSchema,
  preparationUnavailable,
} from "../history/report-preparation-contract.js";
import { createMachineCoordinator } from "../machines/machines-server.js";
import {
  accountsRequestSchema,
  accountsSchema,
  antigravityAccountsRequestSchema,
  legacyAccountsSchema,
  reportsRequestSchema,
  reportsSchema,
} from "../machines/machines-contract.js";
import type { HistoryRequest } from "../history/history-contract.js";

const hostIdSchema = z.string().min(1).max(128);
const generationSchema = z.number().int().min(0).max(1_000_000_000);
const selectionSchema = z
  .object({ generation: generationSchema, hostId: hostIdSchema.nullable() })
  .strict();

export const rpcContract = defineRpcContract({
  activity: {
    input: z
      .object({
        generation: generationSchema,
        hostId: hostIdSchema,
        refresh: z.boolean().optional(),
      })
      .strict(),
    output: activityViewSchema,
  },
  calendarReport: {
    input: historyRequestSchema.extend({ query: calendarQuerySchema }),
    output: calendarReportSchema,
  },
  collectorControl: { input: collectorRequestSchema, output: historyReadinessSchema },
  collectorMaintenance: { input: maintenanceRequestSchema, output: maintenanceResultSchema },
  historicalImport: { input: importRequestSchema, output: importViewSchema },
  historyReadiness: { input: historyRequestSchema, output: historyReadinessSchema },
  machineAccounts: { input: accountsRequestSchema, output: legacyAccountsSchema },
  machineAccountsV2: { input: accountsRequestSchema, output: accountsSchema },
  machineAntigravityAccounts: { input: antigravityAccountsRequestSchema, output: accountsSchema },
  machinePreparation: {
    input: z.object({ refresh: z.boolean() }).strict(),
    output: preparationSchema,
  },
  machineReportSnapshot: {
    input: z.object({ query: calendarQuerySchema }).strict(),
    output: reportsSchema,
  },
  machineReports: { input: reportsRequestSchema, output: reportsSchema },
  ping: {
    input: z.object({ hostId: hostIdSchema }).strict(),
    output: z.object({ reachable: z.boolean() }).strict(),
  },
  read: {
    input: z
      .object({
        generation: generationSchema,
        hostId: hostIdSchema,
        refresh: z.boolean().optional(),
      })
      .strict(),
    output: quotaViewSchema,
  },
  reportPreparation: { input: preparationRequestSchema, output: preparationSchema },
  selectHost: {
    input: z.object({ hostId: hostIdSchema.nullable() }).strict(),
    output: selectionSchema,
  },
  selection: { input: z.null(), output: selectionSchema },
});

const unavailable = (
  reason: "no-selection" | "foreign-host" | "selection-changed" | "host-offline" | "unsupported",
) => ({ reason, snapshot: null, state: "unavailable" as const });

const isUnknownHostMethod = (error: unknown, method: string): boolean =>
  error instanceof Error &&
  "status" in error &&
  error.status === 502 &&
  "body" in error &&
  typeof error.body === "object" &&
  error.body !== null &&
  "code" in error.body &&
  error.body.code === "command_failed" &&
  error.message === `unknown host method "${method}"`;

export default function plugin(bb: BbPluginApi) {
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const session = createSelectedHost({
    async enrolled(hostId) {
      const host = await bb.sdk.hosts.get({ hostId });
      return host.id === hostId && host.type === "persistent" && host.lifecycle.phase === "active"
        ? host
        : null;
    },
  });
  bb.onDispose(() => session.dispose());
  const historyCall = createIdentityHistoryCall(
    bb,
    (hostId, signal, input) => hostClient.call("historyReadiness", input, { hostId, signal }),
    (hostId, signal, input) => hostClient.call("reportPreparation", input, { hostId, signal }),
  );
  const enrolledMachine = async (hostId: string) => {
    try {
      const host = await bb.sdk.hosts.get({ hostId });
      return host.id === hostId && host.type === "persistent" && host.lifecycle.phase === "active"
        ? { id: host.id, name: host.name.slice(0, 256) || "Machine", status: host.status }
        : null;
    } catch {
      return null;
    }
  };
  const machines = createMachineCoordinator({
    antigravity: async (hostId, input, signal) => {
      try {
        return {
          quota: await hostClient.call("antigravityQuota", input, { hostId, signal }),
          supported: true as const,
        };
      } catch (error) {
        if (signal.aborted || !isUnknownHostMethod(error, "antigravityQuota")) {
          throw error;
        }
        return { supported: false as const };
      }
    },
    get: enrolledMachine,
    list: async () => {
      const hosts = await bb.sdk.hosts.list();
      return hosts
        .filter((host) => host.type === "persistent" && host.lifecycle.phase === "active")
        .map((host) => ({
          id: host.id,
          name: host.name.slice(0, 256) || "Machine",
          status: host.status,
        }));
    },
    observe: async (hostId, input, signal) => {
      const options = { hostId, signal };
      try {
        return await hostClient.call("accountObservationV2", input, options);
      } catch (error) {
        // BB rejects an unknown method before running a host handler or reading quota.
        if (signal.aborted || !isUnknownHostMethod(error, "accountObservationV2")) {
          throw error;
        }
        return hostClient.call("accountObservation", input, options);
      }
    },
    prepare: (hostId, signal, refresh) => historyCall.prepare(hostId, signal, refresh),
    report: (hostId, input, signal) => hostClient.call("calendarReport", input, { hostId, signal }),
    storage: bb.storage.kv,
  });
  bb.onDispose(() => machines.dispose());
  const maintenance = createCollectorMaintenance({
    get: (hostId) => bb.sdk.hosts.get({ hostId }),
    mutate: (hostId, work) => machines.mutate(hostId, work),
    readiness: historyCall,
    repair: (hostId, signal) =>
      hostClient.call("collectorMaintenance", { operation: "repair-existing" }, { hostId, signal }),
  });
  bb.onDispose(() => maintenance.dispose());
  const readHistory = (input: HistoryRequest) =>
    session.request(input, {
      call: (signal) => historyCall(input.hostId, signal),
      schema: historyReadinessSchema,
      unavailable: historyUnavailable,
    });
  bb.rpc.register(rpcContract, {
    activity: (input) =>
      session.request(input, {
        call: (signal) =>
          hostClient.call(
            "activity",
            { refresh: input.refresh === true },
            { hostId: input.hostId, signal },
          ),
        errorReason: "host-offline",
        schema: activityViewSchema,
        timeoutMs: 12_000,
        unavailable: emptyActivity,
      }),
    calendarReport: (input) => {
      const query = structuredClone(input.query);
      return session.request(input, {
        call: async (signal) => {
          const result = await hostClient.call("calendarReport", query, {
            hostId: input.hostId,
            signal,
          });
          return result.state === "unavailable" || sameCalendarQuery(result.query, query)
            ? result
            : calendarUnavailable("unsupported");
        },
        schema: calendarReportSchema,
        unavailable: calendarUnavailable,
      });
    },
    collectorControl: (input) =>
      session.request(input, {
        call: (signal) =>
          machines.mutate(input.hostId, () =>
            Promise.try(() => {
              signal.throwIfAborted();
              return hostClient.call(
                "collectorControl",
                {
                  action: input.action,
                  ...(input.confirmation ? { confirmation: input.confirmation } : {}),
                },
                { hostId: input.hostId, signal },
              );
            }),
          ),
        schema: historyReadinessSchema,
        unavailable: historyUnavailable,
      }),
    collectorMaintenance: (input) => maintenance.run(input),
    historicalImport: createImportHandler({
      call: (hostId, signal, input) => {
        const call = () =>
          Promise.try(() => {
            signal.throwIfAborted();
            return hostClient.call("historicalImport", input, { hostId, signal });
          });
        return input.command.action === "status" ? call() : machines.mutate(hostId, call);
      },
      prepare: readHistory,
      sdk: bb.sdk,
      session,
    }),
    historyReadiness: readHistory,
    machineAccounts: async (input) => {
      const result = await machines.accounts(input);
      return {
        ...result,
        accounts: result.accounts
          .filter((account) => account.provider === "codex")
          .map(({ provider: _provider, ...account }) => ({
            ...account,
            identity:
              account.identity === "verified" ? ("verified" as const) : ("unknown" as const),
            quota: legacyQuotaView(account.quota),
          })),
      };
    },
    machineAccountsV2: (input) => machines.accounts(input),
    machineAntigravityAccounts: (input) => machines.antigravityAccounts(input),
    machinePreparation: ({ refresh }) => machines.preparation(refresh),
    machineReportSnapshot: ({ query }) => machines.lastKnown(query),
    machineReports: (input) => machines.reports(input),
    async ping({ hostId }) {
      try {
        const host = await bb.sdk.hosts.get({ hostId });
        if (host.id !== hostId) {
          return { reachable: false };
        }
        return await hostClient.call("ping", null, { hostId });
      } catch {
        return { reachable: false };
      }
    },
    read: (input) =>
      session.request(input, {
        call: (signal) =>
          hostClient.call(
            "quota",
            { refresh: input.refresh === true },
            { hostId: input.hostId, signal },
          ),
        errorReason: "host-offline",
        schema: quotaViewSchema,
        unavailable,
      }),
    reportPreparation: (input) =>
      session.request(input, {
        call: (signal) => historyCall.prepare(input.hostId, signal, input.refresh),
        schema: preparationSchema,
        timeoutMs: 12_000,
        unavailable: preparationUnavailable,
      }),
    selectHost: ({ hostId }) => session.select(hostId),
    selection: () => Promise.resolve(session.selection()),
  });
}
