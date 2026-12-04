// Actual packaged handlers. Owned persistent SQLite/source/agent fixtures only.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;

const root = mkdtempSync(join(tmpdir(), "bbp16-storage-proof-"));
const oldAgent = process.env.PI_CODING_AGENT_DIR;
const oldFetch = globalThis.fetch;
let leases = 0;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
const pathFor = (ctx) => join(ctx.experimental_paths.dataDir, "history/usage-v1.sqlite");
const runSequential = async (items, fn, index = 0) => {
  if (index >= items.length) {
    return;
  }
  await fn(items[index]);
  await runSequential(items, fn, index + 1);
};

try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  mkdirSync(join(root, "agent"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const artifact = join(root, "host.mjs");
  copyFileSync(process.argv[2] ?? new URL("../dist/host.js", import.meta.url), artifact);
  const bundle = await import(pathToFileURL(artifact).href);
  const context = (name) => {
    const dataDir = join(root, name);
    mkdirSync(dataDir);
    const { signal } = new AbortController();
    return {
      experimental_paths: { dataDir, tempDir: join(root, "temp") },
      experimental_retainWorker() {
        leases += 1;
        let released = false;
        return {
          dispose() {
            if (!released) {
              released = true;
              leases -= 1;
            }
            return Promise.resolve();
          },
        };
      },
      lifecycle: { signal },
      signal,
    };
  };
  const setup = async (name) => {
    const ctx = context(name);
    const controlResult = await bundle.default.handlers.collectorControl(
      { action: "install" },
      ctx,
    );
    assert.equal(controlResult.state, "available");
    await bundle.default.handlers.collectorControl({ action: "pause" }, ctx);
    return ctx;
  };
  if (!process.argv[3] || process.argv[3] === "partial") {
    const partialCases = [2, 3, 4].flatMap((version) =>
      ["compact", "owner", "retention"].map((damage) => ({ damage, version })),
    );
    await runSequential(partialCases, async ({ damage, version }) => {
      const ctx = await setup(`partial-${version}-${damage}`);
      const path = pathFor(ctx);
      const db = await bundle.openHistoryDatabase(path);
      if (damage === "compact") {
        db.exec("DROP TABLE usage_compact");
      }
      if (damage === "owner") {
        db.exec("DELETE FROM history_owner");
      }
      if (damage === "retention") {
        db.exec("DELETE FROM history_retention");
      }
      db.exec(`PRAGMA user_version=${version}`);
      db.close();
      const before = readFileSync(path);
      const directory = join(ctx.experimental_paths.dataDir, "history");
      const files = readdirSync(directory);
      const control = readFileSync(join(directory, "collector-control-v1.json"));
      const readiness = await bundle.default.handlers.historyReadiness(null, ctx);
      assert.equal(readiness.storage, "incompatible");
      const importResult = await bundle.default.handlers.historicalImport(
        { command: { action: "status" }, hostId: "host-proof", knownWorkspaces: [] },
        ctx,
      );
      assert.equal(importResult.reason, "storage-incompatible");
      assert.deepEqual(readFileSync(path), before);
      assert.deepEqual(readdirSync(directory), files);
      assert.deepEqual(readFileSync(join(directory, "collector-control-v1.json")), control);
    });
  }
  if (!process.argv[3] || process.argv[3] === "wal") {
    const walCases = ["absent", "empty"].flatMap((mode) =>
      ["valid", "foreign"].map((layout) => ({ layout, mode })),
    );
    await runSequential(walCases, async ({ layout, mode }) => {
      const ctx = await setup(`wal-${mode}-${layout}`);
      const path = pathFor(ctx);
      const db = await bundle.openHistoryDatabase(path);
      if (layout === "foreign") {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
        for (const { name } of tables) {
          db.exec(`DROP TABLE ${name}`);
        }
        db.exec("CREATE TABLE foreign_records(value TEXT); PRAGMA user_version=1");
      }
      db.exec("PRAGMA journal_mode=WAL");
      db.close();
      if (mode === "empty") {
        writeFileSync(`${path}-wal`, "");
      }
      const before = readFileSync(path);
      const directory = join(ctx.experimental_paths.dataDir, "history");
      const files = readdirSync(directory);
      const readiness = await bundle.default.handlers.historyReadiness(null, ctx);
      assert.equal(readiness.storage, "unavailable");
      const importResult = await bundle.default.handlers.historicalImport(
        { command: { action: "status" }, hostId: "host-proof", knownWorkspaces: [] },
        ctx,
      );
      assert.equal(importResult.reason, "storage-unavailable");
      assert.deepEqual(readFileSync(path), before);
      assert.deepEqual(readdirSync(directory), files);
    });
  }
  if (!process.argv[3] || process.argv[3] === "overlap") {
    const ctx = await setup("overlap");
    const directory = join(ctx.experimental_paths.dataDir, "history");
    const workspace = join(root, "workspace");
    const source = join(root, "sources");
    mkdirSync(workspace);
    mkdirSync(source);
    const time = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const eventId = "00000000-0000-4000-8000-000000000001";
    const event = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      capturedCost: 0.02,
      claimedThreadId: null,
      eventId,
      inputTokens: 2,
      model: "synthetic",
      occurredAt: time,
      outputTokens: 3,
      provenance: "observed",
      provider: "openai-codex",
      providerSessionKey: "provider-owned.jsonl",
      reasoningTokens: 0,
      sessionId: "original-pi",
      totalTokens: 5,
      version: 1,
      workspace,
    };
    writeFileSync(join(directory, "events-v1.jsonl"), `${JSON.stringify(event)}\n`);
    const identities = {
      generation: 1,
      hostId: "host-proof",
      offset: 0,
      rows: [
        {
          providerIdentity: "provider-owned",
          state: "available",
          threadId: "thr_owned",
          title: "Owned",
        },
      ],
      total: 1,
    };
    const ready = await bundle.default.handlers.historyReadiness({ identities }, ctx);
    assert.equal(ready.collection.workspaces[0].totalTokens, 5);
    let db = await bundle.openHistoryDatabase(pathFor(ctx), true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM usage_events").get().n, 0);
    assert.equal(db.prepare("SELECT total,confirmed FROM usage_compact").get().confirmed, 0);
    db.close();
    const header = {
      cwd: workspace,
      id: "original-pi",
      timestamp: time,
      type: "session",
      version: 3,
    };
    const message = {
      id: "entry-one",
      message: {
        content: "OWNED_SYNTHETIC_TEXT",
        model: "synthetic",
        provider: "openai-codex",
        role: "assistant",
        timestamp: Date.parse(time),
        usage: {
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.02 },
          input: 2,
          output: 3,
          totalTokens: 5,
        },
      },
      parentId: null,
      timestamp: time,
      type: "message",
    };
    writeFileSync(
      join(source, "provider-owned.jsonl"),
      `${[header, message].map(JSON.stringify).join("\n")}\n`,
    );
    const call = (command) =>
      bundle.default.handlers.historicalImport(
        { command, hostId: "host-proof", knownWorkspaces: [workspace] },
        ctx,
      );
    const response = await call({
      action: "configure",
      configuration: { bbRoot: source, ordinaryRoots: [], workspaces: [workspace] },
    });
    assert.equal(response.reason, "ok");
    let view = await call({ action: "start" });
    const finishImport = async (remaining) => {
      if (remaining === 0 || view.generation?.state !== "stopped") {
        return;
      }
      view = await call({ action: "resume" });
      await finishImport(remaining - 1);
    };
    await finishImport(12);
    assert.equal(view.generation.state, "completed");
    assert.equal(view.generation.records, 0);
    assert.equal(view.generation.omissions, 1);
    assert.deepEqual(view.generation.diagnostics, ["unresolved-overlap"]);
    db = await bundle.openHistoryDatabase(pathFor(ctx), true);
    assert.deepEqual(
      { ...db.prepare("SELECT total_tokens,events FROM workspace_totals").get() },
      { events: 1, total_tokens: 5 },
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM usage_compact").get().n, 1);
    db.close();
    assert.equal(leases, 0);
  }
  console.log(
    "Packaged storage integration passed:",
    process.argv[3] ??
      "partial schemas/singletons, WAL sidecar protection, compact-only unconfirmed overlap/import/reopen",
    "Node",
    process.versions.node,
  );
} finally {
  if (oldAgent === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = oldAgent;
  }
  globalThis.fetch = oldFetch;
  if (previousCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = previousCodexHome;
  }
  if (previousAntigravityHome === undefined) {
    delete process.env.ANTIGRAVITY_CLI_HOME;
  } else {
    process.env.ANTIGRAVITY_CLI_HOME = previousAntigravityHome;
  }
  rmSync(root, { force: true, recursive: true });
}
