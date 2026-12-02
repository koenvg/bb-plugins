// Actual pre-integration artifact against actual combined schema. Owned fixture only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";

const { join } = nodePath;

const { 2: source } = process.argv;
assert.ok(source, "Pass the preserved schema-3 host artifact path");
assert.equal(
  createHash("sha256").update(readFileSync(source)).digest("hex"),
  "f595a52ca254eb1c4aee626e258d132c0ea3799239e83d113d28cc9d04120af4",
  "Use the exact pre-integration schema-3 artifact",
);
const root = mkdtempSync(join(tmpdir(), "bbp16-prior-"));
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
const sqlite = createRequire(import.meta.url)("node:sqlite");
const Original = sqlite.DatabaseSync;
const load = (path) => import(pathToFileURL(path).href);
const snapshot = function snapshot(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? snapshot(join(path, entry.name))
      : [[join(path, entry.name), readFileSync(join(path, entry.name))]],
  );
};
try {
  const dataDir = join(root, "data");
  const agent = join(root, "agent");
  const directory = join(dataDir, "history");
  const path = join(directory, "usage-v1.sqlite");
  mkdirSync(dataDir);
  mkdirSync(agent);
  process.env.PI_CODING_AGENT_DIR = agent;
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  const currentPath = join(root, "current-host.mjs");
  copyFileSync(new URL("../dist/host.js", import.meta.url), currentPath);
  const current = await load(currentPath);
  const prior = await load(source);
  const { signal } = new AbortController();
  const context = {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  // Public handler installs and pauses only this isolated fixture. No Pi session runs.
  const controlResult = await current.default.handlers.collectorControl(
    { action: "install" },
    context,
  );
  assert.equal(controlResult.state, "available");
  const controlResult2 = await current.default.handlers.collectorControl(
    { action: "pause" },
    context,
  );
  assert.equal(controlResult2.collection.enabled, false);
  const db = await current.openHistoryDatabase(path);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 5);
  for (const table of [
    "usage_compact",
    "usage_expired",
    "history_legacy_pending",
    "history_writer_observation",
    "identity_receipt",
    "import_generations",
  ]) {
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table),
    );
  }
  db.exec(
    "CREATE TABLE owned_proof(id INTEGER PRIMARY KEY,value TEXT NOT NULL); INSERT INTO owned_proof VALUES(1,'preserved')",
  );
  db.close();
  const database = readFileSync(path);
  const control = readFileSync(join(directory, "collector-control-v1.json"));
  const agentFiles = snapshot(agent);
  const opens = [];
  sqlite.DatabaseSync = new Proxy(Original, {
    construct(target, args, newTarget) {
      if (args[0] !== ":memory:") {
        opens.push(args[0]);
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  syncBuiltinESMExports();
  const verifySchemaRejection = async (wal) => {
    if (wal) {
      writeFileSync(`${path}-wal`, "owned-unsettled-wal");
      writeFileSync(`${path}-shm`, "owned-unsettled-shm");
    }
    const ready = await prior.default.handlers.historyReadiness(null, context);
    assert.equal(ready.storage, "incompatible");
    assert.equal(ready.reason, "storage-incompatible");
    const repair = await prior.default.handlers.collectorControl({ action: "repair" }, context);
    assert.equal(repair.storage, "incompatible");
    assert.deepEqual(
      opens,
      [],
      "Prior artifact must reject combined schema 5 before database open",
    );
    assert.deepEqual(readFileSync(path), database);
    assert.deepEqual(readFileSync(join(directory, "collector-control-v1.json")), control);
    if (wal) {
      assert.equal(readFileSync(`${path}-wal`, "utf-8"), "owned-unsettled-wal");
      assert.equal(readFileSync(`${path}-shm`, "utf-8"), "owned-unsettled-shm");
    }
    assert.deepEqual(snapshot(agent), agentFiles);
    assert.ok(!readdirSync(directory).some((name) => name.includes("quarantine")));
  };
  await verifySchemaRejection(false);
  await verifySchemaRejection(true);
  console.log(
    "Actual schema-3 artifact rejected actual combined schema 5 before database open; database/control/WAL/SHM/agent preserved. Node",
    process.versions.node,
  );
} finally {
  sqlite.DatabaseSync = Original;
  syncBuiltinESMExports();
  globalThis.fetch = previousFetch;
  if (previousAgent === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgent;
  }
  rmSync(root, { force: true, recursive: true });
}
