import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "../storage/history-projection.js";
import { maintainHistory } from "../storage/history-retention.js";
import { acceptIdentityBatch } from "../identity/identity-storage.js";
import { createImportOperation } from "./import-host.js";
import { readHostCalendar } from "../calendar/calendar-host.js";
import { calendarQuerySchema, calendarReportSchema } from "../calendar/calendar-contract.js";
import { importCommandSchema } from "./import-contract.js";
import type { ImportCommand } from "./import-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { force: true, recursive: true })));
});
const now = Date.parse("2026-10-03T12:00:00Z");
const at = "2026-10-01T12:00:00.000Z";
const query = {
  group: "workspace" as const,
  scope: { kind: "host" as const },
  startDate: "2026-09-03",
  timezone: "UTC",
};
const message = (id = "entry-a", tokens = 5, time = at) => ({
  id,
  message: {
    content: [{ text: "PRIVATE_BODY_MUST_NOT_BE_STORED", type: "text" }],
    model: "synthetic",
    provider: "openai-codex",
    role: "assistant",
    timestamp: Date.parse(time),
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { total: 0.02 },
      input: tokens - 1,
      output: 1,
      totalTokens: tokens,
    },
  },
  parentId: null,
  type: "message",
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codex-uncertain-"));
  roots.push(root);
  const dataDir = join(root, "data");
  const sources = join(root, "sources");
  const workspace = join(root, "workspace");
  const other = join(root, "outside-bb");
  await [join(dataDir, "history"), sources, workspace, other].reduce(async (previous, dir) => {
    await previous;
    await mkdir(dir, { recursive: true });
  }, Promise.resolve());
  const path = join(dataDir, "history/usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, at, false);
  maintainHistory(db, now);
  acceptIdentityBatch(db, {
    generation: 1,
    hostId: "host-a",
    offset: 0,
    rows: ["a", "b", "c"].map((id) => ({
      providerIdentity: `provider-${id}`,
      state: "available" as const,
      threadId: `thr_${id}`,
      title: null,
    })),
    total: 3,
  });
  let reads = 0;
  const run = createImportOperation({ bodyRead: () => (reads += 1) - 1, now: () => now, rows: 2 });
  const context = {
    dataDir,
    hostId: "host-a",
    knownWorkspaces: [workspace],
    signal: new AbortController().signal,
  };
  const call = (command: ImportCommand) => run(command, context);
  const write = async (
    provider: string,
    session: string,
    cwd: string,
    entries = [message()],
    parentSession?: string,
  ) => {
    await writeFile(
      join(sources, `provider-${provider}.jsonl`),
      `${[
        {
          cwd,
          id: session,
          type: "session",
          version: 3,
          ...(parentSession ? { parentSession } : {}),
        },
        ...entries,
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
  };
  await call({
    action: "configure",
    configuration: { bbRoot: sources, ordinaryRoots: [], workspaces: [workspace] },
  });
  const complete = async (includeUncertain = false) => {
    let view = await call({
      action: "start",
      ...(includeUncertain ? { includeUncertain: true } : {}),
    });
    const resumeImport = async function resumeImport(remaining: number): Promise<void> {
      if (remaining === 0 || view.generation?.state !== "stopped") {
        return;
      }
      view = await call({ action: "resume" });
      await resumeImport(remaining - 1);
    };
    await resumeImport(50);
    expect(view.reason).toBe("ok");
    expect(view.generation?.state).toBe("completed");
    return view;
  };
  const report = async (includeUncertain = false) => {
    const view = await readHostCalendar(
      {
        calendar: { ...query, ...(includeUncertain ? { includeUncertain: true } : {}) },
        dataDir,
        signal: context.signal,
      },
      { now: () => now },
    );
    expect(view.state).not.toBe("unavailable");
    if (view.state === "unavailable") {
      throw new Error(view.reason);
    }
    return view;
  };
  return { call, complete, db, other, reads: () => reads, report, root, sources, workspace, write };
};

it("keeps uncertain import and stats opt-in, with recorded tokens and prices unchanged", async () => {
  const f = await fixture();
  try {
    await f.write("a", "pi-a", f.workspace);
    await f.write("b", "pi-b", f.other, [message("entry-b", 20)]);
    await f.complete();
    const result = await f.report(true);
    expect(result.summary.uncertain).toEqual({ records: 0, totalTokens: 0 });
    const baseline = await f.report();
    const imported = await f.complete(true);
    expect(imported.generation?.includeUncertain).toBe(true);
    expect(imported.generation?.uncertainRecords).toBe(1);
    const normal = await f.report();
    const estimated = await f.report(true);
    expect(normal.summary).toEqual(baseline.summary);
    expect(normal.summary.uncertain).toBeUndefined();
    expect(estimated.summary.totalTokens).toBe(5);
    expect(estimated.summary.money).toEqual(normal.summary.money);
    expect(estimated.summary.uncertain).toEqual({ records: 1, totalTokens: 20 });
    expect(estimated.days.find((d) => d.date === "2026-10-01")?.uncertain?.totalTokens).toBe(20);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM usage_uncertain").all())).not.toContain(
      "PRIVATE_BODY",
    );
    expect(f.db.prepare("SELECT count(*) AS n FROM usage_entry_owners").get()).toEqual({ n: 1 });
  } finally {
    f.db.close();
  }
});

it("uses best-effort shared-entry deduplication across forks and repeat imports, and reads only the index", async () => {
  const f = await fixture();
  try {
    await f.write("a", "pi-a", f.other);
    await f.write("b", "pi-b", f.other, [message()], "/untrusted/parent.jsonl");
    await f.complete(true);
    await f.complete(true);
    const reads = f.reads();
    await rm(f.sources, { recursive: true });
    const view = await f.report(true);
    expect(view.summary.uncertain).toEqual({ records: 1, totalTokens: 5 });
    expect(view.summary.totalTokens).toBe(0);
    expect(view.state).toBe("partial");
    expect(f.reads()).toBe(reads);
    expect(f.db.prepare("SELECT count(*) AS n FROM usage_uncertain").get()).toEqual({ n: 2 });
  } finally {
    f.db.close();
  }
});

it("suppresses plausible live duplicates but retains additional uncertain usage without promoting it", async () => {
  const f = await fixture();
  try {
    projectCompactRecord(f.db, {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      capturedCost: 0.02,
      claimedThreadId: null,
      eventId: "00000000-0000-4000-8000-000000000001",
      inputTokens: 4,
      model: "synthetic",
      occurredAt: at,
      outputTokens: 1,
      provenance: "observed",
      provider: "openai-codex",
      providerSessionKey: "provider-a.jsonl",
      reasoningTokens: 0,
      sessionId: "pi-a",
      totalTokens: 5,
      version: 1,
      workspace: f.workspace,
    });
    await f.write("a", "pi-a", f.workspace, [
      message(),
      message("entry-extra", 10, "2026-10-01T13:00:00.000Z"),
    ]);
    await f.complete(true);
    const view = await f.report(true);
    expect(view.summary.totalTokens).toBe(5);
    expect(view.summary.uncertain).toEqual({ records: 1, totalTokens: 10 });
    expect(f.db.prepare("SELECT count(*) AS n FROM usage_entry_owners").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

it("retains readable unresolved ancestry as uncertain, never follows the parent claim", async () => {
  const f = await fixture();
  try {
    await f.write("a", "pi-a", f.workspace, [message()], "/outside/parent.jsonl");
    await f.complete(true);
    const result = await f.report(true);
    expect(result.summary.uncertain).toEqual({ records: 1, totalTokens: 5 });
    const result2 = await f.report();
    expect(result2.summary.totalTokens).toBe(0);
    expect(f.db.prepare("SELECT count(*) AS n FROM identity_imports").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

it("expires uncertain scalar records within the existing retention budget", async () => {
  const f = await fixture();
  try {
    await f.write("a", "pi-a", f.other);
    await f.complete(true);
    maintainHistory(f.db, Date.parse("2027-03-01T00:00:00Z"), 1);
    expect(f.db.prepare("SELECT count(*) AS n FROM usage_uncertain").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

it("accepts older indexes without creating tables on report reads, and rejects unsafe totals or modes", async () => {
  const f = await fixture();
  try {
    f.db.exec("DROP TABLE usage_uncertain; DROP TABLE import_uncertain_candidates;");
    const result = await f.report(true);
    expect(result.summary.uncertain).toEqual({ records: 0, totalTokens: 0 });
    expect(
      f.db.prepare("SELECT name FROM sqlite_master WHERE name='usage_uncertain'").get(),
    ).toBeUndefined();
    expect(
      calendarQuerySchema.safeParse({ ...query, group: "thread", includeUncertain: true }).success,
    ).toBe(false);
    expect(
      calendarQuerySchema.safeParse({ ...query, comparison: true, includeUncertain: true }).success,
    ).toBe(false);
    expect(
      importCommandSchema.safeParse({ action: "resume", includeUncertain: true }).success,
    ).toBe(false);
    const view = await f.report();
    view.summary.uncertain = { records: 1, totalTokens: 1 };
    expect(calendarReportSchema.safeParse(view).success).toBe(false);
  } finally {
    f.db.close();
  }
});
