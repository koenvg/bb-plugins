import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "./history-storage.js";
import type { HistoryDatabase } from "./history-storage.js";
import { recordHistoryExecutions, explainHistoryExecution } from "../history-sql.test-support.js";
import { initializeHistory, projectCompactRecord, collectionView } from "./history-projection.js";
import { parseCompact } from "../collection/usage-record.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const fixtures: { root: string; db: HistoryDatabase }[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, { root, db }) => {
    await previous;
    db.close();
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp18-projection-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  fixtures.push({ db, root });
  initializeHistory(db, "2026-10-01T00:00:00.000Z");
  return db;
};
const record = function record(n: number, workspace = "/workspace") {
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: null,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 1,
    model: "gpt-5",
    occurredAt: "2026-10-01T00:00:00.000Z",
    outputTokens: 2,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 1,
    sessionId: "session",
    totalTokens: 3,
    version: 1,
    workspace,
  };
};
const compact = (value: unknown) =>
  requireFixtureValue(parseCompact(JSON.stringify(value), !("workspace" in (value as object))));
const bind = (n: number, entryId = "entry") => ({
  entryId,
  eventId: record(n).eventId,
  sessionId: "session",
  version: 1,
});
it("rolls back events, replay ownership, counters and totals together", async () => {
  const db = await fixture();
  expect(() =>
    db.transaction(() => {
      projectCompactRecord(db, compact(record(1)));
      projectCompactRecord(db, compact(bind(1)));
      throw new Error("rollback");
    }),
  ).toThrow();
  expect(collectionView(db, true, false)).toMatchObject({
    conflictingEntries: 0,
    unconfirmedEvents: 0,
    workspaces: [],
  });
  expect(db.prepare("SELECT count(*) AS n FROM usage_entry_owners").get()).toMatchObject({ n: 0 });
  db.transaction(() => {
    projectCompactRecord(db, compact(record(1)));
    projectCompactRecord(db, compact(bind(1)));
  });
  expect(collectionView(db, true, false)).toMatchObject({
    unconfirmedEvents: 0,
    workspaces: [{ events: 1, totalTokens: 3, workspace: "/workspace" }],
  });
});
it("keeps conflicting confirmation-before-event evidence excluded", async () => {
  const db = await fixture();
  db.transaction(() => {
    projectCompactRecord(db, compact(bind(1)));
    projectCompactRecord(db, compact(bind(1, "different-entry")));
    projectCompactRecord(db, compact(record(1)));
  });
  expect(collectionView(db, true, false)).toMatchObject({ conflictingEntries: 1, workspaces: [] });
});
it("bounds ranking with a persistent index and no grouping or detailed-event scan", async () => {
  const db = await fixture();
  db.transaction(() => {
    for (let n = 1; n <= 80; n += 1) {
      projectCompactRecord(db, compact(record(n, `/workspace-${n}`)));
    }
  });
  const capture = recordHistoryExecutions(db);
  const view = collectionView(capture.db, true, false);
  expect(view.workspaces).toHaveLength(50);
  expect(view.truncated).toBe(true);
  expect(view.unconfirmedEvents).toBe(80);
  expect(view.workspaces[0]).toMatchObject({
    events: 1,
    totalTokens: 3,
    workspace: "/workspace-1",
  });
  expect(view.workspaces[49]).toMatchObject({
    events: 1,
    totalTokens: 3,
    workspace: "/workspace-54",
  });
  const rankings = capture.executed.filter((execution) =>
    /\bFROM workspace_totals\b/iu.test(execution.sql),
  );
  expect(rankings).toHaveLength(1);
  expect(rankings[0].method).toBe("all");
  expect(rankings[0].sql).toMatch(/\bORDER BY total_tokens DESC,\s*workspace\s+LIMIT 51\b/iu);
  const plan = explainHistoryExecution(db, rankings[0]).join("\n");
  expect(plan).toMatch(/\bUSING (?:COVERING )?INDEX workspace_ranking\b/u);
  expect(plan).not.toContain("TEMP B-TREE");
  expect(plan).not.toMatch(/\b(?:usage_events|usage_compact)\b/u);
});
