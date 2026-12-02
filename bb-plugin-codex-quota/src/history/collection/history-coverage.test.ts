import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory, recordPause } from "../storage/history-projection.js";
import { recordCoverage, readCoverage } from "./history-coverage.js";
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
  const root = await mkdtemp(join(tmpdir(), "bbp23-coverage-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  fixtures.push({ db, root });
  initializeHistory(db, "2026-09-01T00:00:00.000Z");
  return db;
};
const start = "2026-09-01T00:00:00.000Z";
const mid = "2026-09-01T12:00:00.000Z";
const end = "2026-09-02T00:00:00.000Z";
const query = { end, start, workspace: "/original" };
it("installation, writer activation and no events are not observed inactivity", async () => {
  const db = await fixture();
  expect(readCoverage(db, query)).toMatchObject({
    state: "uncovered",
    writerActive: false,
    zero: false,
  });
  recordCoverage(db, {
    end,
    id: "activation",
    kind: "writer-active",
    start,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(db, query)).toMatchObject({
    state: "uncovered",
    writerActive: true,
    zero: false,
  });
});
it("requires reliable full interval evidence for zero, with exact host/workspace/thread scope", async () => {
  const db = await fixture();
  recordCoverage(db, {
    end: mid,
    id: "half",
    kind: "observed-inactivity",
    start,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(db, query).zero).toBe(false);
  recordCoverage(db, {
    end,
    id: "other-half",
    kind: "observed-inactivity",
    start: mid,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(db, query)).toMatchObject({ state: "observed-inactivity", zero: true });
  expect(readCoverage(db, { ...query, workspace: "/other" }).zero).toBe(false);
  expect(readCoverage(db, { ...query, verifiedThread: "thr_missing" }).zero).toBe(false);
  expect(readCoverage(await fixture(), query).zero).toBe(false);
});
it("keeps pause, omission, backlog and uncertainty separate and rejects private fixture fields", async () => {
  const db = await fixture();
  recordCoverage(db, {
    end,
    id: "imported-coverage",
    kind: "imported",
    start,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(db, query)).toMatchObject({ state: "imported", zero: false });
  recordCoverage(db, {
    end,
    id: "omitted",
    kind: "omission",
    start: mid,
    threadId: null,
    workspace: "/original",
  });
  recordCoverage(db, {
    end,
    id: "uncertain",
    kind: "uncertain",
    start: mid,
    threadId: null,
    workspace: "/original",
  });
  recordPause(db, mid);
  recordCoverage(db, {
    end,
    id: "backlog",
    kind: "backlog",
    start,
    threadId: null,
    workspace: "/original",
  });
  expect(readCoverage(db, query)).toMatchObject({
    backlog: true,
    omissions: 1,
    pauses: 1,
    state: "incomplete",
    uncertain: true,
    zero: false,
  });
  expect(() =>
    recordCoverage(db, {
      content: "secret",
      end,
      id: "private",
      kind: "imported",
      start,
      threadId: null,
      workspace: "/original",
    } as never),
  ).toThrow();
});
