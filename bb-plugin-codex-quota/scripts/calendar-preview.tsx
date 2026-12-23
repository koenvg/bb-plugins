// Public SDK React fixture. All RPCs are synthetic. No installed BB or live sources.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  calendarEmptySnapshot,
  calendarMixedMagnitudeSnapshot,
  calendarModelCostSnapshot,
  calendarSnapshot,
} from "../src/history/calendar/calendar-test-support.js";
import type { CalendarQuery } from "../src/history/calendar/calendar-contract.js";
import type { MachineReports } from "../src/machines/machines-contract.js";
import { emptyActivity } from "../src/activity/activity-contract.js";
import { accountsFixture, quotaFixture } from "../src/machines/machines.test-support.js";
import { importUnavailable } from "../src/history/import/import-contract.js";
import { latestStart, shiftDate } from "../src/history/calendar/calendar-time.js";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";
import { fixtureReply } from "../src/fixture-reply.test-support.js";

const state = new URLSearchParams(location.search).get("state") ?? "partial";
const now = Date.parse("2026-10-01T12:00:00Z");
const latestRange = latestStart(now, "UTC");
const RealDate = Date;
// Freeze the app clock, but leave browser timers and rendering real.
globalThis.Date = class extends RealDate {
  constructor(...args: [] | [string | number]) {
    super(args.length ? args[0] : now);
  }
  static now() {
    return now;
  }
} as DateConstructor;
const errors: string[] = [];
window.addEventListener("error", (event) => errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));
const calls: {
  method: string;
  input: unknown;
}[] = [];
const pending: (() => void)[] = [];
let generation = 1;
let reportCalls = 0;
let selection = { generation, hostId: "host_a" as string | null };
const record = (method: string, input: unknown) => calls.push({ input, method });
const accounts = accountsFixture(now);
accounts.machines = [
  { id: "host_a", name: "Host A", status: "connected" },
  { id: "host_b", name: "Host B", status: state === "offline" ? "disconnected" : "connected" },
];
accounts.accounts[0].machines = ["host_a", "host_b"];
const allowance = quotaFixture(state === "stale" ? now - 600_000 : now, 42);
const allowanceCases: Record<
  string,
  {
    balance: string;
    windows: typeof allowance.snapshot.general;
  }
