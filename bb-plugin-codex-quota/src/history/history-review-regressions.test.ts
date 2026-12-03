import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "./storage/history-storage.js";
import type { HistoryDatabase } from "./storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "./storage/history-projection.js";
import { readCalendarTotals } from "./storage/history-retention.js";
import { recordCoverage, readCoverage } from "./collection/history-coverage.js";
import { reconcileCollector } from "./storage/history-ingest.js";
import { parseCompact } from "./collection/usage-record.js";
import { createHostHistory } from "./history-host.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
const { join } = nodePath;
const fixtures: {
  root: string;
  db?: HistoryDatabase;
}[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, fixture) => {
    await previous;
    fixture.db?.close();
    await rm(fixture.root, { force: true, recursive: true });
  }, Promise.resolve());
});
const start = "2026-09-30T00:00:00.000Z";
const end = "2026-10-01T00:00:00.000Z";
const now = Date.parse("2026-10-01T12:00:00.000Z");
const report = { end, start, timezone: "UTC", workspace: "/original" };
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp23-review-regression-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  fixtures.push({ db, root });
  initializeHistory(db, start);
  return { db, root };
};
const value = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  capturedCost: 0.25,
  claimedThreadId: null,
  eventId: "00000000-0000-4000-8000-000000000001",
  inputTokens: 2,
  model: "gpt-5",
  occurredAt: start,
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
const inactivity = function inactivity(
  db: HistoryDatabase,
  workspace: string | null = "/original",
  threadId: string | null = null,
) {
  recordCoverage(db, {
    end,
    id: `inactivity-${threadId ?? workspace ?? "host"}`.replaceAll("/", "_"),
    kind: "observed-inactivity",
    start,
    threadId,
    workspace,
  });
};
it("persists unresolved source backlog across reopen and prevents false inactivity", async () => {
  const f = await fixture();
  inactivity(f.db);
  await writeFile(
    join(f.root, "events-v1-2026-09-30.jsonl"),
    `invalid\n${JSON.stringify(value)}\n`,
  );
  expect(
    await reconcileCollector(f.db, f.root, { now, rows: 1, signal: new AbortController().signal }),
  ).toBe(true);
  const reread = requireFixtureValue(await openHistoryDatabase(join(f.root, "usage.sqlite"), true));
  try {
    const totals = await readCalendarTotals(reread, report);
    expect(totals.coverage).toMatchObject({
      backlog: true,
      state: "incomplete",
      zero: false,
    });
  } finally {
    reread.close();
  }
});
it("records sources skipped when the row budget is exhausted as durable unknown-scope backlog", async () => {
  const f = await fixture();
  inactivity(f.db);
  await writeFile(
    join(f.root, "events-v1.jsonl"),
    `${JSON.stringify({ ...value, workspace: "/other" })}\n`,
  );
  await writeFile(
    join(f.root, "events-v1-2026-09-30.jsonl"),
    `${JSON.stringify({ ...value, eventId: "00000000-0000-4000-8000-000000000002" })}\n`,
  );
  expect(
    await reconcileCollector(f.db, f.root, { now, rows: 1, signal: new AbortController().signal }),
  ).toBe(true);
  expect(f.db.prepare("SELECT pending FROM history_reconciliation WHERE id=1").get()).toMatchObject(
    { pending: 1 },
  );
  const totals = await readCalendarTotals(f.db, report);
  expect(totals.coverage).toMatchObject({
    backlog: true,
    state: "incomplete",
    zero: false,
  });
});
it("clears completed ingestion backlog, but invalid unknown-scope records remain uncertain", async () => {
  const f = await fixture();
  inactivity(f.db);
  const source = join(f.root, "events-v1-2026-09-30.jsonl");
  await writeFile(source, `${JSON.stringify({ ...value, workspace: "/other" })}\n`);
  expect(
    await reconcileCollector(f.db, f.root, { now, rows: 0, signal: new AbortController().signal }),
  ).toBe(true);
  const pendingTotals = await readCalendarTotals(f.db, report);
  expect(pendingTotals.coverage).toMatchObject({ backlog: true, zero: false });
  expect(
    await reconcileCollector(f.db, f.root, { now, signal: new AbortController().signal }),
  ).toBe(false);
  const clearedTotals = await readCalendarTotals(f.db, report);
  expect(clearedTotals.coverage).toMatchObject({ backlog: false, zero: true });
  await writeFile(source, "invalid\n");
  await reconcileCollector(f.db, f.root, { now, signal: new AbortController().signal });
  const invalidTotals = await readCalendarTotals(f.db, report);
  expect(invalidTotals.coverage).toMatchObject({ uncertain: true, zero: false });
  f.db.prepare("DELETE FROM collector_sources").run();
  const retainedTotals = await readCalendarTotals(f.db, report);
  expect(retainedTotals.coverage).toMatchObject({ uncertain: true, zero: false });
  recordCoverage(f.db, {
    end: "2026-10-03T00:00:00.000Z",
    id: "later-inactivity",
    kind: "observed-inactivity",
    start: "2026-10-02T00:00:00.000Z",
    threadId: null,
    workspace: "/original",
  });
  expect(
    readCoverage(f.db, {
      ...report,
      end: "2026-10-03T00:00:00.000Z",
      start: "2026-10-02T00:00:00.000Z",
    }),
  ).toMatchObject({ uncertain: false, zero: true });
});
it("does not record maintenance work for an already-aborted ingestion", async () => {
  const f = await fixture();
  const abort = new AbortController();
  abort.abort();
  await expect(reconcileCollector(f.db, f.root, { now, signal: abort.signal })).rejects.toThrow();
  expect(f.db.prepare("SELECT id FROM history_reconciliation").all()).toEqual([]);
});
it("keeps interrupted reconciliation uncertain until an explicit bounded retry completes", async () => {
  const f = await fixture();
  const abort = new AbortController();
  inactivity(f.db);
  await writeFile(
    join(f.root, "events-v1-2026-09-30.jsonl"),
    `${JSON.stringify({ ...value, workspace: "/other" })}\n`,
  );
  await expect(
    reconcileCollector(f.db, f.root, { bodyRead: () => abort.abort(), now, signal: abort.signal }),
  ).rejects.toThrow();
  const pendingTotals = await readCalendarTotals(f.db, report);
  expect(pendingTotals.coverage).toMatchObject({ backlog: true, zero: false });
  await reconcileCollector(f.db, f.root, { now, signal: new AbortController().signal });
  const settledTotals = await readCalendarTotals(f.db, report);
  expect(settledTotals.coverage).toMatchObject({ backlog: false, zero: true });
});
it.each(["omission", "uncertain", "backlog"] as const)(
  "includes overlapping host-wide %s without broadening positive evidence",
  async (kind) => {
    const f = await fixture();
    inactivity(f.db);
    inactivity(f.db, null, "thr_verified");
    recordCoverage(f.db, {
      end,
      id: "host-negative",
      kind,
      start,
      threadId: null,
      workspace: null,
    });
    for (const scope of [{ workspace: "/original" }, { verifiedThread: "thr_verified" }, {}]) {
      expect(readCoverage(f.db, { end, start, ...scope })).toMatchObject({
        state: "incomplete",
        zero: false,
      });
    }
    expect(
      readCoverage(f.db, { end: "2026-10-02T00:00:00.000Z", start: end, workspace: "/original" }),
    ).toMatchObject({ state: "uncovered", zero: false });
  },
);
it("supports exact host reads without using host or workspace activity as thread inactivity", async () => {
  const f = await fixture();
  inactivity(f.db, null);
  expect(readCoverage(f.db, { end, start })).toMatchObject({
    state: "observed-inactivity",
    zero: true,
  });
  expect(readCoverage(f.db, { end, start, workspace: "/original" })).toMatchObject({ zero: false });
  inactivity(f.db);
  expect(
    readCoverage(f.db, { end, start, verifiedThread: "thr_unverified", workspace: "/original" }),
  ).toMatchObject({ zero: false });
});
it("applies workspace negatives to host and verified-thread reads, not another established workspace", async () => {
  const f = await fixture();
  inactivity(f.db, null);
  inactivity(f.db, null, "thr_verified");
  recordCoverage(f.db, {
    end,
    id: "workspace-gap",
    kind: "omission",
    start,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(f.db, { end, start })).toMatchObject({ omissions: 1, zero: false });
  expect(
    readCoverage(f.db, { end, start, verifiedThread: "thr_verified", workspace: "/original" }),
  ).toMatchObject({ omissions: 1, zero: false });
  expect(readCoverage(f.db, { end, start, verifiedThread: "thr_verified" })).toMatchObject({
    uncertain: true,
    zero: false,
  });
  expect(
    readCoverage(f.db, { end, start, verifiedThread: "thr_verified", workspace: "/other" }),
  ).toMatchObject({ omissions: 0, zero: true });
});
it("does not turn excluded observed events into certified inactivity", async () => {
  const f = await fixture();
  inactivity(f.db);
  f.db.transaction(() => {
    projectCompactRecord(f.db, requireFixtureValue(parseCompact(JSON.stringify(value), false)));
    projectCompactRecord(
      f.db,
      requireFixtureValue(
        parseCompact(JSON.stringify({ ...value, inputTokens: 3, totalTokens: 6 }), false),
      ),
    );
  });
  const actual = await readCalendarTotals(f.db, report);
  expect(actual.days).toEqual([]);
  expect(actual.coverage.zero).toBe(false);
});
it("normalizes equivalent UTC precision and offsets for reports and evidence", async () => {
  const f = await fixture();
  f.db.transaction(() =>
    projectCompactRecord(f.db, requireFixtureValue(parseCompact(JSON.stringify(value), false))),
  );
  const expected = await readCalendarTotals(f.db, report);
  expect(await readCalendarTotals(f.db, { ...report, workspace: undefined })).toEqual(expected);
  expect(
    await readCalendarTotals(f.db, {
      ...report,
      end: "2026-10-01T00:00:00Z",
      start: "2026-09-30T00:00:00Z",
    }),
  ).toEqual(expected);
  expect(
    await readCalendarTotals(f.db, {
      ...report,
      end: "2026-09-30T20:00:00-04:00",
      start: "2026-09-29T20:00:00-04:00",
    }),
  ).toEqual(expected);
  recordCoverage(f.db, {
    end: "2026-09-30T20:00:00-04:00",
    id: "offset-evidence",
    kind: "observed-inactivity",
    start: "2026-09-29T20:00:00-04:00",
    threadId: null,
    workspace: "/empty",
  });
  expect(readCoverage(f.db, { ...report, workspace: "/empty" })).toMatchObject({ zero: true });
});
it("keeps a conservative open pause after corrupt recovery, reopen and later explicit resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbp23-paused-recovery-"));
  fixtures.push({ root });
  const dataDir = join(root, "data");
  const agentDir = join(root, "agent");
  const directory = join(dataDir, "history");
  const context = { dataDir, signal: new AbortController().signal };
  let clock = Date.parse("2026-10-01T00:00:00.000Z");
  let history = createHostHistory({ agentDir: () => agentDir, now: () => clock });
  await mkdir(root, { recursive: true });
  await history.control("install", context);
  clock = Date.parse("2026-10-02T00:00:00.000Z");
  await history.control("pause", context);
  clock = Date.parse("2026-10-03T00:00:00.000Z");
  await writeFile(join(directory, "usage-v1.sqlite"), "confirmed-corruption");
  const recovered = await history.read(context);
  expect(recovered.collection).toMatchObject({ enabled: false, pauseCount: 1 });
  history = createHostHistory({ agentDir: () => agentDir, now: () => clock });
  const storedValue = await history.read(context);
  expect(storedValue.collection).toMatchObject({ enabled: false, pauseCount: 1 });
  const later = {
    end: "2026-10-05T00:00:00.000Z",
    start: "2026-10-04T00:00:00.000Z",
    workspace: "/original",
  };
  let db = requireFixtureValue(await openHistoryDatabase(join(directory, "usage-v1.sqlite")));
  try {
    recordCoverage(db, {
      ...later,
      id: "after-recovery",
      kind: "observed-inactivity",
      threadId: null,
    });
    expect(readCoverage(db, later)).toMatchObject({ pauses: 1, recoveryGap: false, zero: false });
  } finally {
    db.close();
  }
  clock = Date.parse("2026-10-04T12:00:00.000Z");
  await history.control("resume", context);
  db = requireFixtureValue(await openHistoryDatabase(join(directory, "usage-v1.sqlite")));
  try {
    expect(readCoverage(db, later)).toMatchObject({ pauses: 1, zero: false });
    expect(readCoverage(db, { ...later, start: "2026-10-04T12:00:00.000Z" })).toMatchObject({
      pauses: 0,
      zero: true,
    });
  } finally {
    db.close();
  }
});
