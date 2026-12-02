import { emptyActivity } from "../activity/activity-contract.js";
import { calendarSnapshot } from "../history/calendar/calendar-test-support.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import type { MachineAccounts, Machine, MachineReports } from "./machines-contract.js";
import type { SummaryStorage } from "./report-cache.js";

export const resolveSyncFixture = function resolveSyncFixture<T>(
  compute: () => T,
): Promise<Awaited<T>> {
  try {
    return Promise.resolve(compute());
  } catch (error) {
    return Promise.reject(error);
  }
};

export const memorySummaries = function memorySummaries(): SummaryStorage {
  const rows = new Map<string, unknown>();
  return {
    delete: (key) => {
      rows.delete(key);
      return Promise.resolve();
    },
    get: <T>(key: string) =>
      resolveSyncFixture(() => structuredClone(rows.get(key)) as T | undefined),
    list: (prefix = "") =>
      resolveSyncFixture(() => [...rows.keys()].filter((key) => key.startsWith(prefix))),
    set: (key, value) =>
      resolveSyncFixture(() => {
        rows.set(key, structuredClone(value));
      }),
  };
};
export const quotaFixture = function quotaFixture(now: number, percent = 63) {
  return {
    reason: "ok" as const,
    snapshot: {
      additional: [],
      bankedResets: 0,
      bindingRemainingPercent: percent,
      bindingWindowId: "primary_window",
      general: [
        {
          id: "primary_window",
          name: "5 hours",
          remainingPercent: percent,
          resetAt: new Date(now + 7_200_000).toISOString(),
        },
        {
          id: "secondary_window",
          name: "7 days",
          remainingPercent: 72,
          resetAt: new Date(now + 86_400_000).toISOString(),
        },
      ],
      observedAt: new Date(now).toISOString(),
      plan: "plus" as const,
    },
    state: "fresh" as const,
  };
};
export const machineFixture = (
  id = "host_one",
  status: Machine["status"] = "connected",
): Machine => ({ id, name: id === "host_one" ? "MacBook" : "Build server", status });
export const accountsFixture = function accountsFixture(
  now = Date.now(),
  multiple = false,
): MachineAccounts {
  const machines = [machineFixture(), machineFixture("host_two")];
  return {
    accounts: multiple
      ? machines.map((machine, index) => ({
          activity: emptyActivity("unavailable"),
          identity: "verified",
          key: `account-${index + 1}`,
          machines: [machine.id],
          provider: "codex",
          quota: quotaFixture(now, index ? 38 : 63),
        }))
      : [
          {
            activity: emptyActivity("unavailable"),
            identity: "verified",
            key: "account-shared",
            machines: machines.map((machine) => machine.id),
            provider: "codex",
            quota: quotaFixture(now),
          },
        ],
    machines,
    truncated: false,
  };
};
export const recordedFixture = function recordedFixture(query: CalendarQuery, now: number) {
  const report = calendarSnapshot(query, now);
  report.summary.activeEntities = 1;
  const priced = {
    capturedCost: 3,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "ok" as const,
    records: 1,
    state: "available" as const,
  };
  report.summary.money = priced;
  report.days[14].activeEntities = 1;
  report.days[14].money = priced;
  report.truncated = false;
  return report;
};
export const reportsFixture = function reportsFixture(
  query: CalendarQuery,
  now = Date.now(),
): MachineReports {
  return {
    cache: "saved",
    machines: [machineFixture(), machineFixture("host_two")].map((machine) => ({
      cached: false,
      machine,
      preparation: { progress: "ready", state: "settled" },
      report: recordedFixture(query, now),
    })),
    truncated: false,
  };
};
