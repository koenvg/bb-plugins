import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { upgradeRetainedIdentityStorage } from "./identity-storage-upgrade.js";
import { openHistoryDatabase, loadHistoryStorage } from "./history-storage.js";
import type { HistoryDatabase } from "./history-storage.js";
import { initializeHistory, projectCompactRecord } from "./history-projection.js";
import { maintainHistory } from "./history-retention.js";
import { acceptIdentityBatch, reconcileIdentity } from "../identity/identity-storage.js";
import { createHostHistory } from "../history-host.js";
import { usageRecordSchema } from "../collection/usage-record.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const roots: string[] = [];
const now = Date.parse("2026-10-01T12:00:00Z");
const signal = () => new AbortController().signal;
const row = {
  providerIdentity: "provider",
  state: "available" as const,
  threadId: "thr_synthetic",
  title: "Synthetic",
};
afterEach(async () => {
  await roots.splice(0).reduce(async (previous, p) => {
    await previous;
    await rm(p, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture(collector = true) {
  const dataDir = await mkdtemp(join(tmpdir(), "identity-upgrade-"));
  roots.push(dataDir);
  const directory = join(dataDir, "history");
  await mkdir(directory);
  const path = join(directory, "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(now).toISOString(), collector);
  maintainHistory(db, now);
  projectCompactRecord(
    db,
    usageRecordSchema.parse({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      capturedCost: 0.125,
      claimedThreadId: "thr_synthetic",
      eventId: "00000000-0000-4000-8000-000000000001",
      inputTokens: 1,
      model: "synthetic",
      occurredAt: "2026-10-01T10:00:00.000Z",
      outputTokens: 2,
      provenance: "observed",
      provider: "openai-codex",
      providerSessionKey: "provider.jsonl",
      reasoningTokens: 0,
      sessionId: "session",
      totalTokens: 3,
      version: 1,
      workspace: "/original",
    }),
  );
  acceptIdentityBatch(db, { generation: 1, hostId: "host_a", offset: 0, rows: [row], total: 1 });
  reconcileIdentity(db, signal());
  db.exec("DROP TABLE identity_uncertain; PRAGMA user_version=4");
  db.close();
  if (collector) {
    await writeFile(
      join(directory, "collector-control-v1.json"),
      JSON.stringify({
        enabled: false,
        protocol: 2,
        revision: "00000000-0000-4000-8000-000000000003",
      }),
    );
  }
  await writeFile(join(directory, "events-v1-2026-10-01.jsonl"), "not read during upgrade\n");
  return { dataDir, directory, path };
};
const snapshot = function snapshot(db: HistoryDatabase) {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('identity_receipt','identity_uncertain') ORDER BY name",
    )
    .all() as { name: string }[];
  return names.map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]);
};
it("inspects legacy storage without mutation, preserves all recorded data on apply, and is idempotent", async () => {
  const f = await fixture();
  const before = await readFile(f.path);
  expect(await upgradeRetainedIdentityStorage({ ...f, signal: signal() })).toEqual({
    state: "ready",
  });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
  const source = await readFile(join(f.directory, "events-v1-2026-10-01.jsonl"));
  const control = await readFile(join(f.directory, "collector-control-v1.json"));
  let db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  const facts = snapshot(db);
  const receipt = db.prepare("SELECT * FROM identity_receipt").get();
  db.close();
  expect(await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: signal() })).toEqual({
    state: "upgraded",
  });
  db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(snapshot(db)).toEqual(facts);
  expect(db.prepare("SELECT * FROM identity_receipt").get()).toEqual({
    ...(receipt as object),
    evidence_changed: 1,
    revision: 2,
  });
  expect(db.prepare("SELECT * FROM identity_uncertain").all()).toEqual([
    { provider_identity: "provider", thread_id: "thr_synthetic" },
  ]);
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 });
  db.close();
  const current = await readFile(f.path);
  expect(await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: signal() })).toEqual({
    state: "current",
  });
  const contents2 = await readFile(f.path);
  expect(contents2.equals(current)).toBe(true);
  expect(await readFile(join(f.directory, "events-v1-2026-10-01.jsonl"))).toEqual(source);
  expect(await readFile(join(f.directory, "collector-control-v1.json"))).toEqual(control);
});
it("requires fresh positive evidence to restore exact ownership and permits bounded preparation", async () => {
  const f = await fixture();
  await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: signal() });
  let db = requireFixtureValue(await openHistoryDatabase(f.path));
  reconcileIdentity(db, signal());
  expect(db.prepare("SELECT grade FROM identity_usage").get()).toEqual({ grade: "workspace-only" });
  db.close();
  // No source body reads: the fixture is import-only for preparation, but retains ownership evidence.
  db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.exec("DELETE FROM collector_meta");
  db.close();
  await rm(join(f.directory, "collector-control-v1.json"));
  const history = createHostHistory({ now: () => now });
  const prepared = await requireFixtureValue(history.prepare)({
    ...f,
    identities: { generation: 2, hostId: "host_a", offset: 0, rows: [row], total: 1 },
    signal: signal(),
  });
  expect(prepared.state).toBe("available");
  if (prepared.state === "available") {
    expect(prepared.ingestionPending).toBe(false);
    expect(prepared.attribution.backlog).toBe(false);
  }
  db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(db.prepare("SELECT grade FROM identity_usage").get()).toEqual({ grade: "exact-thread" });
  expect(db.prepare("SELECT count(*) AS n FROM identity_uncertain").get()).toEqual({ n: 0 });
  db.close();
  history.dispose();
});
it("supports import-only storage without creating collector control", async () => {
  const f = await fixture(false);
  expect(await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: signal() })).toEqual({
    state: "upgraded",
  });
  expect(await readdir(f.directory)).not.toContain("collector-control-v1.json");
});
for (const problem of [
  "partial",
  "malformed",
  "future",
  "unfinished",
  "wal",
  "control",
  "view",
  "index",
  "exhausted",
] as const) {
  it(`refuses ${problem} storage without changing the index`, async () => {
    const f = await fixture();
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    if (problem === "partial") {
      db.exec("DROP TABLE identity_aliases");
    }
    if (problem === "malformed") {
      db.exec("CREATE TABLE identity_uncertain (wrong TEXT)");
    }
    if (problem === "future") {
      db.exec("PRAGMA user_version=5");
    }
    if (problem === "unfinished") {
      db.exec("UPDATE history_retention SET backfill_done=0");
    }
    if (problem === "wal") {
      db.exec("PRAGMA journal_mode=WAL");
    }
    if (problem === "view") {
      db.exec("CREATE VIEW identity_uncertain AS SELECT 1 AS wrong");
    }
    if (problem === "index") {
      db.exec("CREATE INDEX identity_uncertain_provider ON identity_edges(thread_id)");
    }
    if (problem === "exhausted") {
      db.prepare("UPDATE identity_receipt SET revision=?").run(Number.MAX_SAFE_INTEGER);
    }
    db.close();
    if (problem === "control") {
      await writeFile(join(f.directory, "collector-control-v1.json"), "invalid");
    }
    const before = await readFile(f.path);
    const files = await readdir(f.directory);
    const result = await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: signal() });
    expect(result.state).toBe("unavailable");
    const contents = await readFile(f.path);
    expect(contents.equals(before)).toBe(true);
    expect(await readdir(f.directory)).toEqual(files);
  });
}
it("does not create missing storage or follow a symbolic data directory", async () => {
  const f = await fixture();
  const alias = join(f.dataDir, "alias");
  await symlink(f.dataDir, alias);
  expect(
    await upgradeRetainedIdentityStorage({ apply: true, dataDir: alias, signal: signal() }),
  ).toEqual({ reason: "storage-incompatible", state: "unavailable" });
  const missing = join(f.dataDir, "missing");
  const result = await upgradeRetainedIdentityStorage({
    apply: true,
    dataDir: missing,
    signal: signal(),
  });
  expect(result.state).toBe("unavailable");
  expect(await readdir(f.dataDir)).not.toContain("missing");
});
it("stops before opening storage when already cancelled", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort();
  const before = await readFile(f.path);
  expect(
    await upgradeRetainedIdentityStorage({ ...f, apply: true, signal: controller.signal }),
  ).toEqual({ reason: "selection-changed", state: "unavailable" });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
});

it("rolls back the complete upgrade when cancellation follows DDL", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const factory = requireFixtureValue(await loadHistoryStorage());
  const before = await readFile(f.path);
  const result = await upgradeRetainedIdentityStorage(
    { ...f, apply: true, signal: controller.signal },
    {
      storage: () =>
        Promise.resolve((path, readonly) => {
          const db = factory(path, readonly);
          return {
            ...db,
            exec(sql) {
              db.exec(sql);
              if (sql.includes("CREATE TABLE identity_uncertain")) {
                controller.abort();
              }
            },
          };
        }),
    },
  );
  expect(result).toEqual({ reason: "selection-changed", state: "unavailable" });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
});
