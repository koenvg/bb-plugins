import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "./history-storage.js";
import type { HistoryDatabase } from "./history-storage.js";
import { initializeHistory, projectCompactRecord, collectionView } from "./history-projection.js";
import { maintainHistory, retentionCutoffs, readCalendarTotals } from "./history-retention.js";
import { parseCompact } from "../collection/usage-record.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const fixtures: { root: string; db: HistoryDatabase }[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, f) => {
    await previous;
    f.db.close();
    await rm(f.root, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp23-retention-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  fixtures.push({ db, root });
  initializeHistory(db, "2026-01-01T00:00:00.000Z");
  return db;
};
const event = function event(
  n: number,
  at = "2026-08-01T00:30:00.000Z",
  cost: number | null = 0.123,
) {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: cost,
    claimedThreadId: "thr_claim",
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 2,
    model: "gpt-5",
    occurredAt: at,
    outputTokens: 3,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: "provider.jsonl",
    reasoningTokens: 1,
    sessionId: "session",
    totalTokens: 5,
    version: 1,
    workspace: "/original",
  };
};
const put = function put(
  db: HistoryDatabase,
  value: ReturnType<typeof event>,
  entry = `entry-${value.eventId}`,
) {
  db.transaction(() => {
    projectCompactRecord(db, requireFixtureValue(parseCompact(JSON.stringify(value), false)));
    projectCompactRecord(
      db,
      requireFixtureValue(
        parseCompact(
          JSON.stringify({
            entryId: entry,
            eventId: value.eventId,
            sessionId: value.sessionId,
            version: 1,
          }),
          true,
        ),
      ),
    );
  });
};
const now = Date.parse("2026-10-01T12:00:00.000Z");
it("uses calendar months with month-end clamping and nine support/margin dates", () => {
  expect(retentionCutoffs(now)).toEqual({
    compact: "2026-06-22T00:00:00.000Z",
    detail: "2026-08-17T12:00:00.000Z",
  });
  expect(retentionCutoffs(Date.parse("2026-05-31T12:00:00Z")).compact).toBe(
    "2026-02-19T00:00:00.000Z",
  );
});
it("expires details but keeps original instant, tokens, cost and replay ownership across timezone changes", async () => {
  const db = await fixture();
  put(db, event(1));
  put(db, event(2, "2026-08-01T01:00:00.000Z", null));
  maintainHistory(db, now, 500);
  expect(db.prepare("SELECT count(*) AS n FROM usage_events").get()).toMatchObject({ n: 0 });
  const query = {
    end: "2026-08-02T00:00:00.000Z",
    start: "2026-07-31T00:00:00.000Z",
    timezone: "UTC",
    workspace: "/original",
  };
  expect(await readCalendarTotals(db, query)).toMatchObject({
    days: [
      { capturedCost: 0.123, date: "2026-08-01", events: 2, pricedEvents: 1, totalTokens: 10 },
    ],
    detail: "unavailable",
  });
  const pacific = await readCalendarTotals(db, { ...query, timezone: "America/Los_Angeles" });
  expect(pacific.days[0].date).toBe("2026-07-31");
  put(db, event(1));
  put(db, event(3), `entry-${event(1).eventId}`);
  expect(collectionView(db, true, false).workspaces).toEqual([
    { events: 2, totalTokens: 10, workspace: "/original" },
  ]);
  expect(
    db
      .prepare("SELECT event_id FROM usage_entry_owners WHERE entry_id=?")
      .get(`entry-${event(1).eventId}`),
  ).toMatchObject({ event_id: event(1).eventId });
  expect(db.prepare("SELECT count(*) AS n FROM usage_events").get()).toMatchObject({ n: 0 });
});
it("advances a durable cutoff, prunes bounded batches, resumes after reopen and rejects expired replay", async () => {
  const db = await fixture();
  for (let i = 1; i <= 7; i += 1) {
    put(db, event(i, "2026-01-01T00:00:00.000Z"));
  }
  expect(maintainHistory(db, now, 2).pending).toBe(true);
  expect(collectionView(db, true, false).workspaces[0].events).toBe(5);
  const [f] = fixtures;
  db.close();
  f.db = requireFixtureValue(await openHistoryDatabase(join(f.root, "usage.sqlite")));
  for (let i = 0; i < 8; i += 1) {
    maintainHistory(f.db, now, 2);
  }
  expect(collectionView(f.db, true, false).workspaces).toEqual([]);
  put(f.db, event(1, "2026-01-01T00:00:00.000Z"));
  put(f.db, event(50, "2026-01-01T00:00:00.000Z"));
  maintainHistory(f.db, Date.parse("2026-02-01T00:00:00Z"), 2);
  expect(collectionView(f.db, true, false).workspaces).toEqual([]);
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toMatchObject({ n: 0 });
});
it("rolls back compact prices, detail and replay evidence with totals", async () => {
  const db = await fixture();
  expect(() =>
    db.transaction(() => {
      projectCompactRecord(db, requireFixtureValue(parseCompact(JSON.stringify(event(1)), false)));
      throw new Error("rollback");
    }),
  ).toThrow();
  expect(db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toMatchObject({ n: 0 });
  expect(collectionView(db, true, false).workspaces).toEqual([]);
});
it("keeps verified links separate from original host/workspace and claims after expiry", async () => {
  const db = await fixture();
  put(db, event(1));
  maintainHistory(db, now);
  const original = db
    .prepare("SELECT recorded_host,workspace,claimed_thread,verified_thread FROM usage_compact")
    .get();
  expect(original).toMatchObject({
    claimed_thread: "thr_claim",
    verified_thread: null,
    workspace: "/original",
  });
  db.prepare("UPDATE usage_compact SET verified_thread=? WHERE event_id=?").run(
    "thr_verified",
    event(1).eventId,
  );
  const query = {
    end: "2026-08-02T00:00:00.000Z",
    start: "2026-07-31T00:00:00.000Z",
    timezone: "UTC",
  };
  const verified = await readCalendarTotals(db, { ...query, verifiedThread: "thr_verified" });
  expect(verified.days[0].totalTokens).toBe(5);
  const claimed = await readCalendarTotals(db, { ...query, verifiedThread: "thr_claim" });
  expect(claimed.days).toEqual([]);
  expect(db.prepare("SELECT recorded_host,workspace FROM usage_compact").get()).toMatchObject({
    recorded_host: (original as { recorded_host: string }).recorded_host,
    workspace: "/original",
  });
});