> = {
  "allowance-large": {
    balance: "12345678901234567890123456789012.9999999999999",
    windows: allowance.snapshot.general.map((window, index) =>
      index === 0 ? { ...window, name: `W${"w".repeat(23)}` } : window,
    ),
  },
  "allowance-weekly": { balance: "40247.4094100000", windows: allowance.snapshot.general.slice(1) },
  "allowance-zero": { balance: "000.0000", windows: [] },
};
const allowanceCase = allowanceCases[state];
const general = allowanceCase?.windows ?? allowance.snapshot.general;
accounts.accounts[0].quota = {
  ...allowance,
  snapshot: {
    ...allowance.snapshot,
    additional: [
      {
        name: "GPT-5.3-Codex-Spark",
        windows: allowance.snapshot.general.map((window, index) => ({
          ...window,
          remainingPercent: index ? 91 : 84,
          resetAt: new Date(Date.parse(window.resetAt) + 80 * 60_000).toISOString(),
        })),
      },
    ],
    bankedResets: 2,
    bindingRemainingPercent: general[0]?.remainingPercent ?? null,
    bindingWindowId: general[0]?.id ?? null,
    credits: { balance: allowanceCase?.balance ?? "740.25", kind: "balance" },
    general,
  },
};
if (state === "allowance-dual") {
  accounts.accounts.push(
    {
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_a",
      machines: ["host_a"],
      provider: "antigravity",
      quota: {
        reason: "ok",
        snapshot: {
          additional: [
            {
              name: "Claude and GPT models",
              windows: [
                {
                  id: "primary_window",
                  name: "5 hours",
                  remainingPercent: 84,
                  resetAt: new Date(now + 7_200_000).toISOString(),
                },
                {
                  id: "secondary_window",
                  name: "7 days",
                  remainingPercent: 92,
                  resetAt: new Date(now + 86_400_000).toISOString(),
                },
              ],
            },
          ],
          bankedResets: null,
          bindingRemainingPercent: 99,
          bindingWindowId: "primary_window",
          general: [
            {
              id: "primary_window",
              name: "5 hours",
              remainingPercent: 99,
              resetAt: new Date(now + 7_200_000).toISOString(),
            },
            {
              id: "secondary_window",
              name: "7 days",
              remainingPercent: 100,
              resetAt: null,
            },
          ],
          observedAt: new Date(now).toISOString(),
          plan: null,
        },
        state: "fresh",
      },
    },
    {
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_b",
      machines: ["host_b"],
      provider: "antigravity",
      quota: { reason: "auth-required", snapshot: null, state: "unavailable" },
    },
  );
}
const emptySnapshot = (query: CalendarQuery) => {
  const view = calendarEmptySnapshot(
    query,
    ["inactive", "mixed-magnitude"].includes(state) ? "observed-inactivity" : "unknown",
  );
  view.previous = query.startDate > shiftDate(latestRange, -60);
  view.next = query.startDate < latestRange;
  if (state === "filter-edges") {
    view.days[0].coverage = { ...view.days[0].coverage, state: "observed-inactivity", zero: true };
  }
  return view;
};
const applyMoneyFixture = function applyMoneyFixture(
  view: ReturnType<typeof calendarSnapshot>,
): void {
  let amount;
  if (state === "tiny") {
    amount = Number.MIN_VALUE;
  } else if (state === "huge" || state === "cost-underflow") {
    amount = Number.MAX_SAFE_INTEGER;
  } else if (state === "partial") {
    amount = 287.24;
  } else {
    amount = 0.39813160000000003;
  }
  if (state !== "no-prices") {
    view.days[14].money = {
      capturedCost: amount,
      pricedEntities: 1,
      pricedRecords: 1,
      reason: "missing-prices",
      records: 60,
      state: "partial",
    };
    view.summary.money = { ...view.days[14].money };
  }
  if (state === "cost-underflow") {
    view.days[15] = {
      ...view.days[14],
      date: view.days[15].date,
      money: { ...view.days[14].money, capturedCost: Number.MIN_VALUE },
    };
    view.summary.totalTokens = 1200;
    view.summary.money = { ...view.summary.money, pricedRecords: 2, records: 120 };
  }
};
const applyCacheHeavyFixture = function applyCacheHeavyFixture(
  view: ReturnType<typeof calendarSnapshot>,
): void {
  // Representative cache-heavy distribution for visual inspection; no account data.
  const totals = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 320, 160, 0, 0, 0, 0, 0, 80, 0, 0, 60, 745, 1040, 640, 610,
    450, 330, 190,
  ];
  for (const [index, day] of view.days.entries()) {
    const total = totals[index] * 1_000_000;
    day.totalTokens = total;
    day.excludedTokens = 0;
    day.activeEntities = total > 0 ? 1 : 0;
    day.uncertain = { records: 0, totalTokens: 0 };
    if (total > 0) {
      const input = Math.floor(total * 0.032);
      const output = Math.floor(total * 0.008);
      const cacheWrite = Math.floor(total * 0.0005);
      day.classes = {
        cacheRead: total - input - output - cacheWrite,
        cacheWrite,
        input,
        output,
        reasoning: Math.floor(output * 0.4),
        state: "available",
      };
      day.coverage = { ...view.days[14].coverage, state: "observed", zero: false };
      day.money = {
        capturedCost: total / 1_000_000,
        pricedEntities: 1,
        pricedRecords: 1,
        reason: "ok",
        records: 1,
        state: "available",
      };
    } else {
      day.classes = { state: "unavailable" };
      day.money = {
        capturedCost: null,
        pricedEntities: 0,
        pricedRecords: 0,
        reason: "missing-prices",
        records: 0,
        state: "unavailable",
      };
    }
  }
  const records = totals.filter((total) => total > 0).length;
  view.summary = {
    activeEntities: 1,
    excludedTokens: 0,
    money: {
      capturedCost: totals.reduce((sum, total) => sum + total, 0),
      pricedEntities: 1,
      pricedRecords: records,
      reason: "ok",
      records,
      state: "available",
    },
    totalTokens: totals.reduce((sum, total) => sum + total, 0) * 1_000_000,
    uncertain: { records: 0, totalTokens: 0 },
  };
};
const applyModelFixture = function applyModelFixture(
  view: ReturnType<typeof calendarSnapshot>,
): void {
  if (state === "models" || state === "cache-heavy") {
    for (const day of view.days) {
      const first = Math.floor(day.totalTokens * 0.6);
      day.models = {
        named: day.totalTokens
          ? [
              { model: "gpt-5.4", totalTokens: first },
              { model: "gpt-5.3-codex", totalTokens: day.totalTokens - first },
            ]
          : [],
        otherTokens: 0,
      };
    }
  }
  if (state === "model-totals") {
    for (const day of view.days) {
      const first = Math.floor(day.totalTokens / 6);
      day.models = {
        named: day.totalTokens
          ? [
              {
                model: "gpt-6.1",
                totalTokens: first,
              },
              {
                model: "gpt-6.1-sol",
                totalTokens: day.totalTokens - first,
              },
            ]
          : [],
        otherTokens: 0,
      };
    }
  }
  if (state === "unknown-models") {
    for (const day of view.days) {
      delete day.models;
    }
  }
  if (state === "filter-edges") {
    const { 14: day } = view.days;
    day.models = {
      named: [
        { model: "Unknown model", totalTokens: 100 },
        { model: "Other models", totalTokens: 100 },
        { model: "unknown", totalTokens: 100 },
        { model: "tiny.[model]", totalTokens: 1 },
        { model: `long-model.${"x".repeat(117)}`, totalTokens: 199 },
      ],
      otherTokens: 50,
    };
    day.uncertain = { records: 1, totalTokens: 300 };
    view.summary.uncertain = { records: 1, totalTokens: 300 };
    view.days[0].coverage = { ...view.days[0].coverage, state: "observed-inactivity", zero: true };
  }
  if (state === "tooltip-max") {
    const { 14: day } = view.days;
    view.summary.totalTokens = 3000;
    day.totalTokens = 3000;
    day.models = {
      named: Array.from({ length: 8 }, (_, index) => ({
        model: `model-${index}-${"x".repeat(120)}`,
        totalTokens: 300,
      })),
      otherTokens: 300,
    };
    day.uncertain = { records: 1, totalTokens: 300 };
    view.summary.uncertain = { ...day.uncertain };
  }
  if (state === "model-costs") {
    const { 14: day } = view.days;
    day.money = {
      capturedCost: 10,
      pricedEntities: 2,
      pricedRecords: 2,
      reason: "missing-prices",
      records: 60,
      state: "partial",
    };
    const empty = {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices" as const,
      records: 0,
      state: "unavailable" as const,
    };
    day.modelCosts = {
      named: [
        {
          model: "A",
          money: {
            capturedCost: 4,
            pricedRecords: 1,
            reason: "missing-prices",
            records: 59,
            state: "partial",
          },
        },
        {
          model: "B",
          money: {
            capturedCost: 6,
            pricedRecords: 1,
            reason: "ok",
            records: 1,
            state: "available",
          },
        },
      ],
      other: empty,
      unknown: empty,
    };
    day.models = {
      named: [
        { model: "A", totalTokens: 500 },
        { model: "B", totalTokens: day.totalTokens - 500 },
      ].filter((row) => row.totalTokens > 0),
      otherTokens: 0,
    };
    view.summary.money = { ...day.money };
  }
};
const snapshot = function snapshot(query: CalendarQuery) {
  if (state === "mixed-magnitude") {
    return calendarMixedMagnitudeSnapshot(query);
  }
  if (state === "cost-distilled") {
    return calendarModelCostSnapshot(query);
  }
  if (state === "filter-uncertain-only") {
    const view = emptySnapshot(query);
    view.days[14].uncertain = { records: 1, totalTokens: 300 };
    view.summary.uncertain = { records: 1, totalTokens: 300 };
    return view;
  }
  if (state === "unknown" || state === "inactive") {
    return emptySnapshot(query);
  }
  const view = calendarSnapshot(query, state === "stale" ? now - 600_000 : now);
  if (query.includeUncertain && state === "partial") {
    view.days[14].uncertain = { records: 3, totalTokens: 300 };
    view.summary.uncertain = { records: 3, totalTokens: 300 };
  }
  applyMoneyFixture(view);
  if (state === "expired") {
    view.days[14].classes = { state: "unavailable" };
  }
  if (state === "huge") {
    view.summary.totalTokens = Number.MAX_SAFE_INTEGER;
    view.days[14].totalTokens = Number.MAX_SAFE_INTEGER;
  }
  if (state === "cache-heavy") {
    applyCacheHeavyFixture(view);
  }
  view.previous = query.startDate > shiftDate(latestRange, -60);
  view.next = query.startDate < latestRange;
  applyModelFixture(view);
  return view;
};
const missing = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
};
const preparation: MachineReports["machines"][number]["preparation"] = ["stale", "retry"].includes(
  state,
)
  ? { progress: "", reason: "storage-unavailable" as const, state: "unavailable" as const }
  : { progress: "ready", state: "settled" as const };
