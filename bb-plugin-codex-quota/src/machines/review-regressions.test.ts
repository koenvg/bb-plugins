import { expect, it, vi } from "vitest";
import { reportsSchema } from "./machines-contract.js";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../plugin/server.js";
import { createReportCache } from "./report-cache.js";
import { combineReports, navigationBounds } from "./combined-report.js";
import { memorySummaries, recordedFixture, reportsFixture } from "./machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { latestStart } from "../history/calendar/calendar-time.js";
import { calendarReportSchema } from "../history/calendar/calendar-contract.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const now = Date.UTC(2026, 9, 1, 12);
const query: CalendarQuery = {
  group: "workspace",
  includeUncertain: true,
  scope: { kind: "host" },
  startDate: latestStart(now, "UTC"),
  timezone: "UTC",
};
it("keeps token detail from active machines when another has no recorded tokens", () => {
  const data = reportsFixture(query, now);
  const empty = data.machines[1].report;
  if (empty.state === "unavailable") {
    throw new Error("Fixture must be available");
  }
  empty.days[14].totalTokens = 0;
  empty.days[14].classes = { state: "unavailable" };
  expect(combineReports(data, query)?.days[0].classes).toEqual({ state: "unavailable" });
  expect(combineReports(data, query)?.days[14].classes).toEqual({
    cacheRead: 200,
    cacheWrite: 0,
    input: 40,
    output: 360,
    reasoning: 100,
    state: "available",
  });
  empty.days[14].totalTokens = 1;
  expect(combineReports(data, query)?.days[14].classes).toEqual({ state: "unavailable" });
});
it("physically removes expired summaries and indices after restart", async () => {
  const storage = memorySummaries();
  await createReportCache(storage, () => now).save("host_one", recordedFixture(query, now));
  const entries = await storage.list();
  expect(entries.length).toBe(2);
  const restarted = createReportCache(storage, () => Date.UTC(2027, 9, 1));
  expect(await restarted.read("host_one", query)).toBeNull();
  expect(await storage.list()).toEqual([]);
});
it("prunes expired reports for enrolled machines during a catalog pass", async () => {
  const storage = memorySummaries();
  await createReportCache(storage, () => now).save("host_one", recordedFixture(query, now));
  await createReportCache(storage, () => Date.UTC(2027, 9, 1)).pruneMachines(new Set(["host_one"]));
  expect(await storage.list()).toEqual([]);
});
it("rejects joint accepted and uncertain sums even when each subtotal is safe", () => {
  const data = reportsFixture(query, now);
  for (const row of data.machines) {
    if (row.report.state === "unavailable") {
      throw new Error("Fixture must be available");
    }
    const { report } = row;
    const day = requireFixtureValue(report.days.at(14));
    day.totalTokens = 4e15;
    day.classes = {
      cacheRead: 0,
      cacheWrite: 0,
      input: 4e15,
      output: 0,
      reasoning: 0,
      state: "available",
    };
    day.uncertain = { records: 1, totalTokens: 1e15 };
    report.summary.totalTokens = 4e15;
    report.summary.uncertain = { records: 1, totalTokens: 1e15 };
    expect(calendarReportSchema.safeParse(report).success).toBe(true);
  }
  expect(() => combineReports(data, query)).toThrow();
});
it.each([false, true])(
  "fences concurrent report saves until a public collector RPC settles, failure=%s",
  async (failure) => {
    let connected = true;
    let finish!: () => void;
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: async ({ method, input }) => {
        if (method === "calendarReport") {
          return recordedFixture(input as CalendarQuery, Date.now());
        }
        if (method === "collectorControl") {
          const gate = Promise.withResolvers<undefined>();
          finish = () => {
            gate.resolve(undefined);
          };
          await gate.promise;
          if (failure) {
            throw new Error("Synthetic failure");
          }
          return {
            collector: "missing",
            reason: "not-configured",
            state: "not-configured",
            storage: "unconfigured",
            writer: "unconfirmed",
          };
        }
        throw new Error(`Unexpected synthetic RPC ${method}`);
      },
      pluginId: "codex-quota",
      sdk: {
        hosts: {
          get: () =>
            resolveSyncFixture(() =>
              makeHostResponse({
                id: "host_one",
                status: connected ? "connected" : "disconnected",
              }),
            ),
          list: () =>
            resolveSyncFixture(() => [
              makeHostResponse({
                id: "host_one",
                status: connected ? "connected" : "disconnected",
              }),
            ]),
        },
      },
    });
    await plugin(bb);
    try {
      const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_one" })) as {
        generation: number;
      };
      const request = {
        prepare: false,
        query: { ...query, startDate: latestStart(Date.now(), "UTC") },
        refresh: false,
      };
      await harness.behavior.callRpc("machineReports", request);
      const action = harness.behavior.callRpc("collectorControl", {
        action: "pause",
        generation: selection.generation,
        hostId: "host_one",
      });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      await harness.behavior.callRpc("machineReports", request);
      finish();
      await action;
      connected = false;
      const offline = (await harness.behavior.callRpc("machineReports", request)) as {
        machines: { cached: boolean; report: { state: string } }[];
      };
      expect(offline.machines[0].cached).toBe(false);
      expect(offline.machines[0].report.state).toBe("unavailable");
    } finally {
      await harness.lifecycle.dispose();
    }
  },
);

