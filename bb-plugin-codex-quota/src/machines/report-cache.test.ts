import { expect, it } from "vitest";
import { createReportCache } from "./report-cache.js";
import { memorySummaries, recordedFixture } from "./machines.test-support.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { calendarModelCostSnapshot } from "../history/calendar/calendar-test-support.js";
import { comparisonReasons } from "../history/calendar/calendar-comparison.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { forEachSerial } from "../serial.js";

const now = Date.parse("2026-10-01T12:00:00Z");
const query: CalendarQuery = {
  group: "workspace",
  includeUncertain: true,
  scope: { kind: "host" },
  startDate: "2026-09-02",
  timezone: "UTC",
};
const deferred = () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise,
    resolve: () => {
      resolve(undefined);
    },
  };
};

it.each(["save", "removeQuery", "remove"] as const)(
  "retires a queued %s after its admission revision changes",
  async (operation) => {
    const storage = memorySummaries();
    const cache = createReportCache(storage, () => now);
    await cache.save("host_one", recordedFixture(query, now));
    const { get } = storage;
    const entered = deferred();
    const release = deferred();
    let hold = true;
    storage.get = async <T>(key: string) => {
      if (hold) {
        hold = false;
        entered.resolve();
        await release.promise;
      }
      return get<T>(key);
    };
    const waiting = cache.read("host_one", query);
    await entered.promise;
    let revision = 0;
    const fresh = recordedFixture(query, now);
    fresh.summary.totalTokens = 900;
    fresh.days[14].totalTokens = 900;
    fresh.days[14].classes = { state: "unavailable" };
    const next = cache.save("host_one", fresh, () => revision === 1);
    let retired;
    if (operation === "save") {
      retired = cache.save("host_one", recordedFixture(query, now), () => revision === 0);
    } else if (operation === "removeQuery") {
      retired = cache.removeQuery("host_one", query, () => revision === 0);
    } else {
      retired = cache.remove("host_one", () => revision === 0);
    }
    revision = 1;
    release.resolve();
    await Promise.all([waiting, next, retired]);
    const storedValue = await cache.read("host_one", query);
    expect(storedValue?.summary).toMatchObject({
      money: { capturedCost: 3 },
      totalTokens: 900,
    });
  },
);

it("requires the requested start to meet the compact cutoff even when cached days overlap", async () => {
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  const retained = { ...query, startDate: "2026-06-23" };
  await cache.save("host_one", recordedFixture(retained, now));
  const storedValue = await cache.read("host_one", { ...query, startDate: "2026-06-22" });
  expect(storedValue?.summary.totalTokens).toBe(600);
  expect(await cache.read("host_one", { ...query, startDate: "2026-06-21" })).toBeNull();
});

it("keeps only eight query payloads and reads chart totals from a legacy report with rankings", async () => {
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  await forEachSerial(
    Array.from({ length: 9 }, (_, n) => n),
    async (n) => {
      const q = { ...query, scope: { kind: "workspace" as const, workspace: `/workspace-${n}` } };
      await cache.save("host_one", recordedFixture(q, now));
    },
  );
  const keys = await storage.list();
  expect(keys).toHaveLength(9);
  expect(
    await cache.read("host_one", {
      ...query,
      scope: { kind: "workspace", workspace: "/workspace-0" },
    }),
  ).toBeNull();
  const latest = { ...query, scope: { kind: "workspace" as const, workspace: "/workspace-8" } };
  const key = requireFixtureValue(
    requireFixtureValue(
      await storage.get<string[]>(
        requireFixtureValue(keys.find((candidateKey) => candidateKey.endsWith("index"))),
      ),
    )[0],
  );
  const bodyKey = requireFixtureValue(keys.find((name) => name.endsWith(key)));
  const report = recordedFixture(latest, now);
  await storage.set(bodyKey, {
    ...report,
    ranking: [
      {
        attribution: "workspace-only",
        coverage: report.days[14].coverage,
        key: "/legacy-private-workspace",
        label: "/legacy-private-workspace",
        metadata: "recorded-workspace",
        money: report.summary.money,
        totalTokens: 600,
      },
    ],
    truncated: true,
  });
  const decoded = await cache.read("host_one", latest);
  expect(decoded?.summary).toMatchObject({ money: { capturedCost: 3 }, totalTokens: 600 });
  expect(decoded?.ranking).toEqual([]);
});

interface LegacyReportFixture {
  summary: Record<string, unknown>;
  days: Record<string, unknown>[];
  comparison: { prior: { summary: Record<string, unknown> } };
}

