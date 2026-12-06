import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { whileAsync } from "../../serial.js";
import { afterEach, expect, it } from "vitest";
import { createHostHistory } from "../history-host.js";
import type { HostHistory } from "../history-host.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { projectCompactRecord } from "../storage/history-projection.js";
import { parseCompact } from "../collection/usage-record.js";
import { usageDigest, usageEvidence } from "../collection/usage-evidence.js";
import type { IdentityBatch } from "../identity/identity-contract.js";
import type { HistoryReadContext } from "../history-maintenance.js";
import type { CalendarQuery } from "../calendar/calendar-contract.js";
import { projectTokenModels } from "../calendar/calendar-models.js";
import { recordCoverage } from "../collection/history-coverage.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
const histories: HostHistory[] = [];

afterEach(async () => {
  for (const history of histories.splice(0)) {
    history.dispose();
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const now = Date.parse("2026-12-02T12:00:00Z");
const query: CalendarQuery = {
  group: "workspace",
  scope: { kind: "host" },
  startDate: "2026-11-03",
  timezone: "UTC",
};

const ndjson = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

const plannerResponse = (
  stepIndex: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  cache_read_tokens: 15_034,
  created_at: "2026-12-02T07:37:25Z",
  input_tokens: 10_280,
  model: "gemini-4-neon-high",
  output_tokens: 291,
  source: "MODEL",
  status: "DONE",
  step_index: stepIndex,
  type: "PLANNER_RESPONSE",
  ...overrides,
});

const writeTranscript = async function writeTranscript(
  antigravityHome: string,
  conversationId: string,
  content: string,
) {
  const dir = join(antigravityHome, "brain", conversationId, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "transcript.jsonl");
  await writeFile(file, content);
  return file;
};

const writeSummaryDb = async function writeSummaryDb(
  antigravityHome: string,
  rows: readonly { conversationId: string; workspaceUris: string }[],
) {
  const dbPath = join(antigravityHome, "conversation_summaries.db");
  const db = requireFixtureValue(await openHistoryDatabase(dbPath));
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)",
    );
    const stmt = db.prepare(
      "INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)",
    );
    for (const row of rows) {
      stmt.run(row.conversationId, row.workspaceUris);
    }
  } finally {
    db.close();
  }
};