it("merges model IDs across machines while retaining an older report remainder", () => {
  const data = reportsFixture(query, now);
  const reports = data.machines.map((row) => row.report);
  if (reports.some((row) => row.state === "unavailable")) {
    throw new Error("Fixture unavailable");
  }
  const [first] = reports;
  if (first.state === "unavailable") {
    throw new Error("Fixture unavailable");
  }
  first.days[14].models = { named: [{ model: "gpt-5", totalTokens: 400 }], otherTokens: 100 };
  const day = requireFixtureValue(requireFixtureValue(combineReports(data, query)).days.at(14));
  expect(day.totalTokens).toBe(1200);
  expect(day.models).toEqual({
    named: [{ model: "gpt-5", totalTokens: 400 }],
    otherTokens: 100,
  });
  const [, second] = reports;
  if (second.state === "unavailable") {
    throw new Error("Fixture unavailable");
  }
  second.days[14].models = {
    named: [
      { model: "gpt-5", totalTokens: 300 },
      { model: "gpt-6", totalTokens: 300 },
    ],
    otherTokens: 0,
  };
  expect(requireFixtureValue(combineReports(data, query)).days[14].models).toEqual({
    named: [
      { model: "gpt-5", totalTokens: 700 },
      { model: "gpt-6", totalTokens: 300 },
    ],
    otherTokens: 100,
  });
});

