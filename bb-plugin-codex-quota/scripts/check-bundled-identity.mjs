import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;
assert.ok(Number(process.versions.node.split(".")[0]) >= 22);
const root = mkdtempSync(join(tmpdir(), "bbp19-bundle-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
const RealDate = globalThis.Date;
const occurredAt = "2026-10-01T00:00:00.000Z";
const fixtureNow = RealDate.parse(occurredAt);
const batch = (generation, rows, offset = 0, total = rows.length) => ({
  generation,
  hostId: "host_synthetic",
  offset,
  rows,
  total,
});
const runGenerations = async (generations, fn, index = 0) => {
  if (index >= generations.length) {
    return;
  }
  await fn(generations[index]);
  await runGenerations(generations, fn, index + 1);
};
try {
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [fixtureNow]));
    }
    static now() {
      return fixtureNow;
    }
  };
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  const agent = join(root, "agent");
  const dataDir = join(root, "host-data");
  mkdirSync(agent);
  mkdirSync(dataDir);
  process.env.PI_CODING_AGENT_DIR = agent;
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const artifact = join(root, "host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), artifact);
  const bundled = await import(pathToFileURL(artifact).href);
  const { signal } = new AbortController();
  const context = {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  const controlResult = await bundled.default.handlers.collectorControl(
    { action: "install" },
    context,
  );
  assert.equal(controlResult.state, "available");
  // Preserve the v1 wire order for the byte-for-byte stored payload assertion below.
  const event = (n, key, claim = null) =>
    Object.fromEntries([
      ["version", 1],
      ["eventId", `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`],
      ["provenance", "observed"],
      ["occurredAt", occurredAt],
      ["sessionId", "pi-not-provider"],
      ["workspace", "/original"],
      ["providerSessionKey", key],
      ["claimedThreadId", claim],
      ["provider", "openai-codex"],
      ["model", "synthetic"],
      ["inputTokens", 1],
      ["outputTokens", 2],
      ["cacheReadTokens", 0],
      ["cacheWriteTokens", 0],
      ["reasoningTokens", 1],
      ["totalTokens", 3],
      ["capturedCost", 0.001],
    ]);
  const records = [
    event(1, "provider-a.jsonl"),
    event(2, "provider-b.jsonl"),
    event(3, null, "thr_a"),
  ];
  writeFileSync(
    join(dataDir, "history/events-v1.jsonl"),
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
  const rows = [
    {
      providerIdentity: "provider-a",
      state: "available",
      threadId: "thr_a",
      title: "Synthetic thread",
    },
    {
      providerIdentity: "provider-b",
      state: "available",
      threadId: "thr_a",
      title: "Synthetic thread",
    },
    { providerIdentity: null, state: "available", threadId: "thr_b", title: "Shared path thread" },
  ];
  let view = await bundled.default.handlers.historyReadiness(
    { identities: batch(1, rows.slice(0, 1), 0, 3) },
    context,
  );
  assert.equal(view.collection.attribution.discovery, "partial");
  assert.deepEqual(view.collection.attribution.threads, []);
  view = await bundled.default.handlers.historyReadiness(
    { identities: batch(1, rows.slice(1), 1, 3) },
    context,
  );
  assert.equal(view.collection.attribution.threads[0].totalTokens, 6);
  assert.equal(
    view.collection.attribution.grades.find((g) => g.grade === "workspace-only").totalTokens,
    3,
  );
  assert.equal(view.collection.workspaces[0].totalTokens, 9);
  const databasePath = join(dataDir, "history/usage-v1.sqlite");
  const readPayload = (db) =>
    db.prepare("SELECT payload FROM usage_events WHERE event_id=?").get(records[0].eventId).payload;
  const initialDb = await bundled.openHistoryDatabase(databasePath, true);
  let originalPayload;
  try {
    originalPayload = readPayload(initialDb);
    assert.equal(originalPayload, JSON.stringify(records[0]));
  } finally {
    initialDb.close();
  }
  view = await bundled.default.handlers.historyReadiness({ identities: batch(2, []) }, context);
  assert.equal(view.collection.attribution.threads[0].label, "Unavailable thread thr_a");
  assert.equal(view.collection.attribution.threads[0].totalTokens, 6);
  const reopened = await import(`${pathToFileURL(artifact).href}?reload=1`);
  view = await reopened.default.handlers.historyReadiness({ identities: batch(2, []) }, context);
  assert.equal(view.collection.attribution.threads[0].totalTokens, 6);
  const db = await reopened.openHistoryDatabase(databasePath, true);
  try {
    assert.equal(
      db.prepare("SELECT workspace FROM identity_usage LIMIT 1").get().workspace,
      "/original",
    );
    assert.equal(readPayload(db), originalPayload);
  } finally {
    db.close();
  }
  view = await reopened.default.handlers.historyReadiness(
    { identities: batch(3, [{ ...rows[0], threadId: "thr_b" }]) },
    context,
  );
  assert.equal(view.collection.attribution.threads[0].totalTokens, 3);
  assert.equal(
    view.collection.attribution.grades.find((g) => g.grade === "ambiguous").totalTokens,
    3,
  );
  assert.equal(view.collection.workspaces[0].totalTokens, 9);
  // Review regression: a fresh identical or title-only catalog must not restart 1000 usage rows.
  const cohort = Array.from({ length: 1000 }, (_, n) => event(n + 4, "provider-c.jsonl"));
  appendFileSync(
    join(dataDir, "history/events-v1.jsonl"),
    `${cohort.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
  const stable = [
    { ...rows[0], threadId: "thr_b" },
    { ...rows[0], providerIdentity: "provider-c", threadId: "thr_c" },
  ];
  await runGenerations(
    Array.from({ length: 7 }, (_, index) => index + 4),
    async (generation) => {
      view = await reopened.default.handlers.historyReadiness(
        { identities: batch(generation, stable) },
        context,
      );
    },
  );
  assert.equal(view.collection.attribution.backlog, false);
  assert.equal(
    view.collection.attribution.threads.find((r) => r.threadId === "thr_c").totalTokens,
    3000,
  );
  await runGenerations(
    Array.from({ length: 6 }, (_, index) => index + 11),
    async (generation) => {
      view = await reopened.default.handlers.historyReadiness(
        {
          identities: batch(
            generation,
            stable.map((r) => ({ ...r, title: generation === 16 ? "Updated title" : r.title })),
          ),
        },
        context,
      );
      assert.equal(view.collection.attribution.backlog, false);
      assert.equal(
        view.collection.attribution.threads.find((r) => r.threadId === "thr_c").totalTokens,
        3000,
      );
    },
  );
  assert.equal(
    view.collection.attribution.threads.find((r) => r.threadId === "thr_c").label,
    "Updated title",
  );
  console.log(
    "Packaged review regression: 1000-row bounded progress survives repeated catalog generations; unchanged and title-only refreshes do not invalidate verified totals.",
  );
  // Host-neutral uncertainty must cross the bundled schema without creating an edge.
  view = await reopened.default.handlers.historyReadiness(
    {
      identities: batch(17, [
        ...stable,
        {
          ownershipUnknown: true,
          providerIdentity: "provider-c",
          state: "archived",
          threadId: "thr_unknown",
          title: null,
        },
      ]),
    },
    context,
  );
  const finishDiscovery = async (remaining) => {
    if (remaining === 0 || !view.collection.attribution.backlog) {
      return;
    }
    view = await reopened.default.handlers.historyReadiness(
      {
        identities: batch(17, [
          ...stable,
          {
            ownershipUnknown: true,
            providerIdentity: "provider-c",
            state: "archived",
            threadId: "thr_unknown",
            title: null,
          },
        ]),
      },
      context,
    );
    await finishDiscovery(remaining - 1);
  };
  await finishDiscovery(10);
  assert.equal(view.collection.attribution.backlog, false);
  assert.ok(
    !view.collection.attribution.threads.some(
      (r) => r.threadId === "thr_c" || r.threadId === "thr_unknown",
    ),
  );
  assert.equal(
    view.collection.attribution.grades.find((r) => r.grade === "workspace-only").totalTokens,
    3003,
  );
  const readiness = await reopened.default.handlers.historyReadiness(null, context);
  assert.equal(readiness.collection.attribution.discovery, "unknown");
  console.log(
    "Packaged identity: real SQLite, complete-batch verification, distinct Pi/provider IDs, multiple identities, workspace-only claims, missing labels, durable reload, immutable workspace/payload and conflict exclusions passed. Node",
    process.versions.node,
  );
} finally {
  globalThis.Date = RealDate;
  globalThis.fetch = previousFetch;
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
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