const options = {
  rpc: {
    historicalImport: async (input: unknown) => {
      record("historicalImport", input);
      if (
        (
          input as {
            command: {
              action: string;
            };
          }
        ).command.action !== "status"
      ) {
        throw new Error("Only synthetic import status is allowed");
      }
      if (state === "settings") {
        const gate = Promise.withResolvers<undefined>();
        pending.push(() => {
          gate.resolve(undefined);
        });
        await gate.promise;
      }
      return importUnavailable("not-configured");
    },
    historyReadiness: async (input: unknown) => {
      record("historyReadiness", input);
      if (state === "settings") {
        const gate = Promise.withResolvers<undefined>();
        pending.push(() => {
          gate.resolve(undefined);
        });
        await gate.promise;
      }
      return missing;
    },
    machineAccountsV2: fixtureReply((input: unknown) => {
      record("machineAccountsV2", input);
      return accounts;
    }),
    machinePreparation: fixtureReply((input: unknown) => {
      record("machinePreparation", input);
      return preparation;
    }),
    machineReportSnapshot: fixtureReply((input: unknown): MachineReports => {
      record("machineReportSnapshot", input);
      return { cache: "saved", machines: [], truncated: false };
    }),
    machineReports: async (input: unknown): Promise<MachineReports> => {
      record("machineReports", input);
      const { query } = input as {
        query: CalendarQuery;
      };
      reportCalls += 1;
      if (state === "loading") {
        return Promise.race([]);
      }
      if (state === "stale" && reportCalls > 1) {
        throw new Error("Synthetic failed refresh");
      }
      if (state === "cancel" && query.startDate === shiftDate(latestRange, -30)) {
        const gate = Promise.withResolvers<undefined>();
        pending.push(() => {
          gate.resolve(undefined);
        });
        await gate.promise;
      }
      const unavailable =
        state === "unavailable" ||
        (state === "retry" && reportCalls === 1) ||
        (state === "latest" && query.startDate !== latestRange);
      return {
        cache: "saved",
        machines: accounts.machines.map((machine, index) => {
          let report;
          if (unavailable) {
            let reason: "storage-incompatible" | "range-unavailable" | "host-offline" =
              "host-offline";
            if (state === "unavailable") {
              reason = "storage-incompatible";
            } else if (state === "latest") {
              reason = "range-unavailable";
            }
            report = { reason, state: "unavailable" as const };
          } else {
            report = index === 0 || state === "offline" ? snapshot(query) : emptySnapshot(query);
          }
          return { cached: state === "offline" && index === 1, machine, preparation, report };
        }),
        truncated: false,
      };
    },
    selectHost: fixtureReply((input: unknown) => {
      record("selectHost", input);
      return (selection = {
        generation: (generation += 1),
        hostId: (
          input as {
            hostId: string | null;
          }
        ).hostId,
      });
    }),
    selection: fixtureReply((input: unknown) => {
      record("selection", input);
      return selection;
    }),
  },
  sdk: {
    hosts: {
      list: fixtureReply(() =>
        ["a", "b"].map((id) => ({
          createdAt: 0,
          detectedKind: null,
          id: `host_${id}`,
          kind: null,
          kindOverride: null,
          lastRejectedProtocolVersion: null,
          lastSeenAt: null,
          lifecycle: {
            message: null,
            pendingLog: "",
            phase: "active" as const,
            suspendedAt: null,
            teardown: null,
          },
          machineProviderId: null,
          maxPermissionMode: "full" as const,
          model: null,
          name: `Host ${id.toUpperCase()}`,
          notifyWhenOffline: null,
          os: null,
          ownerThreadId: null,
          route: null,
          status: "connected" as const,
          type: "persistent" as const,
          updatedAt: 0,
          warnWhenOffline: false,
        })),
      ),
    },
  },
};
const app = await loadPluginApp(() => import("../src/plugin/app.js"));
const owner = renderSlot(
  requireFixtureValue(app.appOverlays.find((item) => item.id === "quota-refresh")),
  {},
  options,
);
let page: ReturnType<typeof renderSlot>;
const show = function show(settings: boolean) {
  page?.lifecycle.unmount();
  page?.container.remove();
  page = settings
    ? renderSlot(app.settingsSections[0], {}, options)
    : renderSlot(app.navPanels[0], { subPath: "" }, options);
  page.container.dataset.bbPlugin = "codex-quota";
  requireFixtureValue(document.querySelector("#root")).append(page.container);
};
const controls = document.createElement("nav");
controls.setAttribute("aria-label", "Synthetic fixture controls");
for (const [label, action] of [
  ["Show usage settings", () => show(true)],
  ["Show chart", () => show(false)],
  [
    "Release pending responses",
    () => {
      for (const resolve of pending.splice(0)) {
        resolve();
      }
    },
  ],
] as const) {
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", action);
  controls.append(button);
}
document.body.prepend(controls);
Object.assign(window, {
  calendarFixture: {
    calls,
    dispose: () => {
      page.lifecycle.unmount();
      owner.lifecycle.unmount();
    },
    errors,
    pending: () => pending.length,
  },
});
show(false);
