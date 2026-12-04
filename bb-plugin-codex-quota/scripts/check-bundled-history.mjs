import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  copyFileSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const { join } = nodePath;
// BB's public guide specifies a Node 22 ESM host artifact. Copy it away from package dependencies.
assert.ok(Number(process.versions.node.split(".")[0]) >= 22, "Node host runtime required");
const root = mkdtempSync(join(tmpdir(), "bbp17-bundle-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  const agentDir = join(root, "agent");
  const dataDir = join(root, "host-data");
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  mkdirSync(dataDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.fetch = () => Promise.reject(new Error("Network is forbidden in this proof"));
  const artifact = join(root, "host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), artifact);
  const bundled = await import(pathToFileURL(artifact).href);
  const { signal } = new AbortController();
  const context = {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  const initial = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(initial.state, "not-configured");
  assert.equal(initial.storage, "unconfigured");
  assert.equal(initial.collector, "missing");
  assert.deepEqual(readdirSync(dataDir), []);
  assert.deepEqual(readdirSync(agentDir), []);
  const unconfiguredMaintenance = await bundled.default.handlers.collectorMaintenance(
    { operation: "repair-existing" },
    context,
  );
  assert.equal(unconfiguredMaintenance.kind, "refused");
  assert.equal(unconfiguredMaintenance.reason, "storage-ineligible");
  assert.deepEqual(readdirSync(dataDir), []);
  assert.deepEqual(readdirSync(agentDir), []);
  mkdirSync(join(dataDir, "history"));
  const path = join(dataDir, "history/usage-v1.sqlite");
  let db = await bundled.openHistoryDatabase(path);
  assert.ok(db, "Real host SQLite adapter must be available");
  db.exec(
    "PRAGMA user_version = 1; CREATE TABLE persistence_proof (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  db.transaction(() =>
    db.prepare("INSERT INTO persistence_proof VALUES (?, ?)").run(1, "committed"),
  );
  assert.throws(() =>
    db.transaction(() => {
      db.prepare("INSERT INTO persistence_proof VALUES (?, ?)").run(2, "rolled-back");
      throw new Error("rollback");
    }),
  );
  db.close();
  assert.ok(readFileSync(path).length > 0);
  db = await bundled.openHistoryDatabase(path, true);
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM persistence_proof WHERE id = ?").get(1) },
    { id: 1, value: "committed" },
  );
  assert.equal(db.prepare("SELECT count(*) AS count FROM persistence_proof").get().count, 1);
  db.close();
  const beforeUnknown = readFileSync(path);
  const readiness2 = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(readiness2.storage, "incompatible");
  assert.deepEqual(
    readFileSync(path),
    beforeUnknown,
    "Known version with unknown table layout is protected",
  );
  // Owned fixture, separate from real history.
  renameSync(path, join(root, "adapter-persistence-proof.sqlite"));
  console.log(
    "Packaged Node host: create/commit/rollback/close/reopen/query passed with persistent temporary SQLite. Runtime:",
    process.versions.node,
  );
  // Only this isolated fixture installs an asset. Production readiness has no install path.
  const extension = join(agentDir, "extensions/bb-codex-usage");
  mkdirSync(extension, { recursive: true });
  const unrelated = join(agentDir, "extensions/unrelated.js");
  const unrelatedSource =
    'export default function other(pi) { pi.on("session_shutdown", () => {}); }\n';
  writeFileSync(unrelated, unrelatedSource);
  const settings = JSON.stringify({
    customSetting: "preserved",
    extensions: ["./extensions/unrelated.js"],
  });
  writeFileSync(join(agentDir, "settings.json"), settings);
  const installed = await bundled.default.handlers.collectorControl({ action: "install" }, context);
  assert.equal(installed.state, "available");
  assert.equal(installed.writer, "unconfirmed");
  assert.equal(installed.collection.enabled, true);
  const firstBoundary = installed.collection.firstObservedAt;
  const loaderOutput = execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("check-collector-loading.mjs", import.meta.url)),
      agentDir,
      cwd,
      dataDir,
    ],
    { env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agentDir }, stdio: "pipe" },
  );
  console.log(loaderOutput.toString("utf-8").trim());
  assert.equal(readFileSync(unrelated, "utf-8"), unrelatedSource);
  assert.equal(readFileSync(join(agentDir, "settings.json"), "utf-8"), settings);
  assert.deepEqual(readdirSync(dataDir), ["history"]);
  const readiness3 = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(readiness3.collector, "compatible-v1");
  const collected = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(collected.writer, "observed");
  assert.equal(collected.collection.workspaces[0].totalTokens, 9);
  await bundled.default.handlers.collectorControl({ action: "repair" }, context);
  const repaired = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(repaired.collection.firstObservedAt, firstBoundary);
  assert.equal(repaired.collection.enabled, false);
  const maintenanceControlPath = join(dataDir, "history/collector-control-v1.json");
  const maintenanceAssetPath = join(extension, "index.js");
  const beforeMaintenanceControl = readFileSync(maintenanceControlPath);
  rmSync(maintenanceAssetPath);
  const missingMaintenance = await bundled.default.handlers.collectorMaintenance(
    { operation: "repair-existing" },
    context,
  );
  assert.equal(missingMaintenance.kind, "refused");
  assert.equal(missingMaintenance.reason, "collector-missing");
  assert.deepEqual(readdirSync(extension), []);
  assert.deepEqual(readFileSync(maintenanceControlPath), beforeMaintenanceControl);
  writeFileSync(maintenanceAssetPath, "ordinary incompatible fixture");
  const maintained = await bundled.default.handlers.collectorMaintenance(
    { operation: "repair-existing" },
    context,
  );
  assert.equal(maintained.kind, "repaired");
  assert.deepEqual(maintained.preserved, {
    enabled: false,
    firstObservedAt: firstBoundary,
    pauseCount: 0,
  });
  assert.equal(maintained.readiness.collector, "compatible-v1");
  assert.equal(maintained.readiness.collection.workspaces[0].totalTokens, 9);
  assert.equal(
    readFileSync(maintenanceAssetPath, "utf-8"),
    bundled.packagedCollectorAsset(dataDir),
  );
  const maintainedControl = readFileSync(maintenanceControlPath);
  const maintainedAsset = readFileSync(maintenanceAssetPath);
  const unchangedMaintenance = await bundled.default.handlers.collectorMaintenance(
    { operation: "repair-existing" },
    context,
  );
  assert.equal(unchangedMaintenance.kind, "unchanged");
  assert.equal(unchangedMaintenance.reason, "collector-compatible");
  assert.deepEqual(readFileSync(maintenanceControlPath), maintainedControl);
  assert.deepEqual(readFileSync(maintenanceAssetPath), maintainedAsset);
  console.log(
    "Packaged collector maintenance: missing refusal, paused preservation, retained totals, and compatible no-op passed. Synthetic only.",
  );
  // Lower UUID replay keeps the first owner. Conflicting values are excluded, not selected by UUID.
  const eventLog = join(
    dataDir,
    `history/events-v1-${new Date().toISOString().slice(0, 10)}.jsonl`,
  );
  const confirmationLog = join(
    dataDir,
    `history/confirmations-v1-${new Date().toISOString().slice(0, 10)}.jsonl`,
  );
  const original = JSON.parse(readFileSync(eventLog, "utf-8").split("\n")[0]);
  const binding = readFileSync(confirmationLog, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((row) => row.eventId === original.eventId);
  const { appendFileSync, unlinkSync } = await import("node:fs");
  const replayId = "00000000-0000-4000-8000-000000000101";
  appendFileSync(eventLog, `${JSON.stringify({ ...original, eventId: replayId })}\n`);
  appendFileSync(confirmationLog, `${JSON.stringify({ ...binding, eventId: replayId })}\n`);
  const readiness4 = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(readiness4.collection.workspaces[0].totalTokens, 9);
  const conflictId = "00000000-0000-4000-8000-000000000102";
  appendFileSync(
    eventLog,
    `${JSON.stringify({
      ...original,
      eventId: conflictId,
      totalTokens: 9,
      workspace: "/synthetic-conflict",
    })}\n`,
  );
  appendFileSync(confirmationLog, `${JSON.stringify({ ...binding, eventId: conflictId })}\n`);
  const conflicted = await bundled.default.handlers.historyReadiness(null, context);
  assert.equal(conflicted.collection.conflictingEntries, 1);
  assert.equal(conflicted.collection.workspaces[0].totalTokens, 6);
  const projection = await bundled.openHistoryDatabase(path, true);
  assert.equal(
    projection
      .prepare("SELECT event_id FROM usage_entry_owners WHERE session_id=? AND entry_id=?")
      .get(binding.sessionId, binding.entryId).event_id,
    original.eventId,
  );
  const plan = JSON.stringify(
    projection
      .prepare(
        "EXPLAIN QUERY PLAN SELECT workspace,total_tokens,events FROM workspace_totals ORDER BY total_tokens DESC,workspace LIMIT 51",
      )
      .all(),
  );
  assert.ok(plan.includes("workspace_ranking"));
  assert.ok(!plan.includes("TEMP B-TREE"));
  assert.ok(!plan.includes("usage_events"));
  projection.close();
  // Missing control on an established paused installation stays missing and fail-closed.
  const controlPath = join(dataDir, "history/collector-control-v1.json");
  const pausedControl = readFileSync(controlPath);
  unlinkSync(controlPath);
  const checkUnavailableAction = async (action) => {
    const controlResult = await bundled.default.handlers.collectorControl({ action }, context);
    assert.equal(controlResult.state, "unavailable");
  };
  await checkUnavailableAction("repair");
  await checkUnavailableAction("install");
  await checkUnavailableAction("resume");
  assert.ok(!readdirSync(join(dataDir, "history")).includes("collector-control-v1.json"));
  writeFileSync(controlPath, pausedControl);
  console.log(
    "Packaged review regressions: lost paused control fails closed; stable replay ownership/conflict exclusion and indexed persistent totals passed.",
  );
  // Reload the copied self-contained module and verify durable source progress/totals.
  const reopened = await import(`${pathToFileURL(artifact).href}?reload=1`);
  const readiness5 = await reopened.default.handlers.historyReadiness(null, context);
  assert.equal(readiness5.collection.workspaces[0].totalTokens, 6);
  // Approved retirement control, only against the owned legacy fixture below.
  const legacyEvent = {
    ...original,
    capturedCost: 0.456,
    eventId: "00000000-0000-4000-8000-000000000301",
    occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
    sessionId: "synthetic-legacy",
    workspace: "/legacy-original",
  };
  const expiredLegacy = {
    ...legacyEvent,
    eventId: "00000000-0000-4000-8000-000000000302",
    occurredAt: new Date(Date.now() - 60 * 86_400_000).toISOString(),
  };
  const legacyBody = `${JSON.stringify(legacyEvent)}\n`;
  const expiredBody = `${JSON.stringify(expiredLegacy)}\n`;
  const legacyDirectory = join(dataDir, "history");
  const legacyEvents = join(legacyDirectory, "events-v1.jsonl");
  const legacyConfirmations = join(legacyDirectory, "confirmations-v1.jsonl");
  writeFileSync(legacyEvents, legacyBody + expiredBody);
  const keptConfirmation = `${JSON.stringify({
    entryId: "retained-entry",
    eventId: legacyEvent.eventId,
    sessionId: legacyEvent.sessionId,
    version: 1,
  })}\n`;
  writeFileSync(
    legacyConfirmations,
    `${
      keptConfirmation +
      JSON.stringify({
        entryId: "expired-entry",
        eventId: expiredLegacy.eventId,
        sessionId: expiredLegacy.sessionId,
        version: 1,
      })
    }\n`,
  );
  await reopened.default.handlers.collectorControl({ action: "pause" }, context);
  const prepared = await reopened.default.handlers.collectorControl(
    { action: "prepare-legacy" },
    context,
  );
  assert.equal(prepared.health.legacyRetirement.phase, "awaiting-confirmation");
  const controlResult = await reopened.default.handlers.collectorControl(
    {
      action: "retire-legacy",
      confirmation: {
        legacyWritersStopped: true,
        token: "00000000-0000-4000-8000-000000000399",
      },
    },
    context,
  );
  assert.equal(controlResult.reason, "retirement-incomplete");
  assert.equal(readFileSync(legacyEvents, "utf-8"), legacyBody + expiredBody);
  let retired = await reopened.default.handlers.collectorControl(
    {
      action: "retire-legacy",
      confirmation: { legacyWritersStopped: true, token: prepared.health.legacyRetirement.token },
    },
    context,
  );
  const finishRetirement = async (remaining) => {
    if (remaining === 0 || retired.health.legacyRetirement.phase === "complete") {
      return;
    }
    retired = await reopened.default.handlers.historyReadiness(null, context);
    await finishRetirement(remaining - 1);
  };
  await finishRetirement(10);
  assert.equal(retired.health.legacyRetirement.phase, "complete");
  assert.equal(retired.collection.enabled, false);
  assert.equal(
    readFileSync(join(legacyDirectory, "events-legacy-retained-v1.jsonl"), "utf-8"),
    legacyBody,
  );
  assert.equal(
    readFileSync(join(legacyDirectory, "confirmations-legacy-retained-v1.jsonl"), "utf-8"),
    keptConfirmation,
  );
  assert.ok(!readdirSync(legacyDirectory).includes("events-v1.jsonl"));
  assert.ok(!readdirSync(legacyDirectory).includes("confirmations-v1.jsonl"));
  const legacyReload = await import(`${pathToFileURL(artifact).href}?legacy-reload=1`);
  const readiness6 = await legacyReload.default.handlers.historyReadiness(null, context);
  assert.equal(readiness6.health.legacyRetirement.phase, "complete");
  const legacyDb = await bundled.openHistoryDatabase(path, true);
  assert.deepEqual(
    {
      ...legacyDb
        .prepare("SELECT occurred_at,workspace,captured_cost FROM usage_compact WHERE event_id=?")
        .get(legacyEvent.eventId),
    },
    { captured_cost: 0.456, occurred_at: legacyEvent.occurredAt, workspace: legacyEvent.workspace },
  );
  assert.equal(
    legacyDb
      .prepare("SELECT event_id FROM usage_entry_owners WHERE session_id=? AND entry_id=?")
      .get(legacyEvent.sessionId, "retained-entry").event_id,
    legacyEvent.eventId,
  );
  assert.equal(legacyDb.prepare("PRAGMA user_version").get().user_version, 5);
  legacyDb.close();
  console.log(
    "Packaged legacy retirement: paused fresh consent, invalid-token rejection, bounded tail/copy, original body/time/workspace/cost/ownership and disabled durable reopen passed. Synthetic only.",
  );
  // Retention/recovery proof uses only owned persistent fixture data, never installed user storage.
  const oldTime = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const oldId = "00000000-0000-4000-8000-000000000123";
  appendFileSync(
    eventLog,
    `${JSON.stringify({
      ...original,
      capturedCost: 0.321,
      eventId: oldId,
      occurredAt: oldTime,
      sessionId: "retained-session",
      totalTokens: 17,
      workspace: "/retained-original",
    })}\n`,
  );
  const retained = await reopened.default.handlers.historyReadiness(null, context);
  assert.equal(
    retained.collection.workspaces.find((row) => row.workspace === "/retained-original")
      .totalTokens,
    17,
  );
  let retainedDb = await bundled.openHistoryDatabase(path, true);
  assert.equal(
    retainedDb.prepare("SELECT count(*) AS n FROM usage_events WHERE event_id=?").get(oldId).n,
    0,
  );
  assert.equal(
    retainedDb.prepare("SELECT captured_cost FROM usage_compact WHERE event_id=?").get(oldId)
      .captured_cost,
    0.321,
  );
  const owner = retainedDb
    .prepare("SELECT recorded_host FROM usage_compact WHERE event_id=?")
    .get(oldId).recorded_host;
  retainedDb.close();
  writeFileSync(path, "confirmed-corrupt-fixture");
  writeFileSync(`${path}-wal`, "fixture-sidecar");
  const recovered = await reopened.default.handlers.historyReadiness(null, context);
  assert.equal(recovered.health.state, "recovered");
  assert.equal(recovered.health.recoveryGaps.length, 1);
  assert.equal(
    recovered.collection.workspaces.some((row) => row.workspace === "/retained-original"),
    false,
    "Expired detail sources are not permitted recovery input",
  );
  const quarantine = readdirSync(join(dataDir, "history")).find((name) =>
    name.startsWith("quarantine-"),
  );
  assert.equal(
    readFileSync(join(dataDir, "history", quarantine, "usage-v1.sqlite-wal"), "utf-8"),
    "fixture-sidecar",
  );
  retainedDb = await bundled.openHistoryDatabase(path, true);
  assert.equal(
    retainedDb.prepare("SELECT host_key FROM history_owner WHERE id=1").get().host_key,
    owner,
  );
  retainedDb.close();
  console.log(
    "Packaged BBP-23: expired classes absent, compact original tokens/cost/host retained, confirmed corruption and sidecar quarantine, retained-source-only rebuild and lost interval passed.",
  );
  console.log(
    "Packaged host controls and real persistent reconciliation/reload passed. Synthetic only; live capture is not proved.",
  );
} finally {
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
