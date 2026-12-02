import assert from "node:assert/strict";
import { mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { createBundleFixture } from "./bundle-fixture.mjs";
import { pathToFileURL } from "node:url";

const { join } = nodePath;
assert.ok(Number(process.versions.node.split(".")[0]) >= 22);
const liveOverlap = process.argv.includes("--live-overlap");
const root = createBundleFixture("bbp22-bundle-");
const { fetch } = globalThis;
const agent = process.env.PI_CODING_AGENT_DIR;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
const snapshot = (db) => ({
  compact: db.prepare("SELECT * FROM usage_compact ORDER BY event_id").all(),
  confirmations: db.prepare("SELECT * FROM usage_confirmations ORDER BY event_id").all(),
  events: db.prepare("SELECT * FROM usage_events ORDER BY event_id").all(),
  owners: db.prepare("SELECT * FROM usage_entry_owners ORDER BY session_id,entry_id").all(),
  totals: db.prepare("SELECT * FROM workspace_totals ORDER BY workspace").all(),
});
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  const source = join(root, "configured-custom-source");
  const ordinary = join(root, "ordinary-workspace-sessions");
  const workspace = join(root, "workspace");
  const dataDir = join(root, "host-data");
  for (const p of [source, ordinary, workspace, dataDir, join(root, "agent")]) {
    mkdirSync(p);
  }
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const artifact = join(root, "host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), artifact);
  const bundle = await import(pathToFileURL(artifact).href);
  const lifecycle = new AbortController();
  let leases = 0;
  const context = {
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
    lifecycle: { signal: lifecycle.signal },
    signal: lifecycle.signal,
  };
  const call = (b, command) =>
    b.default.handlers.historicalImport(
      { command, hostId: "host-synthetic", knownWorkspaces: [workspace] },
      context,
    );
  const response = await call(bundle, { action: "status" });
  assert.equal(response.reason, "not-configured");
  const now = Date.now() - 86_400_000;
  const instant = new Date(now).toISOString();
  const header = (id, parentSession) => ({
    cwd: workspace,
    id,
    timestamp: instant,
    type: "session",
    version: 3,
    ...(parentSession ? { parentSession } : {}),
  });
  const message = (id, parentId = null) => ({
    id,
    message: {
      content: "PRIVATE_PACKAGED_MESSAGE_TOOL_PROMPT",
      model: "synthetic",
      provider: "openai-codex",
      role: "assistant",
      timestamp: now,
      usage: {
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0.02 },
        input: 2,
        output: 3,
        totalTokens: 5,
      },
    },
    parentId,
    timestamp: instant,
    type: "message",
  });
  const parent = join(source, "provider-a.jsonl");
  writeFileSync(
    parent,
    `${[header("pi-original"), message("entry-a")].map(JSON.stringify).join("\n")}\n`,
  );
  writeFileSync(
    join(ordinary, "fork.jsonl"),
    `${[header("pi-child", parent), message("entry-a"), message("child-entry", "entry-a")]
      .map(JSON.stringify)
      .join("\n")}\n`,
  );
  writeFileSync(
    join(ordinary, "chained.jsonl"),
    `${[
      header("pi-chained", join(ordinary, "fork.jsonl")),
      message("entry-a"),
      message("child-entry", "entry-a"),
      message("chained-entry", "child-entry"),
    ]
      .map(JSON.stringify)
      .join("\n")}\n`,
  );
  const configuration = {
    bbRoot: source,
    ordinaryRoots: [ordinary],
    workspaces: [workspace],
  };
  const response2 = await call(bundle, { action: "configure", configuration });
  assert.equal(response2.reason, "ok");
  const identities = {
    generation: 1,
    hostId: "host-synthetic",
    offset: 0,
    rows: [
      {
        providerIdentity: "provider-a",
        state: "available",
        threadId: "thr_synthetic",
        title: "Synthetic",
      },
    ],
    total: 1,
  };
  const readiness = await bundle.default.handlers.historyReadiness({ identities }, context);
  assert.equal(readiness.attribution.discovery, "complete");
  let live;
  if (liveOverlap) {
    // Owned persistent fixture of a previously confirmed capture. This does not install or run a live collector.
    live = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      capturedCost: 0.02,
      claimedThreadId: null,
      eventId: "00000000-0000-4000-8000-000000000001",
      inputTokens: 2,
      model: "synthetic",
      occurredAt: instant,
      outputTokens: 3,
      provenance: "observed",
      provider: "openai-codex",
      providerSessionKey: "provider-a.jsonl",
      reasoningTokens: 0,
      sessionId: "pi-original",
      totalTokens: 5,
      version: 1,
      workspace,
    };
    const seed = await bundle.openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite"));
    try {
      const {
        eventId,
        provenance: _provenance,
        providerSessionKey: _providerSessionKey,
        claimedThreadId: _claimedThreadId,
        ...evidence
      } = live;
      seed.transaction(() => {
        seed
          .prepare("INSERT INTO usage_events VALUES (?,?,?,?,?,1,1)")
          .run(eventId, live.sessionId, workspace, 5, JSON.stringify(live));
        seed
          .prepare("INSERT INTO usage_confirmations VALUES (?,?,?)")
          .run(eventId, live.sessionId, "entry-a");
        seed
          .prepare("INSERT INTO usage_entry_owners VALUES (?,?,?,?,0)")
          .run(live.sessionId, "entry-a", eventId, JSON.stringify(evidence));
        seed.prepare("INSERT INTO workspace_totals VALUES (?,5,1)").run(workspace);
        seed
          .prepare("UPDATE history_counters SET observed_events=observed_events+1 WHERE id=1")
          .run();
        // This is the reviewed schema-1 live/import fixture, not a schema-4 row
        // inserted without its compact projection. Preserve its original payload
        // and exercise the real additive migration before overlap decisions.
        for (const table of [
          "usage_compact",
          "history_retention",
          "history_owner",
          "collector_log_retention",
          "usage_expired",
          "history_coverage",
          "history_recovery",
          "history_reconciliation",
          "history_legacy_pending",
        ]) {
          seed.exec(`DROP TABLE ${table}`);
        }
        seed.exec("PRAGMA user_version=1");
      });
    } finally {
      seed.close();
    }
  }
  let v = await call(bundle, { action: "start" });
  assert.equal(v.generation.state, "stopped");
  assert.equal(v.generation.bytes, 0);
  assert.equal(leases, 0);
  const generation = v.generation.id;
  const start = v.generation.startAt;
  let reload = await import(`${pathToFileURL(artifact).href}?reload=1`);
  v = await call(reload, { action: "status" });
  assert.equal(v.generation.id, generation);
  assert.equal(v.generation.bytes, 0);
  const response3 = await call(reload, { action: "configure", configuration });
  assert.equal(response3.reason, "unfinished-generation");
  async function resumeStopped(remaining, checkLease = false) {
    if (remaining === 0 || v.generation.state !== "stopped") {
      return;
    }
    v = await call(reload, { action: "resume" });
    if (checkLease) {
      assert.equal(leases, 0);
    }
    await resumeStopped(remaining - 1, checkLease);
  }
  await resumeStopped(20, true);
  assert.equal(v.generation.state, "completed");
  assert.equal(v.generation.startAt, start);
  assert.equal(v.generation.omissions, 0);
  assert.equal(v.generation.replayed, 3);
  let db = await reload.openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite"), true);
  assert.equal(db.prepare("SELECT total_tokens FROM workspace_totals").get().total_tokens, 15);
  const records = db
    .prepare("SELECT payload FROM usage_events")
    .all()
    .map((r) => JSON.parse(r.payload));
  assert.equal(records.length, liveOverlap ? 4 : 3);
  if (liveOverlap) {
    assert.equal(
      db.prepare("SELECT payload FROM usage_events WHERE event_id=?").get(live.eventId).payload,
      JSON.stringify(live),
    );
    assert.deepEqual(
      db
        .prepare("SELECT DISTINCT event_id FROM import_entries WHERE entry='entry-a'")
        .all()
        .map((r) => ({ ...r })),
      [{ event_id: live.eventId }],
    );
  }
  for (const r of records) {
    assert.equal(r.occurredAt, instant);
    assert.equal(r.capturedCost, 0.02);
    assert.equal(r.workspace, workspace);
  }
  assert.ok(!JSON.stringify(records).includes("PRIVATE_"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM collector_meta").get().n, 0);
  const original = snapshot(db);
  const inherited = db
    .prepare("SELECT path,entry,parent_entry,event_id FROM import_entries ORDER BY path,entry")
    .all();
  assert.deepEqual(
    db
      .prepare("SELECT session_id,entry_id,conflicted FROM usage_entry_owners ORDER BY session_id")
      .all()
      .map((r) => ({ ...r })),
    [
      { conflicted: 0, entry_id: "chained-entry", session_id: "pi-chained" },
      { conflicted: 0, entry_id: "child-entry", session_id: "pi-child" },
      { conflicted: 0, entry_id: "entry-a", session_id: "pi-original" },
    ],
  );
  db.close();
  assert.ok(
    !readFileSync(join(dataDir, "history/usage-v1.sqlite")).includes(
      Buffer.from("PRIVATE_PACKAGED"),
    ),
  );
  // New modules and database opens replay unchanged inputs in normal mode, without estimates.
  await Array.from({ length: 2 }, (_, index) => index + 2).reduce(async (previous, pass) => {
    await previous;
    reload = await import(`${pathToFileURL(artifact).href}?reload=${pass}`);
    v = await call(reload, { action: "start" });
    assert.notEqual(v.generation.id, generation);
    await resumeStopped(30);
    assert.equal(v.generation.state, "completed");
    assert.equal(v.generation.omissions, 0);
    assert.equal(v.generation.replayed, 3);
    assert.deepEqual(v.generation.diagnostics, []);
    db = await reload.openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite"), true);
    try {
      assert.deepEqual(snapshot(db), original);
      assert.deepEqual(
        db
          .prepare(
            "SELECT path,entry,parent_entry,event_id FROM import_entries WHERE generation=? ORDER BY path,entry",
          )
          .all(v.generation.id),
        inherited,
      );
      assert.equal(db.prepare("SELECT count(*) AS n FROM usage_uncertain").get().n, 0);
    } finally {
      db.close();
    }
    assert.equal(leases, 0);
  }, Promise.resolve());
  console.log(
    "Packaged repeated normal import: reopened parent, child and chained fork preserve accepted totals, immutable first owners, captured prices and inherited deduplication.",
  );
  // Opt-in estimates recover readable omissions without changing accepted records or prices.
  const outside = join(root, "outside-bb-workspace");
  mkdirSync(outside);
  for (const id of ["outside-a", "outside-b"]) {
    writeFileSync(
      join(ordinary, `${id}.jsonl`),
      `${[{ ...header(id), cwd: outside }, message("uncertain-shared-entry")]
        .map(JSON.stringify)
        .join("\n")}\n`,
    );
  }
  v = await call(reload, { action: "start", includeUncertain: true });
  await resumeStopped(30);
  assert.equal(v.generation.state, "completed");
  assert.equal(v.generation.includeUncertain, true);
  assert.ok(v.generation.uncertainRecords >= 2);
  const calendarQuery = {
    group: "workspace",
    scope: { kind: "host" },
    startDate: new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10),
    timezone: "UTC",
  };
  const recordedReport = await reload.default.handlers.calendarReport(calendarQuery, context);
  const estimateReport = await reload.default.handlers.calendarReport(
    { ...calendarQuery, includeUncertain: true },
    context,
  );
  assert.notEqual(estimateReport.state, "unavailable");
  assert.equal(recordedReport.summary.totalTokens, 15);
  assert.equal(recordedReport.summary.uncertain, undefined);
  assert.equal(estimateReport.summary.totalTokens, 15);
  assert.deepEqual(estimateReport.summary.uncertain, { records: 1, totalTokens: 5 });
  assert.deepEqual(estimateReport.summary.money, recordedReport.summary.money);
  db = await reload.openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite"), true);
  try {
    assert.deepEqual(snapshot(db), original);
  } finally {
    db.close();
  }
  // An unrelated session cannot claim an inherited ID, even after confirmed repeats.
  writeFileSync(
    join(ordinary, "unrelated.jsonl"),
    `${[header("pi-unrelated"), message("entry-a")].map(JSON.stringify).join("\n")}\n`,
  );
  v = await call(reload, { action: "start" });
  await resumeStopped(30);
  assert.equal(v.generation.state, "completed");
  assert.ok(v.generation.diagnostics.includes("unresolved-ancestry"));
  db = await reload.openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite"), true);
  try {
    assert.deepEqual(snapshot(db), original);
    assert.equal(
      db
        .prepare("SELECT count(*) AS n FROM usage_entry_owners WHERE session_id='pi-unrelated'")
        .get().n,
      0,
    );
  } finally {
    db.close();
  }
  assert.equal(leases, 0);
  console.log(
    "Packaged uncertain history: explicit import opt-in, separate indexed tokens, fork deduplication and unchanged recorded totals/prices passed.",
  );
  await call(reload, { action: "start" });
  await call(reload, { action: "cancel" });
  const response4 = await call(reload, { action: "status" });
  assert.equal(response4.generation.state, "canceled");
  const response5 = await call(reload, { action: "resume" });
  assert.equal(response5.reason, "no-generation");
  // A named pipe on a direct BB candidate must not retain the worker or block the shared control queue.
  const { execFileSync } = await import("node:child_process");
  const { unlinkSync } = await import("node:fs");
  unlinkSync(parent);
  execFileSync("mkfifo", [parent]);
  v = await call(reload, { action: "start" });
  await resumeStopped(20);
  assert.equal(v.generation.state, "completed");
  assert.ok(v.generation.diagnostics.includes("missing-source"));
  await call(reload, { action: "cancel" });
  const readiness2 = await reload.default.handlers.historyReadiness(null, context);
  assert.equal(readiness2.storage, "compatible");
  assert.equal(leases, 0);
  const result = await reload.default.handlers.quota({}, context);
  assert.equal(result.reason, "auth-required");
  lifecycle.abort();
  const response6 = await call(reload, { action: "start" });
  assert.equal(response6.reason, "selection-changed");
  assert.equal(leases, 0);
  console.log(
    "Packaged import: explicit custom roots, import-only real SQLite, distinct provider/Pi IDs, verified fork ancestry and novel child, privacy, UTC/cost preservation, durable reload with no auto-resume, frozen generation, explicit cancel, quota isolation and lease/disposal passed. Node",
    liveOverlap
      ? "Combined confirmed live overlap/fork first-owner and FIFO queue recovery passed."
      : "FIFO queue recovery passed.",
    process.versions.node,
  );
} finally {
  globalThis.fetch = fetch;
  if (agent === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = agent;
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
}
