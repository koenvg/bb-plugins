import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;
const root = mkdtempSync(join(tmpdir(), "graph-live-bundle-"));
const oldAgent = process.env.PI_CODING_AGENT_DIR;
const oldFetch = globalThis.fetch;
const NativeDate = Date;
const now = NativeDate.parse("2026-10-01T12:00:00Z");
let bundled;
const previousCodexHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
const confirmation = (r, n) => ({
  entryId: `entry-${n + 1}`,
  eventId: r.eventId,
  sessionId: r.sessionId,
  version: 1,
});
try {
  // Native input is absent unless this check creates its own fixture.
  process.env.CODEX_HOME = join(root, "absent-codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  globalThis.Date = class extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  };
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const agent = join(root, "agent");
  const dataDir = join(root, "data");
  mkdirSync(agent);
  mkdirSync(dataDir);
  process.env.PI_CODING_AGENT_DIR = agent;
  const artifact = join(root, "host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), artifact);
  bundled = await import(pathToFileURL(artifact).href);
  const { signal } = new AbortController();
  const context = {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  // Fixture bootstrap only. Graph checks below never call management or install anything.
  const setup = await bundled.default.handlers.collectorControl({ action: "install" }, context);
  assert.equal(setup.state, "available");
  const directory = join(dataDir, "history");
  const path = join(directory, "usage-v1.sqlite");
  const control = readFileSync(join(directory, "collector-control-v1.json"));
  const identities = { generation: 1, hostId: "host_synthetic", offset: 0, rows: [], total: 0 };
  const query = {
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-02",
    timezone: "UTC",
  };
  const calls = [];
  const call = (method, input) => {
    calls.push(method);
    return bundled.default.handlers[method](input, context);
  };
  const prepare = () => call("reportPreparation", { identities });
  const read = () => call("calendarReport", query);
  const preparation = await prepare();
  assert.equal(preparation.state, "available");
  const storedValue = await read();
  assert.equal(storedValue.summary.totalTokens, 0);
  const records = Array.from({ length: 501 }, (_, n) => ({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost: 0.125,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
    inputTokens: 4,
    model: "synthetic",
    occurredAt: "2026-10-01T10:00:00.000Z",
    outputTokens: 3,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 0,
    sessionId: "synthetic",
    totalTokens: 7,
    version: 1,
    workspace: "/original",
  }));
  const source = join(directory, "events-v1-2026-10-01.jsonl");
  const confirmations = join(directory, "confirmations-v1-2026-10-01.jsonl");
  writeFileSync(source, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  writeFileSync(
    confirmations,
    `${records.map((r, n) => JSON.stringify(confirmation(r, n))).join("\n")}\n`,
  );
  const storedValue2 = await read();
  assert.equal(storedValue2.summary.totalTokens, 0, "Calendar reads must stay read-only");
  const progress = new Set();
  let batches = 0;
  const prepareUntilSettled = async () => {
    const result = await prepare();
    assert.equal(result.state, "available");
    assert.equal(result.attribution.discovery, "complete");
    assert.equal(typeof result.ingestionPending, "boolean");
    assert.match(result.progress, /^[a-f0-9]{64}$/u);
    assert.ok(!JSON.stringify(result).includes(records[0].eventId));
    progress.add(result.progress);
    batches += 1;
    if (!result.ingestionPending && !result.attribution.backlog) {
      return;
    }
    assert.ok(batches < 10, "Bounded preparation must settle this fixture");
    await prepareUntilSettled();
  };
  await prepareUntilSettled();
  assert.ok(batches >= 3);
  assert.equal(progress.size, batches);
  const report = await read();
  assert.equal(report.summary.totalTokens, 3507);
  assert.equal(report.summary.money.capturedCost, 62.625);
  assert.equal(report.days.at(-1).date, "2026-10-01");
  assert.equal(report.days.at(-1).totalTokens, 3507);
  assert.equal(report.days.at(-1).coverage.zero, false);
  assert.equal(report.state, "partial");
  const sources = [readFileSync(source), readFileSync(confirmations)];
  const unchanged = await prepare();
  const preparation2 = await prepare();
  assert.equal(preparation2.progress, unchanged.progress);
  assert.deepEqual([readFileSync(source), readFileSync(confirmations)], sources);
  // Every request already reopens SQLite. Reload the complete artifact as well.
  await bundled.default.dispose();
  bundled = await import(`${pathToFileURL(artifact).href}?reload=1`);
  const storedValue3 = await read();
  assert.deepEqual(storedValue3.summary, report.summary);
  appendFileSync(source, `${JSON.stringify(records[0])}\n`);
  appendFileSync(confirmations, `${JSON.stringify(confirmation(records[0], 0))}\n`);
  await prepare();
  const storedValue4 = await read();
  assert.deepEqual(storedValue4.summary, report.summary);
  assert.deepEqual(readFileSync(join(directory, "collector-control-v1.json")), control);
  const db = await bundled.openHistoryDatabase(path, true);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 5);
    assert.equal(db.prepare("SELECT count(*) AS n FROM usage_compact").get().n, 501);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM usage_compact WHERE confirmed=1 AND captured_cost=0.125",
        )
        .get().n,
      501,
    );
  } finally {
    db.close();
  }
  // Prove the shipped offline upgrade against this owned legacy database.
  const legacy = await bundled.openHistoryDatabase(path);
  // Reconstruct the supported old schema-4 layout, not damaged schema-5 storage.
  legacy.exec(
    "DROP TABLE usage_metadata; DROP TABLE usage_response_owners; DROP TABLE native_sources; DROP TABLE native_discovery; DROP TABLE identity_uncertain; PRAGMA user_version=4",
  );
  legacy.close();
  const beforeUpgrade = readFileSync(path);
  const preparation3 = await prepare();
  assert.equal(preparation3.reason, "storage-incompatible");
  assert.deepEqual(readFileSync(path), beforeUpgrade);
  const packageDir = join(root, "upgrade-package");
  mkdirSync(join(packageDir, "scripts"), { recursive: true });
  mkdirSync(join(packageDir, "dist"));
  writeFileSync(join(packageDir, "package.json"), '{"type":"module"}');
  copyFileSync(artifact, join(packageDir, "dist", "host.js"));
  const upgradeScript = join(packageDir, "scripts", "upgrade-identity-storage.mjs");
  copyFileSync(new URL("upgrade-identity-storage.mjs", import.meta.url), upgradeScript);
  const upgrade = (...args) =>
    spawnSync(process.execPath, [upgradeScript, "--data-dir", dataDir, ...args], {
      encoding: "utf-8",
      timeout: 20_000,
    });
  let applied = upgrade();
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).state, "ready");
  assert.deepEqual(readFileSync(path), beforeUpgrade);
  applied = upgrade("--apply");
  assert.equal(applied.status, 1);
  assert.deepEqual(readFileSync(path), beforeUpgrade);
  applied = upgrade("--apply", "--backup", path);
  assert.equal(applied.status, 1);
  assert.deepEqual(readFileSync(path), beforeUpgrade);
  const historyAlias = join(root, "outside-alias");
  symlinkSync(directory, historyAlias);
  for (const parent of ["new-backups", "existing-backups"]) {
    if (parent === "existing-backups") {
      mkdirSync(join(directory, parent), { mode: 0o700 });
    }
    const aliasBackup = join(historyAlias, parent, "before.sqlite");
    applied = upgrade("--apply", "--backup", aliasBackup);
    assert.equal(applied.status, 1, "Reject a symlink ancestor into live history");
    assert.deepEqual(readFileSync(path), beforeUpgrade);
    assert.equal(existsSync(aliasBackup), false);
    if (parent === "new-backups") {
      assert.equal(existsSync(join(directory, parent)), false);
    }
  }
  mkdirSync(join(root, "private-backup"), { mode: 0o700 });
  const existingBackup = join(root, "private-backup", "existing.sqlite");
  writeFileSync(existingBackup, "keep this existing file", { mode: 0o600 });
  applied = upgrade("--apply", "--backup", existingBackup);
  assert.equal(applied.status, 1);
  assert.equal(readFileSync(existingBackup, "utf-8"), "keep this existing file");
  assert.deepEqual(readFileSync(path), beforeUpgrade);
  const backupPath = join(root, "private-backup", "before.sqlite");
  applied = upgrade("--apply", "--backup", backupPath);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).state, "upgraded");
  const saved = await bundled.openHistoryDatabase(backupPath, true);
  assert.equal(saved.prepare("SELECT count(*) AS n FROM usage_compact").get().n, 501);
  assert.equal(
    saved.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='identity_uncertain'").get()
      .n,
    0,
  );
  saved.close();
  const savedBytes = readFileSync(backupPath);
  applied = upgrade("--apply", "--backup", backupPath);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).state, "current");
  assert.deepEqual(readFileSync(backupPath), savedBytes);
  const prepareAfterUpgrade = async (remaining) => {
    const result = await prepare();
    assert.equal(result.state, "available");
    if (!result.attribution.backlog && !result.ingestionPending) {
      return;
    }
    assert.ok(remaining > 1, "Upgraded preparation must settle");
    await prepareAfterUpgrade(remaining - 1);
  };
  await prepareAfterUpgrade(5);
  const storedValue5 = await read();
  assert.deepEqual(storedValue5.summary, report.summary);
  assert.deepEqual(readFileSync(join(directory, "collector-control-v1.json")), control);
  assert.ok(calls.every((method) => ["reportPreparation", "calendarReport"].includes(method)));
  console.log(
    `Packaged live graph refresh passed on Node ${process.versions.node}: ${batches} bounded batches, new confirmed records, original date/tokens/prices, read-only reports, no management calls after fixture setup, unchanged controls/logs, artifact reload and replay; legacy-layout rejection, explicit offline upgrade with private backup, idempotency and post-upgrade settlement. Synthetic only.`,
  );
} finally {
  await bundled?.default.dispose();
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
