import { mkdtemp, mkdir, writeFile, readFile, appendFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostHistory } from "../history-host.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
const now = () => Date.UTC(2026, 9, 1);
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp18-"));
  roots.push(root);
  const agent = join(root, "agent");
  const dataDir = join(root, "data");
  await mkdir(join(agent, "extensions"), { recursive: true });
  await writeFile(join(agent, "settings.json"), "unrelated-settings");
  await writeFile(join(agent, "extensions/other.js"), "unrelated-extension");
  let reads = 0;
  const history = createHostHistory({
    agentDir: () => agent,
    bodyRead: () => {
      reads += 1;
    },
    ingestBytes: 65_536,
    ingestRows: 2,
    now,
  });
  const context = { dataDir, signal: new AbortController().signal };
  return {
    agent,
    context,
    dataDir,
    history,
    log: join(dataDir, "history/events-v1.jsonl"),
    reads: () => reads,
    root,
  };
};
const event = function event(id: string, workspace = "/shared/a/../work") {
  return {
    cacheReadTokens: 1,
    cacheWriteTokens: 0,
    capturedCost: null,
    claimedThreadId: "thr_claim",
    eventId: id,
    inputTokens: 2,
    model: "gpt-5",
    occurredAt: "2026-10-01T00:00:00.000Z",
    outputTokens: 3,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: "provider.jsonl",
    reasoningTokens: 2,
    sessionId: "session",
    totalTokens: 6,
    version: 1,
    workspace,
  };
};
const line = (id: string) => `${JSON.stringify(event(id))}\n`;
it("installs explicitly, repairs without reset, preserves settings/events, records pause gaps", async () => {
  const f = await fixture();
  expect(await f.history.read(f.context)).toMatchObject({ reason: "not-configured" });
  const installed = await f.history.control("install", f.context);
  expect(installed.collection).toMatchObject({
    enabled: true,
    firstObservedAt: "2026-10-01T00:00:00.000Z",
    pauseCount: 0,
  });
  expect(installed.writer).toBe("unconfirmed");
  await appendFile(f.log, line("00000000-0000-4000-8000-000000000001"));
  await f.history.control("pause", f.context);
  await f.history.control("repair", f.context);
  expect(await readFile(join(f.agent, "settings.json"), "utf-8")).toBe("unrelated-settings");
  expect(await readFile(join(f.agent, "extensions/other.js"), "utf-8")).toBe("unrelated-extension");
  expect(await readFile(f.log, "utf-8")).toContain("000000000001");
  const resumed = await f.history.control("resume", f.context);
  expect(resumed.collection).toMatchObject({
    enabled: true,
    firstObservedAt: requireFixtureValue(installed.collection).firstObservedAt,
    pauseCount: 1,
  });
  expect(requireFixtureValue(resumed.collection).workspaces).toEqual([
    { events: 1, totalTokens: 6, workspace: "/shared/work" },
  ]);
});
it("persists transactions and unchanged-source progress, bounds backlog, excludes private/malformed records, counts confirmed replay once", async () => {
  const f = await fixture();
  await f.history.control("install", f.context);
  const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  await writeFile(
    f.log,
    `${ids.map(line).join("") + JSON.stringify({ ...event(ids[0]), content: "secret-sentinel" })}\n`,
  );
  const storedValue = await f.history.read(f.context);
  expect(storedValue.collection).toMatchObject({ backlog: true });
  const storedValue2 = await f.history.read(f.context);
  expect(storedValue2.collection).toMatchObject({ invalidRecords: 1 });
  await writeFile(
    join(f.dataDir, "history/confirmations-v1.jsonl"),
    ids
      .slice(0, 2)
      .map(
        (eventId) =>
          `${JSON.stringify({
            entryId: "persisted-entry",
            eventId,
            sessionId: "session",
            version: 1,
          })}\n`,
      )
      .join(""),
  );
  const storedValue3 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue3.collection).workspaces[0]).toMatchObject({
    events: 2,
    totalTokens: 12,
  });
  const before = f.reads();
  await f.history.read(f.context);
  expect(f.reads()).toBe(before);
  const reload = createHostHistory({ agentDir: () => f.agent, now });
  const storedValue4 = await reload.read(f.context);
  expect(requireFixtureValue(storedValue4.collection).workspaces[0].totalTokens).toBe(12);
  const db = await openHistoryDatabase(join(f.dataDir, "history/usage-v1.sqlite"), true);
  expect(
    JSON.stringify(
      requireFixtureValue(db).prepare("SELECT payload FROM usage_events LIMIT 1").get(),
    ),
  ).not.toContain("sentinel");
  requireFixtureValue(db).close();
  // truncation and replay
  await writeFile(f.log, line(ids[0]));
  const storedValue5 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue5.collection).workspaces[0].totalTokens).toBe(12);
  await writeFile(`${f.log}.new`, line(ids[2]));
  await rename(`${f.log}.new`, f.log);
  const storedValue6 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue6.collection).workspaces[0].totalTokens).toBe(12);
});
it("does not activate after cancellation or overwrite unsupported storage", async () => {
  const f = await fixture();
  expect(
    await f.history.control("install", { ...f.context, signal: AbortSignal.abort() }),
  ).toMatchObject({ reason: "selection-changed" });
  await mkdir(join(f.dataDir, "history"), { recursive: true });
  const path = join(f.dataDir, "history/usage-v1.sqlite");
  const db = await openHistoryDatabase(path);
  requireFixtureValue(db).exec("PRAGMA user_version = 99");
  requireFixtureValue(db).close();
  const before = await readFile(path);
  expect(await f.history.control("install", f.context)).toMatchObject({
    reason: "storage-incompatible",
  });
  expect(await readFile(path)).toEqual(before);
});
it("handles oversized and partial UTF-8 lines without storing body fragments or rereading stalled sources", async () => {
  const f = await fixture();
  await f.history.control("install", f.context);
  const id = "00000000-0000-4000-8000-000000000009";
  await writeFile(f.log, `${"x".repeat(300_000)}\n${line(id)}`);
  const drainReads = async (remaining: number): Promise<void> => {
    if (remaining <= 0) {
      return;
    }
    await f.history.read(f.context);
    await drainReads(remaining - 1);
  };
  await drainReads(8);
  const storedValue = await f.history.read(f.context);
  expect(storedValue.collection).toMatchObject({
    backlog: false,
    invalidRecords: 1,
  });
  await appendFile(
    f.log,
    JSON.stringify(event("00000000-0000-4000-8000-000000000010")).slice(0, -1),
  );
  const storedValue2 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue2.collection).backlog).toBe(true);
  const reads = f.reads();
  await f.history.read(f.context);
  expect(f.reads()).toBe(reads);
  await appendFile(f.log, "}\n");
  const storedValue3 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue3.collection).workspaces[0].totalTokens).toBe(12);
});
it("keeps identical paths on different hosts separate and never uses claims as per-thread totals", async () => {
  const a = await fixture();
  const b = await fixture();
  await a.history.control("install", a.context);
  await b.history.control("install", b.context);
  await writeFile(a.log, line("00000000-0000-4000-8000-000000000011"));
  const storedValue = await a.history.read(a.context);
  expect(requireFixtureValue(storedValue.collection).workspaces[0].totalTokens).toBe(6);
  const storedValue2 = await b.history.read(b.context);
  expect(requireFixtureValue(storedValue2.collection).workspaces).toEqual([]);
});
it("fails closed on lost control after pause, including repair and reinstall", async () => {
  const f = await fixture();
  await f.history.control("install", f.context);
  await f.history.control("pause", f.context);
  const { unlink } = await import("node:fs/promises");
  const control = join(f.dataDir, "history/collector-control-v1.json");
  await unlink(control);
  const asset = await readFile(join(f.agent, "extensions/bb-codex-usage/index.js"));
  const blockedActions = ["repair", "install", "resume"] as const;
  const expectBlocked = async (index: number): Promise<void> => {
    const action = blockedActions[index];
    if (!action) {
      return;
    }
    expect(await f.history.control(action, f.context)).toMatchObject({ state: "unavailable" });
    await expectBlocked(index + 1);
  };
  await expectBlocked(0);
  await expect(readFile(control)).rejects.toThrow();
  expect(await readFile(join(f.agent, "extensions/bb-codex-usage/index.js"))).toEqual(asset);
  expect(await f.history.read(f.context)).toMatchObject({ state: "unavailable" });
});
const confirmation = (eventId: string) =>
  `${JSON.stringify({ entryId: "same-entry", eventId, sessionId: "session", version: 1 })}\n`;