it("merges new captured model money with an old cached report without inferring names", async () => {
  const data = reportsFixture(query, now);
  const [first, second] = data.machines.map((row) => row.report);
  if (first.state === "unavailable" || second.state === "unavailable") {
    throw new Error("Fixture unavailable");
  }
  const empty = {
    capturedCost: null,
    pricedRecords: 0,
    reason: "missing-prices" as const,
    records: 0,
    state: "unavailable" as const,
  };
  first.days[14].money = {
    capturedCost: 4,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  };
  first.days[14].modelCosts = {
    named: [
      {
        model: "A",
        money: { capturedCost: 4, pricedRecords: 1, reason: "ok", records: 1, state: "available" },
      },
    ],
    other: empty,
    unknown: empty,
  };
  second.days[14].activeEntities = 1;
  first.days[14].activeEntities = 1;
  first.summary.money = { ...first.days[14].money };
  second.summary.activeEntities = 1;
  first.summary.activeEntities = 1;
  second.days[14].money = { ...first.days[14].money, capturedCost: 3 };
  second.summary.money = { ...second.days[14].money };
  second.days[14].models = { named: [{ model: "A", totalTokens: 600 }], otherTokens: 0 };
  data.machines[1].cached = true;
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  await cache.save("host_one", first);
  await cache.save("host_two", second);
  const newReport = await cache.read("host_one", query);
  const oldReport = await cache.read("host_two", query);
  if (!newReport || !oldReport) {
    throw new Error("Cache unavailable");
  }
  data.machines[0].report = newReport;
  data.machines[1].report = oldReport;
  const combined = requireFixtureValue(combineReports(data, query));
  expect(combined.incomplete).toBe(true);
  expect(combined.days[14].money.capturedCost).toBe(7);
  expect(combined.days[14].modelCosts).toEqual({
    named: [
      {
        model: "A",
        money: { capturedCost: 4, pricedRecords: 1, reason: "ok", records: 1, state: "available" },
      },
    ],
    other: empty,
    unknown: { capturedCost: 3, pricedRecords: 1, reason: "ok", records: 1, state: "available" },
  });
});
it("caps model dollars again across machines and withholds unsafe sums without losing tokens", () => {
  const data = reportsFixture(query, now);
  for (let machine = 0; machine < 2; machine += 1) {
    const { report } = data.machines[machine];
    if (report.state === "unavailable") {
      throw new Error("Fixture unavailable");
    }
    const day = requireFixtureValue(report.days.at(14));
    const empty = {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices" as const,
      records: 0,
      state: "unavailable" as const,
    };
    day.money = {
      capturedCost: 5,
      pricedEntities: 1,
      pricedRecords: 5,
      reason: "ok",
      records: 5,
      state: "available",
    };
    day.modelCosts = {
      named: Array.from({ length: 5 }, (_, n) => ({
        model: `model-${machine * 5 + n}`,
        money: {
          capturedCost: 1,
          pricedRecords: 1,
          reason: "ok" as const,
          records: 1,
          state: "available" as const,
        },
      })),
      other: empty,
      unknown: empty,
    };
  }
  const day = requireFixtureValue(requireFixtureValue(combineReports(data, query)).days.at(14));
  expect(day.money.capturedCost).toBe(10);
  expect(day.modelCosts?.named.map((row) => row.model)).toEqual([
    "model-0",
    "model-1",
    "model-2",
    "model-3",
    "model-4",
    "model-5",
    "model-6",
    "model-7",
  ]);
  expect(day.modelCosts?.other).toEqual({
    capturedCost: 2,
    pricedRecords: 2,
    reason: "ok",
    records: 2,
    state: "available",
  });
  for (const machine of data.machines) {
    if (machine.report.state === "unavailable") {
      throw new Error("Fixture unavailable");
    }
    const value = requireFixtureValue(machine.report.days.at(14));
    value.money = {
      ...value.money,
      capturedCost: Number.MAX_SAFE_INTEGER,
      pricedRecords: 1,
      records: 1,
    };
    requireFixtureValue(value.modelCosts).named = [
      {
        model: "same",
        money: {
          capturedCost: Number.MAX_SAFE_INTEGER,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
    ];
  }
  const unsafe = requireFixtureValue(requireFixtureValue(combineReports(data, query)).days.at(14));
  expect(unsafe.money).toMatchObject({ capturedCost: null, reason: "unsafe-sum" });
  expect(unsafe.modelCosts?.named[0]).toEqual({
    model: "same",
    money: {
      capturedCost: null,
      pricedRecords: 2,
      reason: "unsafe-sum",
      records: 2,
      state: "unavailable",
    },
  });
  expect(unsafe.totalTokens).toBe(1200);
});
it("exposes a strict saved-only report RPC without host dispatch", async () => {
  const call = vi.fn((request: { input: unknown }) =>
    resolveSyncFixture(() => recordedFixture(request.input as CalendarQuery, Date.now())),
  );
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: call,
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: (input) =>
          resolveSyncFixture(() => makeHostResponse({ id: input.hostId, status: "connected" })),
        list: () =>
          resolveSyncFixture(() => [
            makeHostResponse({ id: "host_one", status: "connected" }),
            makeHostResponse({ id: "host_two", status: "connected" }),
          ]),
      },
    },
  });
  await plugin(bb);
  const q = { ...query, startDate: latestStart(Date.now(), "UTC") };
  try {
    await harness.behavior.callRpc("machineReports", { prepare: false, query: q, refresh: false });
    call.mockClear();
    const saved = await harness.behavior.callRpc("machineReportSnapshot", { query: q });
    expect(combineReports(reportsSchema.parse(saved), q)?.summary).toMatchObject({
      capturedCost: 6,
      totalTokens: 1200,
    });
    expect(call.mock.calls).toEqual([]);
    await expect(
      harness.behavior.callRpc("machineReportSnapshot", { prepare: true, query: q }),
    ).rejects.toThrow();
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("recomputes previous and next for cached overlapping reports against the requested range", () => {
  const dec2 = Date.UTC(2026, 11, 2, 18);
  const dec3 = Date.UTC(2026, 11, 3, 12);
  const bounds = navigationBounds(dec3, "UTC");
  const yesterdayQuery: CalendarQuery = { ...query, startDate: "2026-11-03" };
  const previousQuery: CalendarQuery = { ...query, startDate: "2026-10-05" };
  const yesterday = recordedFixture(yesterdayQuery, dec2);
  yesterday.next = false;
  yesterday.previous = true;
  yesterday.compactFrom = "2026-09-20T00:00:00.000Z";
  const cachedFromYesterday = {
    cache: "saved" as const,
    machines: [
      {
        cached: true,
        machine: { id: "host_one", name: "MacBook", status: "disconnected" as const },
        preparation: { progress: "ready", state: "settled" as const },
        report: yesterday,
      },
    ],
    truncated: false,
  };
  const fromYesterday = combineReports(cachedFromYesterday, previousQuery, bounds);
  expect(fromYesterday?.next).toBe(true);
  expect(fromYesterday?.previous).toBe(false);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(dec3);
    const withDefaultBounds = combineReports(cachedFromYesterday, previousQuery);
    expect(withDefaultBounds?.next).toBe(true);
    expect(withDefaultBounds?.previous).toBe(false);
  } finally {
    vi.useRealTimers();
  }

  const latestQuery: CalendarQuery = { ...query, startDate: "2026-11-04" };
  const olderCached = recordedFixture({ ...query, startDate: "2026-10-06" }, dec2);
  olderCached.next = true;
  olderCached.previous = false;
  olderCached.compactFrom = "2026-08-25T00:00:00.000Z";
  const liveLatest = recordedFixture(latestQuery, dec3);
  liveLatest.next = false;
  liveLatest.previous = true;
  const onLatest = combineReports(
    {
      cache: "saved",
      machines: [
        {
          cached: false,
          machine: { id: "host_one", name: "MacBook", status: "connected" },
          preparation: { progress: "ready", state: "settled" },
          report: liveLatest,
        },
        {
          cached: true,
          machine: { id: "host_two", name: "Build server", status: "disconnected" },
          preparation: { progress: "ready", state: "settled" },
          report: olderCached,
        },
      ],
      truncated: false,
    },
    latestQuery,
    bounds,
  );
  expect(onLatest?.next).toBe(false);
  expect(onLatest?.previous).toBe(true);
});
