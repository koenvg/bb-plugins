import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;
assert.ok(Number(process.versions.node.split(".")[0]) >= 22);
const root = mkdtempSync(join(tmpdir(), "bbp20-calendar-bundle-"));
const oldAgent = process.env.PI_CODING_AGENT_DIR;
const oldFetch = globalThis.fetch;
const NativeDate = globalThis.Date;
let clock = NativeDate.parse("2026-10-01T12:00:00Z");
class FixtureDate extends NativeDate {
  constructor(...args) {
    super(...(args.length ? args : [clock]));
  }
  static now() {
    return clock;
  }
}
const event = function event(
  n,
  at = "2026-09-15T12:00:00.000Z",
  workspace = `/workspace-${n % 60}`,
  total = 10,
) {
  return {
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    capturedCost: n === 1 ? 0.123 : null,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 4,
    model: "synthetic",
    occurredAt: at,
    outputTokens: 6,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 3,
    sessionId: "synthetic",
    totalTokens: total,
    version: 1,
    workspace,
  };
};
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  globalThis.Date = FixtureDate;
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const agent = join(root, "agent");
  mkdirSync(agent);
  process.env.PI_CODING_AGENT_DIR = agent;
  const artifact = join(root, "host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), artifact);
  let bundled = await import(pathToFileURL(artifact).href);
  const { signal } = new AbortController();
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const context = {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  const query = {
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-01",
    timezone: "UTC",
  };
  const report2 = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report2.reason, "not-configured");
  await bundled.default.handlers.collectorControl({ action: "install" }, context);
  const historyDir = join(dataDir, "history");
  const path = join(historyDir, "usage-v1.sqlite");
  writeFileSync(
    join(historyDir, "events-v1.jsonl"),
    `${Array.from({ length: 12_060 }, (_, n) => JSON.stringify(event(n + 1))).join("\n")}\n${JSON.stringify(event(20_000, "2026-08-05T12:00:00.000Z", "/expired", 17))}\n`,
  );
  const readUntilReady = async function readUntilReady(remaining) {
    const result = await bundled.default.handlers.historyReadiness(null, context);
    return result.collection.backlog && remaining > 1 ? readUntilReady(remaining - 1) : result;
  };
  const ready = await readUntilReady(80);
  assert.equal(ready.collection.backlog, false);
  const bytes = readFileSync(path);
  const control = readFileSync(join(historyDir, "collector-control-v1.json"));
  const report = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report.state, "partial");
  assert.deepEqual(report.summary, {
    activeEntities: 60,
    excludedTokens: 0,
    money: {
      capturedCost: 0.123,
      pricedEntities: 1,
      pricedRecords: 1,
      reason: "missing-prices",
      records: 12_060,
      state: "partial",
    },
    totalTokens: 120_600,
  });
  assert.equal(report.days.length, 30);
  assert.deepEqual(report.ranking, []);
  assert.equal(report.next, false);
  assert.deepEqual(report.days[14].classes, {
    cacheRead: 24_120,
    cacheWrite: 0,
    input: 48_240,
    output: 72_360,
    reasoning: 36_180,
    state: "available",
  });
  assert.deepEqual(report.days[14].money, report.summary.money);
  assert.equal(
    report.days[0].money.capturedCost,
    null,
    "Uncovered empty date must not become monetary zero",
  );
  assert.deepEqual(readFileSync(path), bytes, "Report aggregation must not rewrite history");
  assert.deepEqual(readFileSync(join(historyDir, "collector-control-v1.json")), control);
  const old = await bundled.default.handlers.calendarReport(
    { ...query, startDate: "2026-08-02" },
    context,
  );
  assert.equal(old.days[3].totalTokens, 17);
  assert.deepEqual(old.days[3].classes, { state: "unavailable" });
  const db = await bundled.openHistoryDatabase(path, true);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 5);
  assert.equal(
    db.prepare("SELECT captured_cost FROM usage_compact WHERE event_id=?").get(event(1).eventId)
      .captured_cost,
    0.123,
  );
  const plan = JSON.stringify(
    db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT sum(total),count(DISTINCT workspace) FROM usage_compact WHERE accepted=1 AND occurred_at>=? AND occurred_at<?",
      )
      .all("2026-09-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"),
  );
  assert.ok(plan.includes("compact_accepted_date"));
  db.close();
  bundled = await import(`${pathToFileURL(artifact).href}?reload=1`);
  const report3 = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report3.summary.totalTokens, 120_600);
  const canceled = { ...context, signal: AbortSignal.abort() };
  const report4 = await bundled.default.handlers.calendarReport(query, canceled);
  assert.equal(report4.reason, "selection-changed");
  // Review regressions: established-control safety and dormant logical expiry, without readiness.
  const controlPath = join(historyDir, "collector-control-v1.json");
  const checkBrokenControl = async (broken) => {
    if (broken === null) {
      rmSync(controlPath);
    } else {
      writeFileSync(controlPath, broken);
    }
    assert.deepEqual(await bundled.default.handlers.calendarReport(query, context), {
      reason: "storage-unavailable",
      state: "unavailable",
    });
    assert.deepEqual(readFileSync(path), bytes, "Unsafe control must not trigger database writes");
  };
  await checkBrokenControl("{");
  await checkBrokenControl(null);
  writeFileSync(controlPath, control);
  clock = NativeDate.parse("2026-11-15T12:00:00Z");
  const dormant = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(dormant.summary.totalTokens, 120_600);
  assert.deepEqual(dormant.days[14].classes, { state: "unavailable" });
  assert.equal(dormant.previous, false);
  assert.equal(dormant.compactFrom, "2026-08-06T00:00:00.000Z");
  clock = NativeDate.parse("2027-02-01T12:00:00Z");
  assert.deepEqual(await bundled.default.handlers.calendarReport(query, context), {
    reason: "range-unavailable",
    state: "unavailable",
  });
  const report5 = await bundled.default.handlers.calendarReport(
    { ...query, startDate: "2026-11-01" },
    context,
  );
  assert.equal(report5.compactFrom, "2026-10-23T00:00:00.000Z");
  assert.deepEqual(readFileSync(path), bytes, "Logical expiry must remain read-only");
  assert.deepEqual(readFileSync(controlPath), control);
  clock = NativeDate.parse("2026-10-01T12:00:00Z");
  // Import-only public handlers, scoped ledger and no collector installation.
  const importedDir = join(root, "import-only");
  const source = join(root, "source");
  const bbSource = join(root, "bb-source");
  const workspace = join(root, "workspace");
  mkdirSync(importedDir);
  mkdirSync(source);
  mkdirSync(bbSource);
  mkdirSync(workspace);
  const importedContext = {
    ...context,
    experimental_paths: { dataDir: importedDir, tempDir: join(root, "import-temp") },
    experimental_retainWorker: () => ({ dispose: () => Promise.resolve() }),
  };
  const command = (inputValue) => ({
    command: inputValue,
    hostId: "host_synthetic",
    knownWorkspaces: [workspace],
  });
  const importResult = await bundled.default.handlers.historicalImport(
    command({
      action: "configure",
      configuration: { bbRoot: bbSource, ordinaryRoots: [source], workspaces: [workspace] },
    }),
    importedContext,
  );
  assert.equal(importResult.reason, "ok");
  await bundled.default.handlers.historyReadiness(
    { identities: { generation: 1, hostId: "host_synthetic", offset: 0, rows: [], total: 0 } },
    importedContext,
  );
  writeFileSync(
    join(source, "owned.jsonl"),
    `${[
      JSON.stringify({
        cwd: workspace,
        id: "owned-session",
        timestamp: "2026-09-15T12:00:00.000Z",
        type: "session",
        version: 3,
      }),
      JSON.stringify({
        id: "entry",
        message: {
          content: "OWNED_SYNTHETIC_CONTENT",
          model: "synthetic",
          provider: "openai-codex",
          role: "assistant",
          timestamp: NativeDate.parse("2026-09-15T12:00:00Z"),
          usage: {
            cacheRead: 2,
            cacheWrite: 0,
            cost: { total: 0 },
            input: 4,
            output: 6,
            totalTokens: 10,
          },
        },
        parentId: null,
        type: "message",
      }),
    ].join("\n")}\n`,
  );
  let imported = await bundled.default.handlers.historicalImport(
    command({ action: "start" }),
    importedContext,
  );
  const finishImport = async function finishImport(remaining) {
    if (remaining === 0 || imported.generation.state === "completed") {
      return;
    }
    imported = await bundled.default.handlers.historicalImport(
      command({ action: "resume" }),
      importedContext,
    );
    await finishImport(remaining - 1);
  };
  await finishImport(10);
  assert.equal(imported.generation.state, "completed");
  const importedReport = await bundled.default.handlers.calendarReport(query, importedContext);
  assert.equal(importedReport.summary.totalTokens, 10);
  assert.equal(importedReport.capture, "unconfirmed");
  assert.equal(importedReport.state, "partial");
  assert.equal(importedReport.days[14].coverage.zero, false);
  assert.deepEqual(importedReport.summary.money, {
    capturedCost: null,
    pricedEntities: 0,
    pricedRecords: 0,
    reason: "missing-prices",
    records: 1,
    state: "unavailable",
  });
  assert.ok(
    !readFileSync(join(importedDir, "history/usage-v1.sqlite")).includes(
      Buffer.from("OWNED_SYNTHETIC_CONTENT"),
    ),
  );
  console.log(
    `Packaged calendar proof passed on Node ${process.versions.node}: persistent reopen, 12,060 records/60 entities, indexed full aggregates, top-50 bounds, expired classes, original cost/schema/control unchanged, cancellation, invalid/missing established control, dormant logical expiry and import-only partial reporting. Synthetic only.`,
  );
} finally {
  globalThis.Date = NativeDate;
  globalThis.fetch = oldFetch;
  if (oldAgent === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = oldAgent;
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