it("keeps first capture ownership on lower-UUID replay and excludes conflicting entry evidence", async () => {
  const f = await fixture();
  await f.history.control("install", f.context);
  const first = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const replay = "00000000-0000-4000-8000-000000000012";
  const conflict = "00000000-0000-4000-8000-000000000013";
  const confirmations = join(f.dataDir, "history/confirmations-v1.jsonl");
  await writeFile(f.log, line(first));
  await writeFile(confirmations, confirmation(first));
  await f.history.read(f.context);
  await appendFile(f.log, line(replay));
  await appendFile(confirmations, confirmation(replay));
  const storedValue2 = await f.history.read(f.context);
  expect(requireFixtureValue(storedValue2.collection).workspaces).toEqual([
    { events: 1, totalTokens: 6, workspace: "/shared/work" },
  ]);
  await appendFile(
    f.log,
    `${JSON.stringify({
      ...event(conflict, "/replay-workspace"),
      capturedCost: 0.1,
      totalTokens: 9,
    })}\n`,
  );
  await appendFile(confirmations, confirmation(conflict));
  const result = await f.history.read(f.context);
  expect(result.collection).toMatchObject({ conflictingEntries: 1, workspaces: [] });
  const db = await openHistoryDatabase(join(f.dataDir, "history/usage-v1.sqlite"), true);
  expect(
    requireFixtureValue(db)
      .prepare("SELECT event_id FROM usage_entry_owners WHERE session_id=? AND entry_id=?")
      .get("session", "same-entry"),
  ).toMatchObject({ event_id: first });
  expect(
    JSON.parse(
      (
        requireFixtureValue(db)
          .prepare("SELECT payload FROM usage_events WHERE event_id=?")
          .get(first) as {
          payload: string;
        }
      ).payload,
    ),
  ).toMatchObject({ capturedCost: null, totalTokens: 6, workspace: "/shared/work" });
  requireFixtureValue(db).close();
  const reload = createHostHistory({ agentDir: () => f.agent, now });
  const storedValue = await reload.read(f.context);
  expect(storedValue.collection).toMatchObject({
    conflictingEntries: 1,
    workspaces: [],
  });
});
it("reads persisted bounded projections after reload without rescanning detailed events", async () => {
  const f = await fixture();
  await f.history.control("install", f.context);
  await writeFile(f.log, line("00000000-0000-4000-8000-000000000014"));
  await f.history.read(f.context);
  const { loadHistoryStorage } = await import("../storage/history-storage.js");
  const factory = requireFixtureValue(await loadHistoryStorage());
  const sql: string[] = [];
  const reload = createHostHistory({
    agentDir: () => f.agent,
    now,
    storage: () =>
      Promise.resolve((path, readonly) => {
        const db = factory(path, readonly);
        return {
          ...db,
          prepare: (query: string) => {
            sql.push(query);
            return db.prepare(query);
          },
        };
      }),
  });
  const storedValue = await reload.read(f.context);
  expect(requireFixtureValue(storedValue.collection).workspaces[0].totalTokens).toBe(6);
  expect(sql.filter((query) => /^SELECT.*usage_(?:events|confirmations)/su.test(query))).toEqual(
    [],
  );
});
