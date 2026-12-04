import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../../plugin/host.js";
import { createHostHistory } from "../history-host.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import {
  initializeHistory,
  projectCompactRecord,
  excludeCompactIdentity,
} from "../storage/history-projection.js";
import { maintainHistory } from "../storage/history-retention.js";
import { usageRecordSchema } from "../collection/usage-record.js";
import type { CalendarQuery } from "./calendar-contract.js";
import { importedUsage } from "../import/import-parser.js";
import { acceptIdentityBatch, reconcileIdentity } from "../identity/identity-storage.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
const now = Date.parse("2026-10-01T12:00:00Z");
const query: CalendarQuery = {
  group: "workspace",
  scope: { kind: "host" },
  startDate: "2026-09-01",
  timezone: "UTC",
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
const fixture = async function fixture(clock = now) {
  const root = await mkdtemp(join(tmpdir(), "bbp21-money-"));
  roots.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "history"), { recursive: true });
  const path = join(dataDir, "history/usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(clock).toISOString(), false);
  maintainHistory(db, clock);
  const history = createHostHistory({ now: () => clock });
  const harness = experimental_createHostEntryHarness(
    createQuotaHostEntry({
      auth: () => Promise.reject(new Error("Money report must not read auth")),
      history,
      read: () => Promise.reject(new Error("Money report must not read quota")),
    }),
    { experimental_paths: { dataDir, tempDir: join(root, "temp") } },
  );
  return {
    db,
    harness,
    path,
    read: (input = query) => harness.experimental_call("calendarReport", input),
  };
};
const put = function put(
  db: HistoryDatabase,
  n: number,
  workspace: string,
  capturedCost: number | null,
  occurredAt = "2026-09-15T12:00:00.000Z",
  details: {
    model?: string;
    totalTokens?: number;
  } = {},
) {
  const record = usageRecordSchema.parse({
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    capturedCost,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 4,
    model: "synthetic",
    occurredAt,
    outputTokens: 6,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 3,
    sessionId: "synthetic",
    totalTokens: 10,
    version: 1,
    workspace,
    ...details,
  });
  projectCompactRecord(db, record);
};
it("reports captured dollars by model independently of token ranking and missing prices", async () => {
  const f = await fixture();
  put(f.db, 1, "/a", 4, undefined, { model: "A" });
  put(f.db, 2, "/b", 6, undefined, { model: "B" });
  put(f.db, 3, "/a", null, undefined, { model: "A" });
  f.db.close();
  const result = await f.read();
  expect(result).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        date: "2026-09-15",
        modelCosts: {
          named: [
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
            {
              model: "A",
              money: {
                capturedCost: 4,
                pricedRecords: 1,
                reason: "missing-prices",
                records: 2,
                state: "partial",
              },
            },
          ],
          other: {
            capturedCost: null,
            pricedRecords: 0,
            reason: "missing-prices",
            records: 0,
            state: "unavailable",
          },
          unknown: {
            capturedCost: null,
            pricedRecords: 0,
            reason: "missing-prices",
            records: 0,
            state: "unavailable",
          },
        },
      }),
    ]),
    summary: { money: { capturedCost: 10 } },
  });
  await f.harness.experimental_dispose();
});
it("caps money by captured dollars, includes zero-token prices, and directly sums known overflow", async () => {
  const f = await fixture();
  for (let n = 0; n < 10; n += 1) {
    put(f.db, n + 1, "/many", n + 1, undefined, {
      model: `model-${n}`,
      totalTokens: n === 9 ? 0 : 10,
    });
  }
  put(f.db, 11, "/many", Number.MIN_VALUE, undefined, { model: "tiny" });
  f.db.close();
  const report = await f.read();
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }
  const { 14: day } = report.days;
  expect(day.money).toMatchObject({ capturedCost: 55, pricedRecords: 11, records: 11 });
  expect(day.modelCosts?.named.map((row) => [row.model, row.money.capturedCost])).toEqual([
    ["model-9", 10],
    ["model-8", 9],
    ["model-7", 8],
    ["model-6", 7],
    ["model-5", 6],
    ["model-4", 5],
    ["model-3", 4],
    ["model-2", 3],
  ]);
  expect(day.modelCosts?.other).toEqual({
    capturedCost: 3,
    pricedRecords: 3,
    reason: "ok",
    records: 3,
    state: "available",
  });
  expect(day.models?.named.map((row) => row.model)).not.toContain("model-9");
  await f.harness.experimental_dispose();
});
it("withholds model identities at logical detail expiry before maintenance", async () => {
  const f = await fixture();
  put(f.db, 1, "/old", 0.125, "2026-08-05T12:00:00.000Z", { model: "expired" });
  f.db.close();
  const report = await f.read({ ...query, startDate: "2026-08-02" });
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }
  expect(report.days[3].modelCosts).toEqual({
    named: [],
    other: {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices",
      records: 0,
      state: "unavailable",
    },
    unknown: {
      capturedCost: 0.125,
      pricedRecords: 1,
      reason: "ok",
      records: 1,
      state: "available",
    },
  });
  expect(report.summary.money.capturedCost).toBe(0.125);
  await f.harness.experimental_dispose();
});
it("does not erase subnormal Other or Unknown prices beside large named subtotals", async () => {
  const f = await fixture();
  for (let n = 0; n < 8; n += 1) {
    put(f.db, n + 1, "/large", 1e9, undefined, { model: `large-${n}` });
  }
  put(f.db, 9, "/tiny", Number.MIN_VALUE, undefined, { model: "tiny" });
  put(f.db, 10, "/unknown", Number.MIN_VALUE);
  f.db
    .prepare("UPDATE usage_compact SET detail_available=0 WHERE event_id=?")
    .run("00000000-0000-4000-8000-000000000010");
  f.db.close();
  const report = await f.read();
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }
  expect(report.days[14].money.capturedCost).toBe(8e9);
  expect(report.days[14].modelCosts?.other).toEqual({
    capturedCost: Number.MIN_VALUE,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  });
  expect(report.days[14].modelCosts?.unknown).toEqual({
    capturedCost: Number.MIN_VALUE,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  });
  await f.harness.experimental_dispose();
});
it("keeps the known captured estimate and priced denominator separate from all token entities", async () => {
  const f = await fixture();
  f.db.transaction(() => {
    put(f.db, 1, "/priced-a", 4);
    put(f.db, 2, "/priced-b", 6);
    put(f.db, 3, "/unpriced", null);
  });
  f.db.close();
  const result = await f.read();
  expect(result).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        activeEntities: 3,
        date: "2026-09-15",
        money: {
          capturedCost: 10,
          pricedEntities: 2,
          pricedRecords: 2,
          reason: "missing-prices",
          records: 3,
          state: "partial",
        },
        totalTokens: 30,
      }),
    ]),
    state: "partial",
    summary: {
      activeEntities: 3,
      money: {
        capturedCost: 10,
        pricedEntities: 2,
        pricedRecords: 2,
        reason: "missing-prices",
        records: 3,
        state: "partial",
      },
      totalTokens: 30,
    },
  });
  await f.harness.experimental_dispose();
});
it("keeps imported tokens with missing, zero, negative, invalid and non-finite prices unpriced", async () => {
  const f = await fixture();
  const prices: unknown[] = [4, 6, undefined, 0, -1, "9", Number.NaN, Infinity, -Infinity, 1e10];
  f.db.transaction(() => {
    for (const [n, cost] of prices.entries()) {
      const value = importedUsage(
        {
          id: `entry-${n}`,
          message: {
            model: "synthetic",
            provider: "openai-codex",
            role: "assistant",
            timestamp: Date.parse("2026-09-15T12:00:00Z"),
            usage: {
              cacheRead: 0,
              cacheWrite: 0,
              cost: { total: cost },
              input: 4,
              output: 6,
              reasoning: 3,
              totalTokens: 10,
            },
          },
          type: "message",
        },
        "imported",
        `/workspace-${n}`,
        null,
      );
      if (value.kind !== "usage") {
        throw new Error("Expected scalar import fixture");
      }
      projectCompactRecord(f.db, value.record);
    }
  });
  f.db.close();
  expect(await f.read()).toMatchObject({
    capture: "unconfirmed",
    days: expect.arrayContaining([
      expect.objectContaining({
        coverage: expect.objectContaining({ state: "imported" }),
        date: "2026-09-15",
      }),
    ]),
    summary: {
      activeEntities: 10,
      money: {
        capturedCost: 10,
        pricedEntities: 2,
        pricedRecords: 2,
        records: 10,
        state: "partial",
      },
      totalTokens: 100,
    },
  });
  await f.harness.experimental_dispose();
});
it("never creates a monetary zero when accepted usage has no eligible prices or no records", async () => {
  const f = await fixture();
  put(f.db, 1, "/unpriced", null);
  f.db.close();
  const view = await f.read();
  expect(view).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        date: "2026-09-01",
        money: {
          capturedCost: null,
          pricedEntities: 0,
          pricedRecords: 0,
          reason: "missing-prices",
          records: 0,
          state: "unavailable",
        },
      }),
    ]),
    summary: {
      money: { capturedCost: null, pricedEntities: 0, state: "unavailable" },
      totalTokens: 10,
    },
  });
  await f.harness.experimental_dispose();
});
it("uses every accepted priced entity and record beyond the old event cap", async () => {
  const f = await fixture();
  f.db.transaction(() => {
    for (let n = 0; n < 12_060; n += 1) {
      put(f.db, n + 1, `/workspace-${n % 60}`, n % 60 === 59 ? null : 1);
    }
  });
  f.db.close();
  expect(await f.read()).toMatchObject({
    summary: {
      activeEntities: 60,
      money: {
        capturedCost: 11_859,
        pricedEntities: 59,
        pricedRecords: 11_859,
        records: 12_060,
        state: "partial",
      },
      totalTokens: 120_600,
    },
  });
  await f.harness.experimental_dispose();
}, 30_000);
it("preserves tiny and large finite originally captured values without price lookup", async () => {
  const f = await fixture();
  put(f.db, 1, "/tiny", Number.MIN_VALUE);
  put(f.db, 2, "/large", 1e9);
  f.db.close();
  const tiny = await f.read({ ...query, scope: { kind: "workspace", workspace: "/tiny" } });
  expect(tiny).toMatchObject({
    summary: { money: { capturedCost: Number.MIN_VALUE, pricedEntities: 1, pricedRecords: 1 } },
  });
  const large = await f.read({ ...query, scope: { kind: "workspace", workspace: "/large" } });
  expect(large).toMatchObject({ summary: { money: { capturedCost: 1e9, state: "available" } } });
  await f.harness.experimental_dispose();
});
it("retains compact prices after class expiry, reopen and changes in later model prices", async () => {
  const f = await fixture();
  put(f.db, 1, "/original", 0.125, "2026-08-05T12:00:00.000Z");
  maintainHistory(f.db, now);
  f.db.close();
  const before = await readFile(f.path);
  const previous = { ...query, startDate: "2026-08-02" };
  expect(await f.read(previous)).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        classes: { state: "unavailable" },
        date: "2026-08-05",
        money: expect.objectContaining({ capturedCost: 0.125 }),
      }),
    ]),
    summary: { money: { capturedCost: 0.125 }, totalTokens: 10 },
  });
  expect(await readFile(f.path)).toEqual(before);
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  put(db, 2, "/original", 999);
  db.close();
  expect(await f.read(previous)).toMatchObject({
    summary: { money: { capturedCost: 0.125 }, totalTokens: 10 },
  });
  await f.harness.experimental_dispose();
});
it("excludes canonical rejected prices and unverified shares from exact-thread estimates", async () => {
  const f = await fixture();
  f.db.transaction(() => {
    put(f.db, 1, "/shared", 4);
    put(f.db, 2, "/shared", 6);
    put(f.db, 3, "/shared", 50);
    excludeCompactIdentity(f.db, "00000000-0000-4000-8000-000000000003");
  });
  // Supply exact provider evidence through the canonical ingestion producer, not a guessed workspace allocation.
  const record = usageRecordSchema.parse({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: 8,
    claimedThreadId: null,
    eventId: "00000000-0000-4000-8000-000000000004",
    inputTokens: 4,
    model: "synthetic",
    occurredAt: "2026-09-15T12:00:00.000Z",
    outputTokens: 6,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: "provider-a.jsonl",
    reasoningTokens: 3,
    sessionId: "exact",
    totalTokens: 10,
    version: 1,
    workspace: "/shared",
  });
  projectCompactRecord(f.db, record);
  acceptIdentityBatch(f.db, {
    generation: 1,
    hostId: "host_a",
    offset: 0,
    rows: [
      { providerIdentity: "provider-a", state: "deleted", threadId: "thr_deleted", title: null },
    ],
    total: 1,
  });
  reconcileIdentity(f.db, new AbortController().signal);
  reconcileIdentity(f.db, new AbortController().signal);
  f.db.close();
  expect(await f.read()).toMatchObject({
    summary: {
      excludedTokens: 10,
      money: { capturedCost: 18, pricedEntities: 1, records: 3 },
      totalTokens: 30,
    },
  });
  expect(await f.read({ ...query, group: "thread" })).toMatchObject({
    summary: {
      excludedTokens: 30,
      money: { capturedCost: 8, pricedEntities: 1, records: 1 },
      totalTokens: 10,
    },
  });
  await f.harness.experimental_dispose();
});
it("assigns captured estimates to the same real local dates across the fall DST boundary", async () => {
  const f = await fixture(Date.parse("2026-11-30T12:00:00Z"));
  put(f.db, 1, "/boundary", 4, "2026-11-01T03:59:59.000Z");
  put(f.db, 2, "/boundary", 6, "2026-11-01T04:00:00.000Z");
  f.db.close();
  const view = await f.read({ ...query, startDate: "2026-10-31", timezone: "America/New_York" });
  expect(view).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        date: "2026-10-31",
        money: expect.objectContaining({ capturedCost: 4, pricedEntities: 1 }),
      }),
      expect.objectContaining({
        date: "2026-11-01",
        money: expect.objectContaining({ capturedCost: 6, pricedEntities: 1 }),
      }),
    ]),
    summary: { activeEntities: 1, money: { capturedCost: 10, pricedEntities: 1 }, totalTokens: 20 },
  });
  await f.harness.experimental_dispose();
});
it("retains prices but never restores classes or expired ranges after saved cutoff rollback", async () => {
  const f = await fixture();
  put(f.db, 1, "/original", 0.125);
  maintainHistory(f.db, Date.parse("2026-11-15T12:00:00Z"));
  f.db.close();
  expect(await f.read()).toMatchObject({
    compactFrom: "2026-08-06T00:00:00.000Z",
    days: expect.arrayContaining([
      expect.objectContaining({
        classes: { state: "unavailable" },
        date: "2026-09-15",
        money: expect.objectContaining({ capturedCost: 0.125 }),
      }),
    ]),
    previous: false,
    summary: { money: { capturedCost: 0.125 }, totalTokens: 10 },
  });
  expect(await f.read({ ...query, startDate: "2026-08-02" })).toEqual({
    reason: "range-unavailable",
    state: "unavailable",
  });
  await f.harness.experimental_dispose();
});
it("reads current/prior subtotals in one bounded read and withholds active percentages despite settled evidence", async () => {
  const { recordCoverage, recordReconciliation } =
    await import("../collection/history-coverage.js");
  const f = await fixture();
  put(f.db, 1, "/a", 4);
  put(f.db, 2, "/b", 6);
  put(f.db, 3, "/c", null);
  put(f.db, 4, "/a", 2, "2026-08-05T12:00:00.000Z");
  put(f.db, 5, "/b", null, "2026-08-05T12:00:00.000Z");
  recordCoverage(f.db, {
    end: "2026-10-01T00:00:00Z",
    id: "active-not-complete",
    kind: "writer-active",
    start: "2026-08-02T00:00:00Z",
    threadId: null,
    workspace: null,
  });
  recordReconciliation(f.db, false);
  acceptIdentityBatch(f.db, { generation: 1, hostId: "host_a", offset: 0, rows: [], total: 0 });
  reconcileIdentity(f.db, new AbortController().signal);
  reconcileIdentity(f.db, new AbortController().signal);
  f.db.close();
  const before = await readFile(f.path);
  const view = await f.read({ ...query, comparison: true });
  expect(view).toMatchObject({
    comparison: {
      observedAt: new Date(now).toISOString(),
      percentage: null,
      prior: {
        coverage: { backlog: false, writerActive: true, zero: false },
        identity: "complete",
        identityPending: false,
        state: "partial",
        summary: {
          activeEntities: 2,
          money: { capturedCost: 2, pricedEntities: 1, state: "partial" },
          totalTokens: 20,
        },
      },
      query: { ...query, comparison: true, startDate: "2026-08-02" },
      reasons: {
        cost: "collection-unproved",
        "cost-per-entity": "collection-unproved",
        entities: "collection-unproved",
        "per-entity": "collection-unproved",
        tokens: "collection-unproved",
      },
    },
    state: "partial",
    summary: { activeEntities: 3, money: { capturedCost: 10, pricedEntities: 2 }, totalTokens: 30 },
  });
  expect(await readFile(f.path)).toEqual(before);
  await f.harness.experimental_dispose();
});
it("allows only genuine inactive token zeros and refuses zero-baseline, missing-price and denominator percentages", async () => {
  const { recordCoverage } = await import("../collection/history-coverage.js");
  const f = await fixture();
  recordCoverage(f.db, {
    end: "2026-10-01T00:00:00Z",
    id: "genuine-inactive",
    kind: "observed-inactivity",
    start: "2026-08-02T00:00:00Z",
    threadId: null,
    workspace: "/empty",
  });
  f.db.close();
  expect(
    await f.read({ ...query, comparison: true, scope: { kind: "workspace", workspace: "/empty" } }),
  ).toMatchObject({
    comparison: {
      percentage: null,
      prior: {
        coverage: { zero: true },
        state: "observed-inactivity",
        summary: { activeEntities: 0, money: { capturedCost: null }, totalTokens: 0 },
      },
      reasons: {
        cost: "pricing-unavailable",
        "cost-per-entity": "pricing-unavailable",
        entities: "zero-baseline",
        "per-entity": "denominator-unavailable",
        tokens: "zero-baseline",
      },
    },
    state: "observed-inactivity",
    summary: { activeEntities: 0, money: { capturedCost: null }, totalTokens: 0 },
  });
  await f.harness.experimental_dispose();
});
it("keeps retained current subtotals when the immediately prior range expired, with the same frozen scope", async () => {
  const f = await fixture();
  put(f.db, 1, "/scoped", 4, "2026-07-15T12:00:00.000Z");
  f.db.close();
  expect(
    await f.read({
      ...query,
      comparison: true,
      scope: { kind: "workspace", workspace: "/scoped" },
      startDate: "2026-07-03",
    }),
  ).toMatchObject({
    comparison: {
      percentage: null,
      prior: { reason: "range-unavailable", state: "unavailable" },
      query: {
        ...query,
        comparison: true,
        scope: { kind: "workspace", workspace: "/scoped" },
        startDate: "2026-06-03",
      },
      reasons: { cost: "prior-unavailable", tokens: "prior-unavailable" },
    },
    summary: { money: { capturedCost: 4 }, totalTokens: 10 },
  });
  await f.harness.experimental_dispose();
});
it.each(["paused", "backlog", "omitted", "recovery", "unknown"])(
  "withholds percentages for %s prior collection without hiding current values",
  async (mode) => {
    const { recordCoverage, recordReconciliation } =
      await import("../collection/history-coverage.js");
    const f = await fixture();
    put(f.db, 1, "/current", 4);
    recordCoverage(f.db, {
      end: "2026-09-01T00:00:00Z",
      id: "prior-inactive",
      kind: "observed-inactivity",
      start: "2026-08-02T00:00:00Z",
      threadId: null,
      workspace: null,
    });
    if (mode === "paused") {
      f.db
        .prepare("INSERT INTO collector_pauses(started,ended) VALUES (?,?)")
        .run("2026-08-03T00:00:00.000Z", "2026-08-04T00:00:00.000Z");
    }
    if (mode === "backlog") {
      recordReconciliation(f.db, true);
    }
    if (mode === "omitted") {
      recordCoverage(f.db, {
        end: "2026-08-04T00:00:00Z",
        id: "omitted",
        kind: "omission",
        start: "2026-08-03T00:00:00Z",
        threadId: null,
        workspace: null,
      });
    }
    if (mode === "recovery") {
      f.db
        .prepare("INSERT INTO history_recovery VALUES (1,?,?)")
        .run("2026-08-03T00:00:00.000Z", "2026-08-04T00:00:00.000Z");
    }
    if (mode === "unknown") {
      f.db.prepare("DELETE FROM history_coverage WHERE id=?").run("prior-inactive");
    }
    f.db.close();
    expect(await f.read({ ...query, comparison: true })).toMatchObject({
      comparison: {
        percentage: null,
        prior: {
          coverage: { zero: false },
          state: "unknown",
          summary: { money: { capturedCost: null } },
        },
        reasons: { tokens: "collection-unproved" },
      },
      summary: { money: { capturedCost: 4 }, totalTokens: 10 },
    });
    await f.harness.experimental_dispose();
  },
);
it("compares the immediately adjacent local dates across DST, not a fixed UTC duration", async () => {
  const f = await fixture(Date.parse("2026-11-30T12:00:00Z"));
  put(f.db, 1, "/scope", 4, "2026-10-31T03:59:59.000Z");
  put(f.db, 2, "/scope", 6, "2026-10-31T04:00:00.000Z");
  f.db.close();
  expect(
    await f.read({
      ...query,
      comparison: true,
      scope: { kind: "workspace", workspace: "/scope" },
      startDate: "2026-10-31",
      timezone: "America/New_York",
    }),
  ).toMatchObject({
    comparison: {
      prior: { summary: { money: { capturedCost: 4 }, totalTokens: 10 } },
      query: {
        scope: { kind: "workspace", workspace: "/scope" },
        startDate: "2026-10-01",
        timezone: "America/New_York",
      },
    },
    summary: { money: { capturedCost: 6 }, totalTokens: 10 },
  });
  await f.harness.experimental_dispose();
});
it("keeps current tokens/prices when prior token arithmetic is unsafe, without claiming a monetary overflow proof", async () => {
  const f = await fixture();
  put(f.db, 1, "/current", 4);
  const record = usageRecordSchema.parse({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: 4,
    claimedThreadId: null,
    eventId: "00000000-0000-4000-8000-000000099999",
    inputTokens: 0,
    model: "synthetic",
    occurredAt: "2026-08-05T12:00:00.000Z",
    outputTokens: 0,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 0,
    sessionId: "synthetic",
    totalTokens: Number.MAX_SAFE_INTEGER,
    version: 1,
    workspace: "/prior",
  });
  projectCompactRecord(f.db, record);
  put(f.db, 2, "/other-prior", null, "2026-08-05T12:00:00.000Z");
  f.db.close();
  expect(await f.read({ ...query, comparison: true })).toMatchObject({
    comparison: {
      percentage: null,
      prior: { reason: "storage-unavailable", state: "unavailable" },
      reasons: { tokens: "prior-unavailable" },
    },
    summary: { money: { capturedCost: 4 }, totalTokens: 10 },
  });
  await f.harness.experimental_dispose();
});
