import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "./storage/history-storage.js";
import type { HistoryDatabase } from "./storage/history-storage.js";
import { recordHistoryExecutions, explainHistoryExecution } from "./history-sql.test-support.js";
import {
  initializeHistory,
  projectCompactRecord,
  collectionView,
} from "./storage/history-projection.js";
import {
  createRetentionSchema,
  maintainHistory,
  readCalendarTotals,
} from "./storage/history-retention.js";
import { parseCompact } from "./collection/usage-record.js";
import { reconcileCollector } from "./storage/history-ingest.js";
import { pruneCollectorLogs, collectorLogNames } from "./collection/history-logs.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const { join } = nodePath;
const fixtures: {
  root: string;
  db: HistoryDatabase;
}[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, f) => {
    await previous;
    f.db.close();
    await rm(f.root, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp23-maintenance-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  const f = { db, root };
  fixtures.push(f);
  initializeHistory(db, "2026-08-10T00:00:00.000Z");
  return f;
};
const now = Date.parse("2026-10-01T12:00:00.000Z");
const { signal } = new AbortController();
const event = function event(n: number, at = "2026-08-10T00:00:00.000Z") {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: 0.123,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 2,
    model: "gpt-5",
    occurredAt: at,
    outputTokens: 3,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 1,
    sessionId: "session",
    totalTokens: 5,
    version: 1,
    workspace: "/original",
  };
};
it("backfills supported v1 in durable bounded transactions before pruning; original prices and ranked totals persist", async () => {
  const f = await fixture();
  for (let i = 1; i <= 5; i += 1) {
    f.db.transaction(() =>
      projectCompactRecord(
        f.db,
        requireFixtureValue(parseCompact(JSON.stringify(event(i)), false)),
      ),
    );
  }
  f.db.exec(
    "DROP TABLE usage_compact; DROP TABLE history_retention; DROP TABLE history_owner; PRAGMA user_version=1;",
  );
  f.db.transaction(() => createRetentionSchema(f.db, true));
  maintainHistory(f.db, now, 2);
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toMatchObject({ n: 2 });
  expect(collectionView(f.db, true, false).workspaces[0].totalTokens).toBe(25);
  f.db.close();
  f.db = requireFixtureValue(await openHistoryDatabase(join(f.root, "usage.sqlite")));
  for (let i = 0; i < 8; i += 1) {
    maintainHistory(f.db, now, 2);
  }
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_events").get()).toMatchObject({ n: 0 });
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_compact").get()).toMatchObject({ n: 5 });
  const report = await readCalendarTotals(f.db, {
    end: "2026-08-11T00:00:00.000Z",
    start: "2026-08-10T00:00:00.000Z",
    timezone: "UTC",
    workspace: "/original",
  });
  expect(report.days[0]).toMatchObject({ pricedEvents: 5, totalTokens: 25 });
  expect(report.days[0].capturedCost).toBeCloseTo(0.615);
});
it("does not prune a daily source until bounded ingestion reaches its stable complete boundary, preserves compact tokens and reports legacy limits", async () => {
  const f = await fixture();
  const path = join(f.root, "events-v1-2026-08-10.jsonl");
  await writeFile(path, [1, 2, 3].map((n) => `${JSON.stringify(event(n))}\n`).join(""));
  await reconcileCollector(f.db, f.root, { now, rows: 2, signal });
  expect(await pruneCollectorLogs(f.db, f.root, now, signal)).toMatchObject({ pending: true });
  expect(await readFile(path, "utf-8")).toContain("000000000003");
  await reconcileCollector(f.db, f.root, { now, rows: 2, signal });
  await pruneCollectorLogs(f.db, f.root, now, signal);
  await expect(readFile(path)).rejects.toThrow();
  maintainHistory(f.db, now);
  expect(collectionView(f.db, true, false).workspaces[0].totalTokens).toBe(15);
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_events").get()).toMatchObject({ n: 0 });
  await writeFile(join(f.root, "events-v1.jsonl"), `${JSON.stringify(event(1))}\n`);
  const result = await pruneCollectorLogs(f.db, f.root, now, signal);
  expect(result.legacyLogsPending).toBe(true);
  expect(await readFile(join(f.root, "events-v1.jsonl"), "utf-8")).toContain("000000000001");
  expect(collectorLogNames(f.db, now).length).toBeLessThanOrEqual(124);
});
it("late conflicting replay after detail expiry excludes totals without replacing original compact ownership or prices", async () => {
  const f = await fixture();
  const put = (n: number, cost = 0.123) =>
    f.db.transaction(() => {
      projectCompactRecord(
        f.db,
        requireFixtureValue(
          parseCompact(JSON.stringify({ ...event(n), capturedCost: cost }), false),
        ),
      );
      projectCompactRecord(
        f.db,
        requireFixtureValue(
          parseCompact(
            JSON.stringify({
              entryId: "original-entry",
              eventId: event(n).eventId,
              sessionId: "session",
              version: 1,
            }),
            true,
          ),
        ),
      );
    });
  put(1);
  maintainHistory(f.db, now);
  put(2, 0.456);
  expect(collectionView(f.db, true, false)).toMatchObject({
    conflictingEntries: 1,
    workspaces: [],
  });
  expect(
    f.db
      .prepare("SELECT captured_cost,accepted FROM usage_compact WHERE event_id=?")
      .get(event(1).eventId),
  ).toMatchObject({ accepted: 0, captured_cost: 0.123 });
  expect(f.db.prepare("SELECT event_id FROM usage_entry_owners").get()).toMatchObject({
    event_id: event(1).eventId,
  });
});
it("regroups repeated DST instants and indexes executed compact aggregate and model reads", async () => {
  const f = await fixture();
  for (const [i, at] of ["2026-11-01T08:30:00Z", "2026-11-01T09:30:00Z"].entries()) {
    f.db.transaction(() =>
      projectCompactRecord(
        f.db,
        requireFixtureValue(parseCompact(JSON.stringify(event(i + 1, at)), false)),
      ),
    );
  }
  const capture = recordHistoryExecutions(f.db);
  const view = await readCalendarTotals(capture.db, {
    end: "2026-11-02T12:00:00.000Z",
    start: "2026-11-01T00:00:00.000Z",
    timezone: "America/Los_Angeles",
    workspace: "/original",
  });
  expect(view.days).toMatchObject([{ date: "2026-11-01", events: 2, totalTokens: 10 }]);
  expect(view.days[0]).toMatchObject({ capturedCost: 0.246, pricedEvents: 2 });
  const compactReads = capture.executed.filter((execution) =>
    /\bFROM usage_compact\b/iu.test(execution.sql),
  );
  // One indexed read per local day serves totals and both model breakdowns.
  const detailReads = compactReads.filter((execution) =>
    /\bJOIN usage_events\b/iu.test(execution.sql),
  );
  expect(detailReads.map((execution) => execution.values.slice(-3))).toEqual([
    ["/original", "2026-11-01T00:00:00.000Z", "2026-11-01T07:00:00.000Z"],
    ["/original", "2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z"],
    ["/original", "2026-11-02T08:00:00.000Z", "2026-11-02T12:00:00.000Z"],
  ]);
  for (const execution of compactReads) {
    const plan = explainHistoryExecution(f.db, execution).join("\n");
    expect(plan, execution.sql).toMatch(
      /\bSEARCH (?:c|usage_compact) USING (?:COVERING )?INDEX \S+ \([^\n)]*occurred_at>\? AND occurred_at<\?\)/u,
    );
    expect(plan, execution.sql).not.toMatch(/\bSCAN (?:c|usage_compact|e|usage_events)\b/u);
  }
});
