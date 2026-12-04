import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

const { join } = nodePath;
// Owned synthetic package proof. No installed source, real capture, account or transcript access.
const root = mkdtempSync(join(tmpdir(), "bbp21-money-bundle-"));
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
const query = {
  group: "workspace",
  scope: { kind: "host" },
  startDate: "2026-09-01",
  timezone: "UTC",
};
const event = (n, cost, at = "2026-09-15T12:00:00.000Z", workspace = `/workspace-${n % 60}`) => ({
  cacheReadTokens: 2,
  cacheWriteTokens: 0,
  capturedCost: cost,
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
  totalTokens: 10,
  version: 1,
  workspace,
});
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
  await bundled.default.handlers.collectorControl({ action: "install" }, context);
  const historyDir = join(dataDir, "history");
  const path = join(historyDir, "usage-v1.sqlite");
  writeFileSync(
    join(historyDir, "events-v1.jsonl"),
    `${[
      ...Array.from({ length: 12_060 }, (_, n) => event(n + 1, (n + 1) % 60 === 59 ? null : 1e9)),
      event(20_001, Number.MIN_VALUE, "2026-08-05T12:00:00.000Z", "/tiny-original"),
    ]
      .map((value) => JSON.stringify(value))
      .join("\n")}\n`,
  );
  const readUntilReady = async (remaining) => {
    const result = await bundled.default.handlers.historyReadiness(null, context);
    return result.collection.backlog && remaining > 1 ? readUntilReady(remaining - 1) : result;
  };
  const ready = await readUntilReady(80);
  assert.equal(ready.collection.backlog, false);
  const bytes = readFileSync(path);
  const control = readFileSync(join(historyDir, "collector-control-v1.json"));
  const report = await bundled.default.handlers.calendarReport(query, context);
  assert.equal(report.summary.totalTokens, 120_600);
  assert.equal(report.summary.activeEntities, 60);
  assert.deepEqual(report.summary.money, {
    capturedCost: 11_859_000_000_000,
    pricedEntities: 59,
    pricedRecords: 11_859,
    reason: "missing-prices",
    records: 12_060,
    state: "partial",
  });
  assert.deepEqual(report.days[14].money, report.summary.money);
  const compared = await bundled.default.handlers.calendarReport(
    { ...query, comparison: true },
    context,
  );
  assert.deepEqual(compared.comparison.query, {
    ...query,
    comparison: true,
    startDate: "2026-08-02",
  });
  assert.equal(compared.comparison.observedAt, compared.observedAt);
  assert.equal(compared.comparison.percentage, null);
  assert.equal(compared.comparison.prior.summary.totalTokens, 10);
  assert.equal(compared.comparison.prior.summary.money.capturedCost, Number.MIN_VALUE);
  assert.equal(compared.comparison.reasons.tokens, "collection-unproved");
  assert.equal(compared.comparison.reasons.cost, "collection-unproved");
  assert.deepEqual(compared.summary.money, report.summary.money);
  const tinyQuery = {
    ...query,
    scope: { kind: "workspace", workspace: "/tiny-original" },
    startDate: "2026-08-02",
  };
  const tiny = await bundled.default.handlers.calendarReport(tinyQuery, context);
  assert.deepEqual(tiny.summary.money, {
    capturedCost: Number.MIN_VALUE,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  });
  assert.deepEqual(tiny.days[3].classes, { state: "unavailable" });
  bundled = await import(`${pathToFileURL(artifact).href}?reopen=1`);
  const report2 = await bundled.default.handlers.calendarReport(tinyQuery, context);
  assert.equal(report2.summary.money.capturedCost, Number.MIN_VALUE);
  clock = NativeDate.parse("2026-11-15T12:00:00Z");
  const dormant = await bundled.default.handlers.calendarReport(query, context);
  assert.deepEqual(dormant.summary.money, report.summary.money);
  assert.deepEqual(dormant.days[14].classes, { state: "unavailable" });
  const expiredPrior = await bundled.default.handlers.calendarReport(
    { ...query, comparison: true },
    context,
  );
  assert.deepEqual(expiredPrior.summary.money, report.summary.money);
  assert.deepEqual(expiredPrior.comparison.prior, {
    reason: "range-unavailable",
    state: "unavailable",
  });
  assert.equal(expiredPrior.comparison.reasons.tokens, "prior-unavailable");
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(join(historyDir, "collector-control-v1.json")), control);
  const report3 = await bundled.default.handlers.calendarReport(
    { ...query, comparison: true },
    { ...context, signal: AbortSignal.abort() },
  );
  assert.equal(report3.reason, "selection-changed");
  clock = NativeDate.parse("2026-10-01T12:00:00Z");
  // Original import prices, including invalid/zero prices, enter the canonical index through real packaged handlers.
  const importedDir = join(root, "import-only");
  const source = join(root, "ordinary-source");
  const bbRoot = join(root, "bb-source");
  for (const directory of [importedDir, source, bbRoot]) {
    mkdirSync(directory);
  }
  const prices = [4, 6, 0, -1, "invalid", null];
  const workspaces = prices.map((_, n) => join(root, `owned-workspace-${n}`));
  for (const directoryValue of workspaces) {
    mkdirSync(directoryValue);
  }
  const importedContext = {
    ...context,
    experimental_paths: { dataDir: importedDir, tempDir: join(root, "import-temp") },
    experimental_retainWorker: () => ({ dispose: () => Promise.resolve() }),
  };
  const command = (inputValue) => ({
    command: inputValue,
    hostId: "host_synthetic",
    knownWorkspaces: workspaces,
  });
  const importResult = await bundled.default.handlers.historicalImport(
    command({
      action: "configure",
      configuration: { bbRoot, ordinaryRoots: [source], workspaces },
    }),
    importedContext,
  );
  assert.equal(importResult.reason, "ok");
  await bundled.default.handlers.historyReadiness(
    { identities: { generation: 1, hostId: "host_synthetic", offset: 0, rows: [], total: 0 } },
    importedContext,
  );
  for (const [n, cost] of prices.entries()) {
    writeFileSync(
      join(source, `owned-${n}.jsonl`),
      `${[
        { cwd: workspaces[n], id: `owned-session-${n}`, type: "session", version: 3 },
        {
          id: `entry-${n}`,
          message: {
            content: "OWNED_SYNTHETIC_CONTENT",
            model: "synthetic",
            provider: "openai-codex",
            role: "assistant",
            timestamp: NativeDate.parse("2026-09-15T12:00:00Z"),
            usage: {
              cacheRead: 0,
              cacheWrite: 0,
              cost: { total: cost },
              input: 4,
              output: 6,
              totalTokens: 10,
            },
          },
          parentId: null,
          type: "message",
        },
      ]
        .map((value) => JSON.stringify(value))
        .join("\n")}\n`,
    );
  }
  let imported = await bundled.default.handlers.historicalImport(
    command({ action: "start" }),
    importedContext,
  );
  const finishImport = async (remaining) => {
    if (remaining === 0 || imported.generation.state === "completed") {
      return;
    }
    imported = await bundled.default.handlers.historicalImport(
      command({ action: "resume" }),
      importedContext,
    );
    await finishImport(remaining - 1);
  };
  await finishImport(15);
  assert.equal(imported.generation.state, "completed");
  const known = await bundled.default.handlers.calendarReport(query, importedContext);
  assert.equal(known.summary.totalTokens, 60);
  assert.equal(known.summary.activeEntities, 6);
  assert.equal(known.capture, "unconfirmed");
  assert.deepEqual(known.summary.money, {
    capturedCost: 10,
    pricedEntities: 2,
    pricedRecords: 2,
    reason: "missing-prices",
    records: 6,
    state: "partial",
  });
  assert.equal(known.days[14].coverage.state, "imported");
  const importedComparison = await bundled.default.handlers.calendarReport(
    { ...query, comparison: true },
    importedContext,
  );
  assert.equal(importedComparison.comparison.prior.coverage.backlog, false);
  assert.equal(importedComparison.comparison.prior.state, "unknown");
  assert.equal(importedComparison.comparison.prior.summary.money.capturedCost, null);
  assert.equal(importedComparison.comparison.reasons.tokens, "collection-unproved");
  assert.equal(importedComparison.comparison.percentage, null);
  const unpriced = await bundled.default.handlers.calendarReport(
    { ...query, scope: { kind: "workspace", workspace: workspaces[2] } },
    importedContext,
  );
  assert.equal(unpriced.summary.totalTokens, 10);
  assert.equal(unpriced.summary.money.capturedCost, null);
  assert.equal(unpriced.summary.money.state, "unavailable");
  assert.equal(unpriced.summary.money.pricedRecords, 0);
  assert.ok(
    !readFileSync(join(importedDir, "history/usage-v1.sqlite")).includes(
      Buffer.from("OWNED_SYNTHETIC_CONTENT"),
    ),
  );
  console.log(
    `Packaged captured-money/comparison proof passed on Node ${process.versions.node}: real SQLite/reopen, all 12,060 accepted records and 59 priced entities beyond top 50, large safe sum, minimum positive price after class expiry, original import prices, unpriced tokens, same-clock adjacent subtotals, expired prior preserving current, settled-import unknown prior, read-only facts/control and cancellation. Synthetic only. Active percentages remain unavailable; no canonical money-overflow ledger proof.`,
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
