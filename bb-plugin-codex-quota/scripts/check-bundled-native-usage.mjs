import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;

const root = await realpath(await mkdtemp(join(tmpdir(), "codex-native-usage-bundle-")));
const priorHome = process.env.CODEX_HOME;
const previousAntigravityHome = process.env.ANTIGRAVITY_CLI_HOME;
const originalDate = Date;
const originalFetch = globalThis.fetch;
const now = Date.parse("2026-10-01T12:00:00Z");
let bundled;
try {
  globalThis.Date = class extends originalDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  };
  globalThis.fetch = () => Promise.reject(new Error("Network forbidden"));
  process.env.CODEX_HOME = join(root, "codex");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "absent-antigravity");
  await mkdir(join(process.env.CODEX_HOME, "sessions"), { recursive: true });
  await mkdir(join(process.env.CODEX_HOME, "archived_sessions"));
  const source = await readFile(new URL("../fixtures/native-legacy-usage.jsonl", import.meta.url));
  const file = join(process.env.CODEX_HOME, "sessions", "rollout.jsonl");
  await writeFile(file, source);
  const artifact = join(root, "host.mjs");
  await writeFile(artifact, await readFile(new URL("../dist/host.js", import.meta.url)));
  bundled = await import(pathToFileURL(artifact).href);
  const { signal } = new AbortController();
  const context = {
    experimental_paths: { dataDir: join(root, "data"), tempDir: join(root, "temp") },
    lifecycle: { signal },
    signal,
  };
  await mkdir(context.experimental_paths.dataDir);
  const identities = { generation: 1, hostId: "host_fixture", offset: 0, rows: [], total: 0 };
  const prepare = async function prepare(ctx = context, remaining = 100) {
    if (remaining === 0) {
      throw new Error("Preparation did not settle");
    }
    const value = await bundled.default.handlers.reportPreparation({ identities }, ctx);
    assert.equal(value.state, "available");
    if (value.ingestionPending || value.attribution.backlog) {
      await prepare(ctx, remaining - 1);
    }
  };
  const query = {
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-02",
    timezone: "UTC",
  };
  await prepare();
  const legacyNative = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(legacyNative.summary.totalTokens, 370);
  assert.deepEqual(
    legacyNative.days.flatMap((day) => day.models?.named ?? []),
    [{ model: "synthetic", totalTokens: 370 }],
  );
  const directory = join(context.experimental_paths.dataDir, "history");
  const path = join(directory, "usage-v1.sqlite");
  let db = await bundled.openHistoryDatabase(path);
  db.prepare("INSERT INTO collector_meta VALUES (1,?)").run(new Date(now).toISOString());
  db.close();
  const control = JSON.stringify({
    enabled: false,
    protocol: 2,
    revision: "00000000-0000-4000-8000-000000000099",
  });
  await writeFile(join(directory, "collector-control-v1.json"), control);
  await writeFile(
    join(directory, "events-v1-2026-10-01.jsonl"),
    await readFile(new URL("../fixtures/pi-legacy-usage.jsonl", import.meta.url)),
  );
  await prepare();
  const report = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report.state, "partial");
  assert.equal(report.summary.totalTokens, 450);
  assert.ok(!/speedTokens|otherSpeedTokens/u.test(JSON.stringify(report)));
  assert.equal(report.summary.money.capturedCost, 0.03);
  const modelRows = report.days.flatMap((day) => day.models?.named ?? []);
  assert.deepEqual(modelRows, [{ model: "synthetic", totalTokens: 450 }]);
  assert.equal(report.summary.money.pricedRecords, 1);
  await prepare();
  await prepare();
  const report2 = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report2.summary.totalTokens, 450);
  const bytes = await readFile(path);
  await bundled.default.handlers.calendarReport(query, context);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(await readFile(file), source);
  assert.equal(await readFile(join(directory, "collector-control-v1.json"), "utf-8"), control);
  db = await bundled.openHistoryDatabase(path, true);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 5);
  assert.deepEqual(
    { ...db.prepare("SELECT observed_events,unconfirmed_events FROM history_counters").get() },
    { observed_events: 2, unconfirmed_events: 2 },
  );
  db.close();
  const installed = `${source
    .toString("utf-8")
    .trim()
    .split("\n")
    .map((line) => {
      const row = JSON.parse(line);
      delete row.payload.service_tier;
      return JSON.stringify(row);
    })
    .join("\n")}\n`;
  await writeFile(file, installed);
  const nativeContext = {
    ...context,
    experimental_paths: { ...context.experimental_paths, dataDir: join(root, "installed-format") },
  };
  await mkdir(nativeContext.experimental_paths.dataDir);
  await prepare(nativeContext);
  const normal = await bundled.default.handlers.calendarReport(query, nativeContext);
  assert.equal(normal.summary.totalTokens, 370);
  assert.ok(!/speedTokens|otherSpeedTokens/u.test(JSON.stringify(normal)));
  assert.deepEqual(
    normal.days.flatMap((day) => day.models?.named ?? []),
    [{ model: "synthetic", totalTokens: 370 }],
  );
  console.log(
    JSON.stringify({
      capturedPiCost: 0.03,
      entry: "dist/host.js handlers.reportPreparation/calendarReport",
      models: modelRows,
      nativeOnlyTokens: normal.summary.totalTokens,
      passed: true,
      readOnly: true,
      replaySafe: true,
      totalTokens: 450,
    }),
  );
} finally {
  bundled?.default.dispose?.();
  globalThis.Date = originalDate;
  globalThis.fetch = originalFetch;
  if (priorHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = priorHome;
  }
  if (previousAntigravityHome === undefined) {
    delete process.env.ANTIGRAVITY_CLI_HOME;
  } else {
    process.env.ANTIGRAVITY_CLI_HOME = previousAntigravityHome;
  }
  await rm(root, { force: true, recursive: true });
}