it("decodes legacy speed keys before both cache validation paths without deleting valid history", async () => {
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  await cache.save("host_one", recordedFixture(query, now));
  const entries = await storage.list();
  const key = requireFixtureValue(entries.find((candidateKey) => !candidateKey.endsWith("index")));
  const legacy = requireFixtureValue(await storage.get<LegacyReportFixture>(key));
  legacy.summary.speedTokens = "obsolete malformed bucket";
  legacy.days[14].speedTokens = { fast: "obsolete" };
  legacy.days[14].models = {
    named: [{ model: "legacy-named", speedTokens: false, totalTokens: 300 }],
    otherSpeedTokens: "obsolete",
    otherTokens: 0,
  };
  await storage.set(key, legacy);
  const report = await cache.read("host_one", query);
  expect(report?.summary.totalTokens).toBe(600);
  expect(report?.summary.money.capturedCost).toBe(3);
  expect(report?.days[14].models).toEqual({
    named: [{ model: "legacy-named", totalTokens: 300 }],
    otherTokens: 0,
  });
  expect(JSON.stringify(report)).not.toMatch(/speedTokens|otherSpeedTokens/u);
  const unrelated = { ...query, timezone: "Europe/Paris" };
  await cache.removeQuery("host_one", unrelated);
  expect(await storage.get(key)).toEqual(legacy);
  const storedValue = await cache.read("host_one", query);
  expect(storedValue?.summary.totalTokens).toBe(600);
});

it.each([-1, 601])("rejects genuine malformed legacy model attribution %s", async (tokens) => {
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  await cache.save("host_one", recordedFixture(query, now));
  const entries = await storage.list();
  const key = requireFixtureValue(entries.find((candidateKey) => !candidateKey.endsWith("index")));
  const legacy = requireFixtureValue(await storage.get<LegacyReportFixture>(key));
  legacy.days[14].models = {
    named: [{ model: "legacy-named", totalTokens: tokens }],
    otherTokens: 0,
  };
  legacy.days[14].speedTokens = "ignored";
  await storage.set(key, legacy);
  expect(await cache.read("host_one", query)).toBeNull();
});

it("preserves captured model money and comparison summaries through legacy cache decoding", async () => {
  const storage = memorySummaries();
  const cache = createReportCache(storage, () => now);
  const compared = { ...query, comparison: true, includeUncertain: false };
  const original = calendarModelCostSnapshot(compared);
  requireFixtureValue(original.comparison).reasons = comparisonReasons(
    original,
    requireFixtureValue(original.comparison).prior,
  );
  await cache.save("host_one", original);
  const entries = await storage.list();
  const key = requireFixtureValue(entries.find((candidateKey) => !candidateKey.endsWith("index")));
  const legacy = requireFixtureValue(await storage.get<LegacyReportFixture>(key));
  legacy.comparison.prior.summary.speedTokens = { malformed: true };
  legacy.summary.speedTokens = null;
  legacy.days[14].speedTokens = -1;
  await storage.set(key, legacy);
  const decoded = await cache.read("host_one", compared);
  expect(decoded).toEqual(original);
  expect(decoded?.days[14].money.capturedCost).toBe(323.7267296);
  expect(decoded?.days[14].modelCosts).toEqual(original.days[14].modelCosts);
  await cache.removeQuery("host_one", { ...compared, timezone: "Europe/Paris" });
  expect(await storage.get(key)).toEqual(legacy);
});

it.each([-1, Number.MAX_SAFE_INTEGER + 1, "600"])(
  "rejects malformed legacy scalar totals %s rather than accepting obsolete buckets",
  async (totalTokens) => {
    const storage = memorySummaries();
    const cache = createReportCache(storage, () => now);
    await cache.save("host_one", recordedFixture(query, now));
    const entries = await storage.list();
    const key = requireFixtureValue(
      entries.find((candidateKey) => !candidateKey.endsWith("index")),
    );
    const legacy = requireFixtureValue(await storage.get<LegacyReportFixture>(key));
    legacy.days[14].totalTokens = totalTokens;
    legacy.days[14].speedTokens = { fast: 0, normal: 600, ultrafast: 0 };
    await storage.set(key, legacy);
    expect(await cache.read("host_one", query)).toBeNull();
  },
);

it("prefers the cached report with more overlapping days over a more recent 1-day overlap", async () => {
  const storage = memorySummaries();
  const dec4 = Date.parse("2026-12-04T12:00:00Z");
  const cache = createReportCache(storage, () => dec4);
  const olderPrevious = { ...query, startDate: "2026-10-05" };
  const newerLatest = { ...query, startDate: "2026-11-04" };
  await cache.save("host_one", recordedFixture(olderPrevious, dec4));
  await cache.save("host_one", recordedFixture(newerLatest, dec4));
  const selected = await cache.read("host_one", { ...query, startDate: "2026-10-06" });
  expect(selected?.query.startDate).toBe("2026-10-05");
});