const setup = async function setup(
  options: {
    antigravityLines?: number;
    antigravityRead?: () => void;
    codexHome?: () => string;
    nativeRead?: () => void;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "antigravity-usage-")));
  roots.push(root);
  const antigravityHome = join(root, "antigravity");
  const dataDir = join(root, "data");
  await mkdir(join(antigravityHome, "brain"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const context: HistoryReadContext & { identities: IdentityBatch } = {
    dataDir,
    identities: { generation: 1, hostId: "host_ag", offset: 0, rows: [], total: 0 },
    signal: new AbortController().signal,
  };
  const make = (overrides: Partial<typeof options> = {}) => {
    const merged = { ...options, ...overrides };
    const h = createHostHistory({
      antigravityHome: () => antigravityHome,
      antigravityLines: merged.antigravityLines,
      antigravityRead: merged.antigravityRead,
      codexHome: merged.codexHome,
      nativeRead: merged.nativeRead,
      now: () => now,
    });
    histories.push(h);
    return h;
  };
  const history = make();
  const dbPath = join(dataDir, "history", "usage-v1.sqlite");
  const prepare = async function prepare(h = history) {
    let settled: Awaited<ReturnType<NonNullable<HostHistory["prepare"]>>> | undefined;
    let attempts = 0;
    await whileAsync(async () => {
      if (attempts >= 200) {
        return false;
      }
      attempts += 1;
      const result = await requireFixtureValue(h.prepare)(context);
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      if (!result.ingestionPending && !result.attribution.backlog) {
        settled = result;
        return false;
      }
      return true;
    });
    if (!settled) {
      throw new Error("Antigravity fixture did not settle");
    }
    return settled;
  };
  const report = async function report(q = query, h = history) {
    const result = await h.report(q, context);
    if (result.state === "unavailable") {
      throw new Error(result.reason);
    }
    return result;
  };
  return { antigravityHome, context, dataDir, dbPath, history, make, prepare, report, root };
};

it("ingests Antigravity transcripts, skips non-model lines, sums separate cacheRead tokens, and resolves workspaces", async () => {
  const f = await setup();
  const workspacePath = join(f.root, "workspace-repo");
  await writeSummaryDb(f.antigravityHome, [
    {
      conversationId: "conv-with-workspace",
      workspaceUris: JSON.stringify([pathToFileURL(workspacePath).href]),
    },
    {
      conversationId: "conv-empty-workspace",
      workspaceUris: "",
    },
  ]);
  await writeTranscript(
    f.antigravityHome,
    "conv-with-workspace",
    ndjson([
      { source: "USER", status: "DONE", step_index: 1, type: "GENERIC" },
      { source: "MODEL", status: "RUNNING", step_index: 2, type: "PLANNER_RESPONSE" },
      {
        created_at: "2026-12-02T07:37:00Z",
        model: "gemini-4-neon-high",
        source: "MODEL",
        status: "DONE",
        step_index: 3,
        type: "PLANNER_RESPONSE",
      },
      plannerResponse(6),
      plannerResponse(8, {
        cache_read_tokens: 1000,
        input_tokens: 500,
        model: "gemini-4-hydrogen-high",
        output_tokens: 200,
        thinking_tokens: 75,
      }),
    ]),
  );
  await writeTranscript(
    f.antigravityHome,
    "conv-empty-workspace",
    ndjson([
      plannerResponse(2, {
        cache_read_tokens: 0,
        input_tokens: 400,
        model: "gemini-4-carbon-medium",
        output_tokens: 100,
        thinking_tokens: 500,
      }),
    ]),
  );

  await f.prepare();
  const view = await f.report();

  expect(view.summary).toMatchObject({
    activeEntities: 2,
    money: {
      capturedCost: expect.closeTo(0.0433851, 12),
      pricedEntities: 2,
      pricedRecords: 3,
      reason: "ok",
      records: 3,
      state: "available",
    },
    totalTokens: 27_805,
  });
  const dec2 = requireFixtureValue(view.days.find((day) => day.date === "2026-12-02"));
  expect(dec2.classes).toEqual({
    cacheRead: 16_034,
    cacheWrite: 0,
    input: 11_180,
    output: 591,
    reasoning: 75,
    state: "available",
  });
  expect(dec2.models).toEqual({
    named: [
      { model: "gemini-4-neon-high", totalTokens: 25_605 },
      { model: "gemini-4-hydrogen-high", totalTokens: 1700 },
      { model: "gemini-4-carbon-medium", totalTokens: 500 },
    ],
    otherTokens: 0,
  });
  expect(dec2.modelCosts).toEqual({
    named: [
      {
        model: "gemini-4-neon-high",
        money: {
          capturedCost: expect.closeTo(0.0374601, 12),
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
      {
        model: "gemini-4-carbon-medium",
        money: {
          capturedCost: 0.0036,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
      {
        model: "gemini-4-hydrogen-high",
        money: {
          capturedCost: 0.002325,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
    ],
    other: {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices",
      records: 0,
      state: "unavailable",
    },
    unknown: {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices",
      records: 0,
      state: "unavailable",
    },
  });

  const scoped = await f.report({
    ...query,
    scope: { kind: "workspace", workspace: workspacePath },
  });
  expect(scoped.summary.totalTokens).toBe(27_305);

  const fallbackScoped = await f.report({
    ...query,
    scope: { kind: "workspace", workspace: "/antigravity" },
  });
  expect(fallbackScoped.summary.totalTokens).toBe(500);

  const db = requireFixtureValue(await openHistoryDatabase(f.dbPath, true));
  try {
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 });
    expect(db.prepare("SELECT DISTINCT source FROM usage_metadata ORDER BY source").all()).toEqual([
      { source: "antigravity-native" },
    ]);
    expect(db.prepare("SELECT name,incomplete FROM native_sources ORDER BY name").all()).toEqual([
      { incomplete: 0, name: "antigravity/conv-empty-workspace/transcript.jsonl" },
      { incomplete: 0, name: "antigravity/conv-with-workspace/transcript.jsonl" },
    ]);
    expect(db.prepare("SELECT * FROM native_discovery").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("falls back to /antigravity cleanly when conversation_summaries.db is missing or malformed", async () => {
  const f = await setup();
  await writeFile(join(f.antigravityHome, "conversation_summaries.db"), "not a sqlite file");
  await writeTranscript(
    f.antigravityHome,
    "conv-corrupt-summary",
    ndjson([plannerResponse(1, { cache_read_tokens: 100, input_tokens: 200, output_tokens: 50 })]),
  );

  await f.prepare();
  const report = await f.report({
    ...query,
    scope: { kind: "workspace", workspace: "/antigravity" },
  });
  expect(report.summary.totalTokens).toBe(350);
});

it("handles partial trailing lines, incremental appends after saved offset, and idempotent rescans", async () => {
  let reads = 0;
  const f = await setup({
    antigravityRead: () => {
      reads += 1;
    },
  });
  const step1 = JSON.stringify(
    plannerResponse(1, { cache_read_tokens: 100, input_tokens: 200, output_tokens: 50 }),
  );
  const step2 = JSON.stringify(
    plannerResponse(2, { cache_read_tokens: 300, input_tokens: 400, output_tokens: 100 }),
  );
  const split = Math.floor(step2.length / 2);
  const file = await writeTranscript(
    f.antigravityHome,
    "conv-incremental",
    `${step1}\n${step2.slice(0, split)}`,
  );

  await f.prepare();
  const initialReport = await f.report();
  expect(initialReport.summary.totalTokens).toBe(350);

  const readsAfterFirst = reads;
  await f.prepare();
  expect(reads).toBe(readsAfterFirst);

  await appendFile(file, `${step2.slice(split)}\n`);
  await f.prepare();
  const appendedReport = await f.report();
  expect(appendedReport.summary.totalTokens).toBe(1150);

  await f.prepare(f.make());
  const reopenedReport = await f.report();
  expect(reopenedReport.summary.totalTokens).toBe(1150);

  const db = requireFixtureValue(await openHistoryDatabase(f.dbPath));
  try {
    db.prepare(
      "UPDATE native_sources SET offset=0,identity='',context='{}' WHERE name='antigravity/conv-incremental/transcript.jsonl'",
    ).run();
  } finally {
    db.close();
  }
  await f.prepare(f.make());
  const replayedReport = await f.report();
  expect(replayedReport.summary.totalTokens).toBe(1150);
});

it("rejects symlinked brain root, symlinked conversation dirs, symlinked transcripts, and mid-read replacements", async () => {
  const f = await setup();
  const outside = join(f.root, "outside");
  await mkdir(join(outside, ".system_generated", "logs"), { recursive: true });
  const outsideFile = join(outside, ".system_generated", "logs", "transcript.jsonl");
  await writeFile(
    outsideFile,
    ndjson([plannerResponse(1, { cache_read_tokens: 0, input_tokens: 900, output_tokens: 100 })]),
  );

  await symlink(outside, join(f.antigravityHome, "brain", "conv-sym-dir"));
  const symFileLogs = join(
    f.antigravityHome,
    "brain",
    "conv-sym-file",
    ".system_generated",
    "logs",
  );
  await mkdir(symFileLogs, { recursive: true });
  await symlink(outsideFile, join(symFileLogs, "transcript.jsonl"));

  const validFile = await writeTranscript(
    f.antigravityHome,
    "conv-valid",
    ndjson([plannerResponse(1, { cache_read_tokens: 50, input_tokens: 100, output_tokens: 25 })]),
  );

  await f.prepare();
  const report = await f.report();
  expect(report.summary.totalTokens).toBe(175);
  const dec2 = requireFixtureValue(report.days.find((day) => day.date === "2026-12-02"));
  expect(dec2.coverage.state).toBe("incomplete");

  let replace = true;
  const replacing = f.make({
    antigravityRead: () => {
      if (!replace) {
        return;
      }
      replace = false;
      renameSync(validFile, join(f.root, "replaced-original.jsonl"));
      writeFileSync(
        validFile,
        ndjson([
          plannerResponse(1, { cache_read_tokens: 50, input_tokens: 100, output_tokens: 25 }),
          plannerResponse(2, { cache_read_tokens: 0, input_tokens: 500, output_tokens: 50 }),
        ]),
      );
    },
  });
  await appendFile(
    validFile,
    ndjson([plannerResponse(2, { cache_read_tokens: 0, input_tokens: 500, output_tokens: 50 })]),
  );
  expect(await requireFixtureValue(replacing.prepare)(f.context)).toEqual({
    reason: "storage-unavailable",
    state: "unavailable",
  });
  const beforeRetryReport = await f.report();
  expect(beforeRetryReport.summary.totalTokens).toBe(175);
  await f.prepare(replacing);
  const afterRetryReport = await f.report();
  expect(afterRetryReport.summary.totalTokens).toBe(725);

  const symBrainRoot = join(f.root, "sym-brain-home");
  await mkdir(symBrainRoot, { recursive: true });
  await symlink(join(f.antigravityHome, "brain"), join(symBrainRoot, "brain"));
  const symBrainData = join(f.root, "sym-brain-data");
  await mkdir(symBrainData, { recursive: true });
  const symBrainHistory = createHostHistory({
    antigravityHome: () => symBrainRoot,
    now: () => now,
  });
  histories.push(symBrainHistory);
  expect(
    await requireFixtureValue(symBrainHistory.prepare)({
      ...f.context,
      dataDir: symBrainData,
    }),
  ).toEqual({ reason: "not-configured", state: "unavailable" });
});

it("resumes bounded passes across multiple conversations until all lines are admitted", async () => {
  const f = await setup({ antigravityLines: 2 });
  await Promise.all(
    [0, 1, 2].map((conv) =>
      writeTranscript(
        f.antigravityHome,
        `conv-${conv}`,
        ndjson([
          plannerResponse(1, { cache_read_tokens: 0, input_tokens: 100, output_tokens: 20 }),
          plannerResponse(2, { cache_read_tokens: 0, input_tokens: 100, output_tokens: 20 }),
          plannerResponse(3, { cache_read_tokens: 0, input_tokens: 100, output_tokens: 20 }),
        ]),
      ),
    ),
  );

  const first = await requireFixtureValue(f.history.prepare)(f.context);
  expect(first).toMatchObject({ ingestionPending: true, state: "available" });
  const partialReport = await f.report();
  expect(partialReport.summary.totalTokens).toBe(240);

  await f.prepare();
  const finalReport = await f.report();
  expect(finalReport.summary.totalTokens).toBe(1080);
});

it("coexists with Codex native and Pi records in one schema-5 database and surfaces both models in reports", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "antigravity-coexist-")));
  roots.push(root);
  const codexHome = join(root, "codex");
  const antigravityHome = join(root, "antigravity");
  const dataDir = join(root, "data");
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  await mkdir(join(antigravityHome, "brain"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const codexFile = join(codexHome, "sessions", "rollout.jsonl");
  await writeFile(
    codexFile,
    ndjson([
      {
        payload: { cwd: "/shared-workspace", id: "codex-thread-1", session_id: "root-1" },
        type: "session_meta",
      },
      { payload: { model: "gpt-5.3-codex", turn_id: "t1" }, type: "turn_context" },
      {
        payload: {
          response_id: "resp_codex_1",
          session_id: "root-1",
          thread_id: "codex-thread-1",
          turn_id: "t1",
          usage: {
            cache_write_input_tokens: 0,
            cached_input_tokens: 100,
            input_tokens: 400,
            output_tokens: 50,
            reasoning_output_tokens: 10,
            total_tokens: 450,
          },
        },
        timestamp: "2026-12-02T08:00:00Z",
        type: "token_usage_record",
      },
    ]),
  );

  await writeSummaryDb(antigravityHome, [
    {
      conversationId: "ag-conv-1",
      workspaceUris: JSON.stringify([pathToFileURL("/shared-workspace").href]),
    },
  ]);
  await writeTranscript(
    antigravityHome,
    "ag-conv-1",
    ndjson([
      plannerResponse(4, {
        cache_read_tokens: 600,
        created_at: "2026-12-02T09:00:00Z",
        input_tokens: 300,
        model: "gemini-4-neon-high",
        output_tokens: 100,
      }),
    ]),
  );

  const history = createHostHistory({
    antigravityHome: () => antigravityHome,
    codexHome: () => codexHome,
    now: () => now,
  });
  histories.push(history);
  const context: HistoryReadContext & { identities: IdentityBatch } = {
    dataDir,
    identities: { generation: 1, hostId: "host_coexist", offset: 0, rows: [], total: 0 },
    signal: new AbortController().signal,
  };
  const prepareAll = async () => {
    let settled = false;
    let attempts = 0;
    await whileAsync(async () => {
      if (attempts >= 100) {
        return false;
      }
      attempts += 1;
      const res = await requireFixtureValue(history.prepare)(context);
      if (res.state !== "available") {
        throw new Error(res.reason);
      }
      if (!res.ingestionPending && !res.attribution.backlog) {
        settled = true;
        return false;
      }
      return true;
    });
    if (!settled) {
      throw new Error("Coexistence fixture did not settle");
    }
  };

  await prepareAll();

  const dbPath = join(dataDir, "history", "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(dbPath));
  try {
    db.transaction(() => {
      projectCompactRecord(
        db,
        requireFixtureValue(
          parseCompact(
            JSON.stringify({
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              capturedCost: 0.05,
              claimedThreadId: null,
              eventId: "00000000-0000-4000-8000-000000000001",
              inputTokens: 150,
              model: "gpt-5.4",
              occurredAt: "2026-12-02T10:00:00.000Z",
              outputTokens: 50,
              provenance: "observed",
              provider: "openai-codex",
              providerSessionKey: null,
              reasoningTokens: 0,
              sessionId: "pi-session-1",
              totalTokens: 200,
              version: 1,
              workspace: "/shared-workspace",
            }),
            false,
          ),
        ),
      );
    });
  } finally {
    db.close();
  }

  await prepareAll();
  const report = await history.report(query, context);
  expect(report.state).not.toBe("unavailable");
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }

  expect(report.summary).toMatchObject({
    activeEntities: 1,
    money: { capturedCost: 0.05249, pricedRecords: 2, records: 3, state: "partial" },
    totalTokens: 1650,
  });
  const dec2 = requireFixtureValue(report.days.find((day) => day.date === "2026-12-02"));
  expect(dec2.classes).toEqual({
    cacheRead: 700,
    cacheWrite: 0,
    input: 750,
    output: 200,
    reasoning: 10,
    state: "available",
  });
  expect(dec2.models).toEqual({
    named: [
      { model: "gemini-4-neon-high", totalTokens: 1000 },
      { model: "gpt-5.3-codex", totalTokens: 450 },
      { model: "gpt-5.4", totalTokens: 200 },
    ],
    otherTokens: 0,
  });

  const chart = projectTokenModels(report.days);
  const colors = chart.series.map((series) => series.color);
  expect(new Set(colors).size).toBe(3);

  const before = await readFile(dbPath);
  await history.report(query, context);
  expect(await readFile(dbPath)).toEqual(before);

  const checked = requireFixtureValue(await openHistoryDatabase(dbPath, true));
  try {
    expect(checked.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 });
    expect(
      checked
        .prepare("SELECT source,count(*) AS n FROM usage_metadata GROUP BY source ORDER BY source")
        .all(),
    ).toEqual([
      { n: 1, source: "antigravity-native" },
      { n: 1, source: "codex-native" },
      { n: 1, source: "pi" },
    ]);
    expect(
      checked.prepare("SELECT name,incomplete FROM native_sources ORDER BY name").all(),
    ).toEqual([
      { incomplete: 0, name: "antigravity/ag-conv-1/transcript.jsonl" },
      { incomplete: 0, name: "sessions/rollout.jsonl" },
    ]);
  } finally {
    checked.close();
  }
});

it("still ingests Antigravity transcripts when a Codex native source fails mid-read", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "antigravity-isolation-")));
  roots.push(root);
  const codexHome = join(root, "codex");
  const antigravityHome = join(root, "antigravity");
  const dataDir = join(root, "data");
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  await mkdir(join(antigravityHome, "brain"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const codexFile = join(codexHome, "sessions", "rollout.jsonl");
  await writeFile(
    codexFile,
    ndjson([
      { payload: { cwd: "/fixture", id: "codex-1", session_id: "r1" }, type: "session_meta" },
      { payload: { model: "gpt-5.3-codex", turn_id: "t1" }, type: "turn_context" },
      {
        payload: {
          response_id: "resp_fail",
          session_id: "r1",
          thread_id: "codex-1",
          turn_id: "t1",
          usage: {
            cache_write_input_tokens: 0,
            cached_input_tokens: 0,
            input_tokens: 100,
            output_tokens: 50,
            reasoning_output_tokens: 0,
            total_tokens: 150,
          },
        },
        timestamp: "2026-12-02T08:00:00Z",
        type: "token_usage_record",
      },
    ]),
  );
  await writeTranscript(
    antigravityHome,
    "ag-independent",
    ndjson([plannerResponse(1, { cache_read_tokens: 100, input_tokens: 200, output_tokens: 50 })]),
  );

  let failCodex = true;
  const history = createHostHistory({
    antigravityHome: () => antigravityHome,
    codexHome: () => codexHome,
    nativeRead: () => {
      if (!failCodex) {
        return;
      }
      failCodex = false;
      renameSync(codexFile, join(root, "codex-moved.jsonl"));
      writeFileSync(codexFile, ndjson([]));
    },
    now: () => now,
  });
  histories.push(history);
  const context: HistoryReadContext & { identities: IdentityBatch } = {
    dataDir,
    identities: { generation: 1, hostId: "host_iso", offset: 0, rows: [], total: 0 },
    signal: new AbortController().signal,
  };

  expect(await requireFixtureValue(history.prepare)(context)).toEqual({
    reason: "storage-unavailable",
    state: "unavailable",
  });
  const report = await history.report(query, context);
  expect(report.state).not.toBe("unavailable");
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }
  expect(report.summary.totalTokens).toBe(350);
});

it("reports backlog and incomplete coverage during multi-pass Antigravity ingest and clears once settled", async () => {
  const f = await setup({ antigravityLines: 1 });
  await writeTranscript(
    f.antigravityHome,
    "conv-backlog",
    ndjson([
      plannerResponse(1, {
        cache_read_tokens: 0,
        created_at: "2026-11-30T10:00:00Z",
        input_tokens: 100,
        output_tokens: 20,
      }),
      plannerResponse(2, {
        cache_read_tokens: 0,
        created_at: "2026-11-30T11:00:00Z",
        input_tokens: 200,
        output_tokens: 30,
      }),
    ]),
  );

  const first = await requireFixtureValue(f.history.prepare)(f.context);
  expect(first).toMatchObject({ ingestionPending: true, state: "available" });

  const db = requireFixtureValue(await openHistoryDatabase(f.dbPath));
  try {
    recordCoverage(db, {
      end: "2026-12-02T00:00:00.000Z",
      id: "obs_inactivity_dec1",
      kind: "observed-inactivity",
      start: "2026-12-01T00:00:00.000Z",
      threadId: null,
      workspace: null,
    });
  } finally {
    db.close();
  }

  const midReport = await f.report();
  const midNov30 = requireFixtureValue(midReport.days.find((day) => day.date === "2026-11-30"));
  const midDec1 = requireFixtureValue(midReport.days.find((day) => day.date === "2026-12-01"));
  expect(midNov30.coverage).toMatchObject({
    backlog: true,
    state: "incomplete",
    zero: false,
  });
  expect(midDec1.coverage).toMatchObject({
    backlog: true,
    state: "incomplete",
    zero: false,
  });

  await f.prepare();

  const settledReport = await f.report();
  expect(settledReport.summary.totalTokens).toBe(350);
  const settledNov30 = requireFixtureValue(
    settledReport.days.find((day) => day.date === "2026-11-30"),
  );
  const settledDec1 = requireFixtureValue(
    settledReport.days.find((day) => day.date === "2026-12-01"),
  );
  expect(settledNov30.coverage).toMatchObject({
    backlog: false,
    state: "imported",
    zero: false,
  });
  expect(settledDec1.coverage).toMatchObject({
    backlog: false,
    state: "observed-inactivity",
    zero: true,
  });
});

it("ingests PLANNER_RESPONSE events when cache_read_tokens or thinking_tokens is JSON null", async () => {
  const f = await setup();
  await writeTranscript(
    f.antigravityHome,
    "conv-null-optional-tokens",
    ndjson([
      plannerResponse(1, {
        cache_read_tokens: null,
        input_tokens: 300,
        model: "gemini-4-neon-high",
        output_tokens: 75,
        thinking_tokens: null,
      }),
    ]),
  );

  await f.prepare();
  const report = await f.report();
  expect(report.summary.totalTokens).toBe(375);
  const dec2 = requireFixtureValue(report.days.find((day) => day.date === "2026-12-02"));
  expect(dec2.classes).toEqual({
    cacheRead: 0,
    cacheWrite: 0,
    input: 300,
    output: 75,
    reasoning: 0,
    state: "available",
  });
});

it("leaves unknown and missing models unpriced and reports partial pricing alongside priced models", async () => {
  const f = await setup();
  await writeTranscript(
    f.antigravityHome,
    "conv-mixed-pricing",
    ndjson([
      plannerResponse(1, {
        cache_read_tokens: 0,
        input_tokens: 1000,
        model: "gemini-4-neon-high",
        output_tokens: 100,
      }),
      plannerResponse(2, {
        cache_read_tokens: 0,
        input_tokens: 1000,
        model: "gemini-future-unknown",
        output_tokens: 100,
      }),
      plannerResponse(3, {
        cache_read_tokens: 0,
        input_tokens: 500,
        model: undefined,
        output_tokens: 50,
      }),
      plannerResponse(4, {
        cache_read_tokens: 1000,
        input_tokens: 500,
        model: "claude-opus-5-5-medium",
        output_tokens: 100,
      }),
      plannerResponse(5, {
        cache_read_tokens: 1000,
        input_tokens: 500,
        model: "gemini-4-hydrogen-tiered-high",
        output_tokens: 200,
      }),
    ]),
  );

  await f.prepare();
  const report = await f.report();

  expect(report.summary.money).toEqual({
    capturedCost: expect.closeTo(0.011025, 12),
    pricedEntities: 1,
    pricedRecords: 3,
    reason: "missing-prices",
    records: 5,
    state: "partial",
  });
  const dec2 = requireFixtureValue(report.days.find((day) => day.date === "2026-12-02"));
  expect(dec2.modelCosts).toEqual({
    named: [
      {
        model: "gemini-4-neon-high",
        money: {
          capturedCost: 0.0045,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
      {
        model: "claude-opus-5-5-medium",
        money: {
          capturedCost: 0.0042,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
      {
        model: "gemini-4-hydrogen-tiered-high",
        money: {
          capturedCost: 0.002325,
          pricedRecords: 1,
          reason: "ok",
          records: 1,
          state: "available",
        },
      },
      {
        model: "gemini-future-unknown",
        money: {
          capturedCost: null,
          pricedRecords: 0,
          reason: "missing-prices",
          records: 1,
          state: "unavailable",
        },
      },
    ],
    other: {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices",
      records: 0,
      state: "unavailable",
    },
    unknown: {
      capturedCost: null,
      pricedRecords: 0,
      reason: "missing-prices",
      records: 1,
      state: "unavailable",
    },
  });
});

it("backfills legacy unpriced Antigravity rows without repricing existing costs, touching Codex rows, or quarantining re-read transcripts", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "antigravity-backfill-")));
  roots.push(root);
  const codexHome = join(root, "codex");
  const antigravityHome = join(root, "antigravity");
  const dataDir = join(root, "data");
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  await mkdir(join(antigravityHome, "brain"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(codexHome, "sessions", "rollout.jsonl"),
    ndjson([
      {
        payload: { cwd: "/shared-workspace", id: "codex-backfill-1", session_id: "root-bf" },
        type: "session_meta",
      },
      { payload: { model: "gpt-5.3-codex", turn_id: "t1" }, type: "turn_context" },
      {
        payload: {
          response_id: "resp_codex_bf",
          session_id: "root-bf",
          thread_id: "codex-backfill-1",
          turn_id: "t1",
          usage: {
            cache_write_input_tokens: 0,
            cached_input_tokens: 0,
            input_tokens: 400,
            output_tokens: 50,
            reasoning_output_tokens: 0,
            total_tokens: 450,
          },
        },
        timestamp: "2026-12-02T08:00:00Z",
        type: "token_usage_record",
      },
    ]),
  );

  await writeTranscript(
    antigravityHome,
    "conv-legacy",
    ndjson([
      plannerResponse(1, {
        cache_read_tokens: 2000,
        input_tokens: 1000,
        model: "gemini-4-neon-high",
        output_tokens: 100,
      }),
      plannerResponse(2, {
        cache_read_tokens: 0,
        input_tokens: 500,
        model: "gemini-unknown-legacy",
        output_tokens: 50,
      }),
      plannerResponse(3, {
        cache_read_tokens: 0,
        input_tokens: 400,
        model: "gemini-4-carbon-medium",
        output_tokens: 100,
      }),
      plannerResponse(4, {
        cache_read_tokens: 1000,
        input_tokens: 500,
        model: "claude-opus-5-5-medium",
        output_tokens: 100,
      }),
      plannerResponse(5, {
        cache_read_tokens: 1000,
        input_tokens: 500,
        model: "gemini-4-hydrogen-tiered-high",
        output_tokens: 200,
      }),
    ]),
  );

  const makeHistory = () => {
    const h = createHostHistory({
      antigravityHome: () => antigravityHome,
      codexHome: () => codexHome,
      now: () => now,
    });
    histories.push(h);
    return h;
  };
  const context: HistoryReadContext & { identities: IdentityBatch } = {
    dataDir,
    identities: { generation: 1, hostId: "host_backfill", offset: 0, rows: [], total: 0 },
    signal: new AbortController().signal,
  };
  const settle = async (h: HostHistory) => {
    let settled: Awaited<ReturnType<NonNullable<HostHistory["prepare"]>>> | undefined;
    let attempts = 0;
    await whileAsync(async () => {
      if (attempts >= 100) {
        return false;
      }
      attempts += 1;
      const res = await requireFixtureValue(h.prepare)(context);
      if (res.state !== "available") {
        throw new Error(res.reason);
      }
      if (!res.ingestionPending && !res.attribution.backlog) {
        settled = res;
        return false;
      }
      return true;
    });
    if (!settled) {
      throw new Error("Backfill fixture did not settle");
    }
    return settled;
  };

  await settle(makeHistory());

  const dbPath = join(dataDir, "history", "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(dbPath));
  try {
    const rows = db
      .prepare("SELECT event_id, payload FROM usage_events ORDER BY event_id")
      .all() as { event_id: string; payload: string }[];
    for (const row of rows) {
      const record = JSON.parse(row.payload) as Record<string, unknown>;
      if (
        record.model === "gemini-4-neon-high" ||
        record.model === "claude-opus-5-5-medium" ||
        record.model === "gemini-4-hydrogen-tiered-high"
      ) {
        const legacyPayload = JSON.stringify({ ...record, capturedCost: null });
        db.prepare("UPDATE usage_events SET payload=? WHERE event_id=?").run(
          legacyPayload,
          row.event_id,
        );
        db.prepare(
          "UPDATE usage_compact SET captured_cost=NULL, digest=?, evidence=? WHERE event_id=?",
        ).run(usageDigest(legacyPayload), usageEvidence(legacyPayload), row.event_id);
      }
      if (record.model === "gemini-4-carbon-medium") {
        const customPayload = JSON.stringify({ ...record, capturedCost: 0.123 });
        db.prepare("UPDATE usage_events SET payload=? WHERE event_id=?").run(
          customPayload,
          row.event_id,
        );
        db.prepare(
          "UPDATE usage_compact SET captured_cost=0.123, digest=?, evidence=? WHERE event_id=?",
        ).run(usageDigest(customPayload), usageEvidence(customPayload), row.event_id);
      }
    }
  } finally {
    db.close();
  }

  const backfilled = makeHistory();
  await settle(backfilled);

  const report = await backfilled.report(query, context);
  expect(report.state).not.toBe("unavailable");
  if (report.state === "unavailable") {
    throw new Error(report.reason);
  }
  expect(report.summary.money).toEqual({
    capturedCost: expect.closeTo(0.134325, 12),
    pricedEntities: 1,
    pricedRecords: 4,
    reason: "missing-prices",
    records: 6,
    state: "partial",
  });

  const inspected = requireFixtureValue(await openHistoryDatabase(dbPath));
  try {
    const byModel = inspected
      .prepare(
        `SELECT json_extract(e.payload,'$.model') AS model, m.source, c.captured_cost AS cost,
                json_extract(e.payload,'$.capturedCost') AS payloadCost, c.accepted
         FROM usage_compact c
         JOIN usage_events e ON e.event_id = c.event_id
         JOIN usage_metadata m ON m.event_id = c.event_id
         ORDER BY model`,
      )
      .all();
    expect(byModel).toEqual([
      {
        accepted: 1,
        cost: 0.0042,
        model: "claude-opus-5-5-medium",
        payloadCost: 0.0042,
        source: "antigravity-native",
      },
      {
        accepted: 1,
        cost: 0.123,
        model: "gemini-4-carbon-medium",
        payloadCost: 0.123,
        source: "antigravity-native",
      },
      {
        accepted: 1,
        cost: 0.002325,
        model: "gemini-4-hydrogen-tiered-high",
        payloadCost: 0.002325,
        source: "antigravity-native",
      },
      {
        accepted: 1,
        cost: 0.0048,
        model: "gemini-4-neon-high",
        payloadCost: 0.0048,
        source: "antigravity-native",
      },
      {
        accepted: 1,
        cost: null,
        model: "gemini-unknown-legacy",
        payloadCost: null,
        source: "antigravity-native",
      },
      {
        accepted: 1,
        cost: null,
        model: "gpt-5.3-codex",
        payloadCost: null,
        source: "codex-native",
      },
    ]);

    inspected
      .prepare(
        "UPDATE native_sources SET offset=0,identity='',context='{}' WHERE name='antigravity/conv-legacy/transcript.jsonl'",
      )
      .run();
  } finally {
    inspected.close();
  }

  const reread = makeHistory();
  await settle(reread);

  const afterReread = await reread.report(query, context);
  expect(afterReread.state).not.toBe("unavailable");
  if (afterReread.state === "unavailable") {
    throw new Error(afterReread.reason);
  }
  expect(afterReread.summary.money).toEqual({
    capturedCost: expect.closeTo(0.134325, 12),
    pricedEntities: 1,
    pricedRecords: 4,
    reason: "missing-prices",
    records: 6,
    state: "partial",
  });

  const verified = requireFixtureValue(await openHistoryDatabase(dbPath, true));
  try {
    expect(
      verified
        .prepare("SELECT count(*) AS n FROM usage_response_owners WHERE native_conflicted=1")
        .get(),
    ).toEqual({ n: 0 });
  } finally {
    verified.close();
  }
});
