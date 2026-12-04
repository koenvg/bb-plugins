import { mkdtemp, mkdir, rm, readFile, writeFile, symlink, lstat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../../plugin/host.js";
import { createHostHistory } from "../history-host.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "../storage/history-projection.js";
import { maintainHistory } from "../storage/history-retention.js";
import { usageRecordSchema } from "../collection/usage-record.js";
import { recordCoverage } from "../collection/history-coverage.js";
import { acceptIdentityBatch, reconcileIdentity } from "../identity/identity-storage.js";
import type { CalendarQuery } from "./calendar-contract.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import type { ImportCommand } from "../import/import-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
const now = Date.parse("2026-10-01T12:00:00Z");
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
const calendarFixture = async function calendarFixture(clock = now) {
  const root = await mkdtemp(join(tmpdir(), "bbp20-calendar-"));
  roots.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "history"), { recursive: true });
  const path = join(dataDir, "history/usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(clock).toISOString(), false);
  maintainHistory(db, clock);
  const history = createHostHistory({ agentDir: () => join(root, "agent"), now: () => clock });
  const harness = experimental_createHostEntryHarness(
    createQuotaHostEntry({
      auth: () => Promise.reject(new Error("no account")),
      history,
      read: () => Promise.reject(new Error("no account")),
    }),
    { experimental_paths: { dataDir, tempDir: join(root, "temp") } },
  );
  return {
    dataDir,
    db,
    harness,
    history,
    path,
    read: async (query?: CalendarQuery) => {
      const value = await harness.experimental_call(
        "calendarReport",
        query ?? {
          group: "workspace",
          scope: { kind: "host" },
          startDate: "2026-09-01",
          timezone: "UTC",
        },
      );
      if (value.state === "unavailable") {
        throw new Error(value.reason);
      }
      return value;
    },
    root,
  };
};
const put = function put(
  db: HistoryDatabase,
  n: number,
  at = "2026-09-15T12:00:00.000Z",
  workspace = "/original",
  total = 10,
  providerSessionKey: string | null = null,
  model = "synthetic",
) {
  const value = usageRecordSchema.parse({
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    capturedCost: null,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 4,
    model,
    occurredAt: at,
    outputTokens: 6,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey,
    reasoningTokens: 3,
    sessionId: "synthetic",
    totalTokens: total,
    version: 1,
    workspace,
  });
  projectCompactRecord(db, value);
};
it("aggregates every accepted record beyond the old event cap and fifty visible entities", async () => {
  const f = await calendarFixture();
  f.db.transaction(() => {
    for (let n = 1; n <= 12_060; n += 1) {
      put(f.db, n, undefined, `/workspace-${n % 60}`);
    }
  });
  f.db.close();
  const view = await f.read();
  expect(view.summary).toMatchObject({
    activeEntities: 60,
    excludedTokens: 0,
    totalTokens: 120_600,
  });
  expect(view.days.find((day) => day.date === "2026-09-15")).toMatchObject({
    activeEntities: 60,
    totalTokens: 120_600,
  });
  expect(view.ranking).toEqual([]);
  await f.harness.experimental_dispose();
}, 30_000);
it.each([
  [
    "2026-04-01T12:00:00Z",
    "2026-03-02",
    "America/New_York",
    [
      "2026-03-08T04:59:59.000Z",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T03:59:59.000Z",
      "2026-03-09T04:00:00.000Z",
    ],
    ["2026-03-07", "2026-03-08", "2026-03-08", "2026-03-09"],
  ],
  [
    "2026-11-30T12:00:00Z",
    "2026-10-31",
    "America/New_York",
    [
      "2026-11-01T03:59:59.000Z",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T04:59:59.000Z",
      "2026-11-02T05:00:00.000Z",
    ],
    ["2026-10-31", "2026-11-01", "2026-11-01", "2026-11-02"],
  ],
  [
    "2024-03-02T12:00:00Z",
    "2024-02-01",
    "Asia/Tokyo",
    [
      "2024-02-28T14:59:59.000Z",
      "2024-02-28T15:00:00.000Z",
      "2024-02-29T14:59:59.000Z",
      "2024-02-29T15:00:00.000Z",
    ],
    ["2024-02-28", "2024-02-29", "2024-02-29", "2024-03-01"],
  ],
  [
    "2027-01-15T12:00:00Z",
    "2026-12-16",
    "Europe/Brussels",
    ["2026-12-31T22:59:59.000Z", "2026-12-31T23:00:00.000Z"],
    ["2026-12-31", "2027-01-01"],
  ],
] as const)(
  "assigns original instants to real local dates at %s",
  async (clock, startDate, timezone, instants, dates) => {
    const f = await calendarFixture(Date.parse(clock));
    f.db.transaction(() => {
      for (const [n, at] of instants.entries()) {
        put(f.db, n + 1, at, `/workspace-${n}`, n + 1);
      }
    });
    f.db.close();
    const view = await f.read({ group: "workspace", scope: { kind: "host" }, startDate, timezone });
    const expected = dates.map((date, n) => ({ date, tokens: n + 1 }));
    for (const date of new Set(dates)) {
      expect(view.days.find((day) => day.date === date)?.totalTokens).toBe(
        expected.filter((row) => row.date === date).reduce((n, row) => n + row.tokens, 0),
      );
    }
    expect(view.days).toHaveLength(30);
    expect(view.summary.totalTokens).toBe(instants.length === 4 ? 10 : 3);
    await f.harness.experimental_dispose();
  },
);
it("keeps whole-range navigation within retained bounds through today", async () => {
  const f = await calendarFixture();
  put(f.db, 1, "2026-10-01T00:00:00.000Z");
  f.db.close();
  const latest = await f.read({
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-02",
    timezone: "UTC",
  });
  expect(latest.next).toBe(false);
  expect(latest.previous).toBe(true);
  expect(latest.days[0].date).toBe("2026-09-02");
  expect(latest.days.at(-1)?.date).toBe("2026-10-01");
  expect(latest.summary.totalTokens).toBe(10);
  const previous = await f.read({
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-08-03",
    timezone: "UTC",
  });
  expect(previous.next).toBe(true);
  expect(previous.previous).toBe(true);
  expect(previous.days.at(-1)?.date).toBe("2026-09-01");
  const oldest = await f.read({
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-07-04",
    timezone: "UTC",
  });
  expect(oldest.previous).toBe(false);
  const expectOutOfRange = async (startDate: string) => {
    expect(
      await f.harness.experimental_call("calendarReport", {
        group: "workspace",
        scope: { kind: "host" },
        startDate,
        timezone: "UTC",
      }),
    ).toEqual({ reason: "range-unavailable", state: "unavailable" });
  };
  await expectOutOfRange("2026-06-04");
  await expectOutOfRange("2026-09-03");
  await f.harness.experimental_dispose();
});
it("uses scoped evidence for reliable zero and keeps paused, recovery and uncovered days as gaps", async () => {
  const f = await calendarFixture();
  recordCoverage(f.db, {
    end: "2026-10-01T00:00:00Z",
    id: "inactive-original",
    kind: "observed-inactivity",
    start: "2026-09-01T00:00:00Z",
    threadId: null,
    workspace: "/original",
  });
  f.db
    .prepare("INSERT INTO collector_pauses(started,ended) VALUES (?,?)")
    .run("2026-09-10T12:00:00.000Z", "2026-09-10T13:00:00.000Z");
  f.db
    .prepare("INSERT INTO history_recovery VALUES (1,?,?)")
    .run("2026-09-11T00:00:00.000Z", "2026-09-12T00:00:00.000Z");
  f.db.close();
  const scoped = await f.read({
    group: "workspace",
    scope: { kind: "workspace", workspace: "/original" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  expect(scoped.days[0].coverage).toMatchObject({ state: "observed-inactivity", zero: true });
  expect(scoped.days[9].coverage).toMatchObject({ pauses: 1, state: "incomplete", zero: false });
  expect(scoped.days[10].coverage).toMatchObject({
    recoveryGap: true,
    state: "incomplete",
    zero: false,
  });
  const storedValue = await f.read();
  expect(storedValue.days[0].coverage).toMatchObject({ state: "uncovered", zero: false });
  const storedValue2 = await f.read({
    group: "workspace",
    scope: { kind: "workspace", workspace: "/other" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  expect(storedValue2.days[0].coverage.zero).toBe(false);
  await f.harness.experimental_dispose();
});
it("keeps expired classes unavailable and recorded tokens intact after reopen", async () => {
  const f = await calendarFixture();
  put(f.db, 1, "2026-08-05T12:00:00.000Z");
  maintainHistory(f.db, now);
  f.db.close();
  const view = await f.read({
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-08-02",
    timezone: "UTC",
  });
  expect(view.days.find((day) => day.date === "2026-08-05")).toMatchObject({
    classes: { state: "unavailable" },
    models: { named: [], otherTokens: 0 },
    totalTokens: 10,
  });
  expect(view.summary.totalTokens).toBe(10);
  await f.harness.experimental_dispose();
});
it("preserves deleted verified history and never allocates unknown workspace shares to threads", async () => {
  const f = await calendarFixture();
  f.db.transaction(() => {
    put(f.db, 1, undefined, "/shared", 10, "provider-a.jsonl");
    put(f.db, 2, undefined, "/shared", 20, null);
    put(f.db, 3, undefined, "/shared", 30, "provider-b.jsonl");
  });
  acceptIdentityBatch(f.db, {
    generation: 1,
    hostId: "host_a",
    offset: 0,
    rows: [
      { providerIdentity: "provider-a", state: "deleted", threadId: "thr_deleted", title: null },
      {
        providerIdentity: "provider-b",
        state: "available",
        threadId: "thr_ambiguous_a",
        title: "A",
      },
      {
        providerIdentity: "provider-b",
        state: "available",
        threadId: "thr_ambiguous_b",
        title: "B",
      },
    ],
    total: 3,
  });
  reconcileIdentity(f.db, new AbortController().signal);
  reconcileIdentity(f.db, new AbortController().signal);
  f.db.close();
  const workspaces = await f.read();
  expect(workspaces.summary).toMatchObject({ activeEntities: 1, totalTokens: 60 });
  const threads = await f.read({
    group: "thread",
    scope: { kind: "host" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  expect(threads.summary).toMatchObject({ activeEntities: 1, excludedTokens: 50, totalTokens: 10 });
  const storedValue = await f.read({
    group: "thread",
    scope: { kind: "thread", threadId: "thr_deleted" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  expect(storedValue.summary.totalTokens).toBe(10);
  await f.harness.experimental_dispose();
});
it("returns exact safe totals but refuses unsafe aggregate overflow", async () => {
  const f = await calendarFixture();
  put(f.db, 1, undefined, "/huge", Number.MAX_SAFE_INTEGER);
  f.db.close();
  const storedValue = await f.read();
  expect(storedValue.summary.totalTokens).toBe(Number.MAX_SAFE_INTEGER);
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  put(db, 2, undefined, "/another", 1);
  db.close();
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
  await f.harness.experimental_dispose();
});
it("uses durable unfinished and canceled import evidence to prevent a false scoped zero", async () => {
  const f = await calendarFixture();
  const source = join(f.root, "source");
  const workspace = join(f.root, "workspace");
  await mkdir(source);
  await mkdir(workspace);
  recordCoverage(f.db, {
    end: "2026-10-01T00:00:00Z",
    id: "host-inactive",
    kind: "observed-inactivity",
    start: "2026-09-01T00:00:00Z",
    threadId: null,
    workspace: null,
  });
  acceptIdentityBatch(f.db, {
    generation: 1,
    hostId: "host_a",
    offset: 0,
    rows: Array.from({ length: 50 }, (_, n) => ({
      providerIdentity: `missing-${n}`,
      state: "available" as const,
      threadId: `thr_missing_${n}`,
      title: null,
    })),
    total: 50,
  });
  reconcileIdentity(f.db, new AbortController().signal);
  f.db.close();
  const input = (command: ImportCommand) => ({
    command,
    hostId: "host_a",
    knownWorkspaces: [workspace],
  });
  expect(
    await f.harness.experimental_call(
      "historicalImport",
      input({
        action: "configure",
        configuration: { bbRoot: source, ordinaryRoots: [], workspaces: [workspace] },
      }),
    ),
  ).toMatchObject({ reason: "ok" });
  const job = await f.harness.experimental_call("historicalImport", input({ action: "start" }));
  expect(job.generation?.state).toBe("stopped");
  const pending = await f.read();
  expect(pending.days[0].coverage).toMatchObject({
    backlog: true,
    state: "incomplete",
    zero: false,
  });
  await f.harness.experimental_call("historicalImport", input({ action: "resume" }));
  await f.harness.experimental_call("historicalImport", input({ action: "cancel" }));
  const canceled = await f.read();
  expect(canceled.days[0].coverage).toMatchObject({
    state: "incomplete",
    uncertain: true,
    zero: false,
  });
  expect(canceled.days[0].coverage.omissions).toBeGreaterThan(0);
  await f.harness.experimental_dispose();
  const reopened = createHostHistory({ now: () => now });
  const snapshot = await reopened.report(
    {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    },
    { dataDir: f.dataDir, signal: new AbortController().signal },
  );
  expect(snapshot).toMatchObject({
    days: expect.arrayContaining([
      expect.objectContaining({
        coverage: expect.objectContaining({ uncertain: true, zero: false }),
      }),
    ]),
  });
});
it("keeps unsupported headers and WAL databases untouched and no-query readiness separate", async () => {
  const f = await calendarFixture();
  f.db.close();
  const { readFile: readSessionFile } = await import("node:fs/promises");
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.exec("PRAGMA user_version=99");
  db.close();
  const before = await readSessionFile(f.path);
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-incompatible", state: "unavailable" });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
  const repaired = requireFixtureValue(await openHistoryDatabase(f.path));
  repaired.exec("PRAGMA user_version=4; PRAGMA journal_mode=WAL");
  repaired.close();
  const walBefore = await readSessionFile(f.path);
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
  const contents2 = await readFile(f.path);
  expect(contents2.equals(walBefore)).toBe(true);
  await f.harness.experimental_dispose();
});
it("does not aggregate calendar data on a no-query readiness read", async () => {
  const f = await calendarFixture();
  put(f.db, 1, undefined, "/huge", Number.MAX_SAFE_INTEGER);
  put(f.db, 2, undefined, "/other", 1);
  f.db.close();
  expect(await f.harness.experimental_call("historyReadiness", null)).toMatchObject({
    state: "not-configured",
  });
  const storedValue = await f.history.read({
    dataDir: f.dataDir,
    signal: new AbortController().signal,
  });
  expect(storedValue.calendar).toBeUndefined();
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
  await f.harness.experimental_dispose();
});
it("refuses incomplete canonical ownership backfill without exposing partial totals", async () => {
  const f = await calendarFixture();
  f.db.prepare("UPDATE history_retention SET backfill_done=0 WHERE id=1").run();
  f.db.close();
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
  await f.harness.experimental_dispose();
});
it("reports retained import-only usage independently of collector assets without account or import work", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbp20-calendar-"));
  roots.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "history"), { recursive: true });
  const db = requireFixtureValue(
    await openHistoryDatabase(join(dataDir, "history/usage-v1.sqlite")),
  );
  initializeHistory(db, new Date(now).toISOString(), false);
  maintainHistory(db, now);
  db.transaction(() =>
    projectCompactRecord(
      db,
      usageRecordSchema.parse({
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        capturedCost: null,
        claimedThreadId: null,
        eventId: "00000000-0000-4000-8000-000000000001",
        inputTokens: 4,
        model: "synthetic",
        occurredAt: "2026-09-15T12:00:00.000Z",
        outputTokens: 6,
        provenance: "imported",
        provider: "openai-codex",
        providerSessionKey: null,
        reasoningTokens: 3,
        sessionId: "synthetic",
        totalTokens: 10,
        version: 1,
        workspace: "/original",
      }),
    ),
  );
  db.close();
  const history = createHostHistory({ agentDir: () => join(root, "agent"), now: () => now });
  const entry = createQuotaHostEntry({
    auth: () => Promise.reject(new Error("no auth")),
    history,
    read: () => Promise.reject(new Error("no account")),
  });
  const harness = experimental_createHostEntryHarness(entry, {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
  });
  const result = await harness.experimental_call("calendarReport", {
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  expect(result).toMatchObject({
    capture: "unconfirmed",
    days: expect.arrayContaining([
      {
        activeEntities: 1,
        classes: {
          cacheRead: 2,
          cacheWrite: 0,
          input: 4,
          output: 6,
          reasoning: 3,
          state: "available",
        },
        coverage: expect.objectContaining({ state: "imported" }),
        date: "2026-09-15",
        excludedTokens: 0,
        modelCosts: {
          named: [
            {
              model: "synthetic",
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
            records: 0,
            state: "unavailable",
          },
        },
        models: {
          named: [
            {
              model: "synthetic",
              totalTokens: 10,
            },
          ],
          otherTokens: 0,
        },
        money: expect.objectContaining({ capturedCost: null }),
        totalTokens: 10,
      },
    ]),
    state: "partial",
    summary: { activeEntities: 1, totalTokens: 10 },
  });
  if (result.state === "unavailable") {
    throw new Error(result.reason);
  }
  expect(result.days).toHaveLength(30);
  expect(result.summary.totalTokens).toBe(10);
  await harness.experimental_dispose();
});
it.each(["missing", "malformed", "symlink", "oversized"] as const)(
  "refuses %s established control without changing owned files",
  async (mode) => {
    const f = await calendarFixture();
    put(f.db, 1);
    f.db.close();
    expect(
      await f.harness.experimental_call("collectorControl", { action: "install" }),
    ).toMatchObject({ state: "available" });
    const storedValue = await f.read();
    expect(storedValue.summary.totalTokens).toBe(10);
    const controlPath = join(f.dataDir, "history/collector-control-v1.json");
    const control = await readFile(controlPath);
    const database = await readFile(f.path);
    const target = join(f.root, "owned-control-target");
    if (mode === "missing") {
      await rm(controlPath);
    } else if (mode === "malformed") {
      await writeFile(controlPath, "{");
    } else if (mode === "oversized") {
      await writeFile(controlPath, " ".repeat(1025));
    } else {
      await writeFile(target, control);
      await rm(controlPath);
      await symlink(target, controlPath);
    }
    const before = mode === "missing" ? null : await readFile(controlPath);
    expect(
      await f.harness.experimental_call("calendarReport", {
        group: "workspace",
        scope: { kind: "host" },
        startDate: "2026-09-01",
        timezone: "UTC",
      }),
    ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
    const contents = await readFile(f.path);
    expect(contents.equals(database)).toBe(true);
    if (mode === "missing") {
      await expect(lstat(controlPath)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await readFile(controlPath)).toEqual(before);
    }
    if (mode === "symlink") {
      const fileInfo = await lstat(controlPath);
      expect(fileInfo.isSymbolicLink()).toBe(true);
      expect(await readFile(target)).toEqual(control);
    }
    await f.harness.experimental_dispose();
  },
);
it("refuses malformed present control even with no established collector", async () => {
  const f = await calendarFixture();
  put(f.db, 1);
  f.db.close();
  const storedValue = await f.read();
  expect(storedValue.summary.totalTokens).toBe(10);
  const path = join(f.dataDir, "history/collector-control-v1.json");
  await writeFile(path, "{");
  expect(
    await f.harness.experimental_call("calendarReport", {
      group: "workspace",
      scope: { kind: "host" },
      startDate: "2026-09-01",
      timezone: "UTC",
    }),
  ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
  expect(await readFile(path, "utf-8")).toBe("{");
  await f.harness.experimental_dispose();
});
it("expires dormant detail and ranges by the read clock after persistent reopen, without maintenance", async () => {
  const f = await calendarFixture();
  put(f.db, 1);
  f.db.close();
  const storedValue = await f.read();
  expect(storedValue.days[14].classes.state).toBe("available");
  const before = await readFile(f.path);
  await f.harness.experimental_dispose();
  let clock = Date.parse("2026-11-15T12:00:00Z");
  const history = createHostHistory({ now: () => clock });
  const query = {
    group: "workspace" as const,
    scope: { kind: "host" as const },
    startDate: "2026-09-01",
    timezone: "UTC",
  };
  const context = { dataDir: f.dataDir, signal: new AbortController().signal };
  const detail = await history.report(query, context);
  expect(detail).toMatchObject({
    compactFrom: "2026-08-06T00:00:00.000Z",
    days: expect.arrayContaining([
      expect.objectContaining({
        classes: { state: "unavailable" },
        date: "2026-09-15",
        totalTokens: 10,
      }),
    ]),
    previous: false,
    state: "partial",
    summary: { totalTokens: 10 },
  });
  clock = Date.parse("2027-02-01T12:00:00Z");
  expect(await history.report(query, context)).toEqual({
    reason: "range-unavailable",
    state: "unavailable",
  });
  expect(await history.report({ ...query, startDate: "2026-11-01" }, context)).toMatchObject({
    compactFrom: "2026-10-23T00:00:00.000Z",
    previous: false,
  });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
  const db = requireFixtureValue(await openHistoryDatabase(f.path, true));
  expect(db.prepare("SELECT count(*) AS n FROM usage_events").get()).toEqual({ n: 1 });
  db.close();
});
it("does not restore logically expired detail after the clock rolls behind a saved cutoff", async () => {
  const f = await calendarFixture();
  put(f.db, 1, "2026-09-14T12:00:00.000Z");
  put(f.db, 2, undefined, undefined, 20);
  maintainHistory(f.db, Date.parse("2026-11-15T12:00:00Z"), 1);
  expect(f.db.prepare("SELECT count(*) AS n FROM usage_events").get()).toEqual({ n: 1 });
  f.db.close();
  const view = await f.read();
  expect(view.summary.totalTokens).toBe(30);
  expect(view.days[14]).toMatchObject({ classes: { state: "unavailable" }, totalTokens: 20 });
  expect(view.compactFrom).toBe("2026-08-06T00:00:00.000Z");
  expect(view.previous).toBe(false);
  await f.harness.experimental_dispose();
});
it("keeps comparison on the explicit read-only history report interface without readiness maintenance", async () => {
  const f = await calendarFixture();
  put(f.db, 1);
  f.db.close();
  const before = await readFile(f.path);
  const query = {
    comparison: true,
    group: "workspace" as const,
    scope: { kind: "host" as const },
    startDate: "2026-09-01",
    timezone: "UTC",
  };
  const snapshot = await f.history.report(query, {
    dataDir: f.dataDir,
    signal: new AbortController().signal,
  });
  expect(snapshot).toMatchObject({
    comparison: {
      percentage: null,
      prior: { state: "unknown", summary: { money: { capturedCost: null } } },
      query: { ...query, startDate: "2026-08-02" },
      reasons: { tokens: "collection-unproved" },
    },
    query,
    summary: { money: { capturedCost: null }, totalTokens: 10 },
  });
  const contents = await readFile(f.path);
  expect(contents.equals(before)).toBe(true);
  expect(
    await f.history.report(query, { dataDir: f.dataDir, signal: AbortSignal.abort() }),
  ).toEqual({ reason: "selection-changed", state: "unavailable" });
  await f.harness.experimental_dispose();
});
it("includes today's recorded values but excludes future instants and future ranges", async () => {
  const f = await calendarFixture();
  put(f.db, 1, "2026-09-30T12:00:00.000Z", "/original", 10);
  put(f.db, 2, "2026-10-01T10:00:00.000Z", "/original", 20);
  put(f.db, 3, "2026-10-01T13:00:00.000Z", "/future", 30);
  put(f.db, 4, "2026-10-01T12:00:00.000Z", "/at-observation", 40);
  put(f.db, 5, "2026-10-01T13:00:00.000Z", "/future-excluded", 50);
  put(f.db, 6, "2026-10-01T10:00:00.000Z", "/past-excluded", 7);
  f.db
    .prepare("UPDATE usage_compact SET accepted=0 WHERE workspace IN (?,?)")
    .run("/future-excluded", "/past-excluded");
  f.db.close();
  const query = {
    group: "workspace" as const,
    scope: { kind: "host" as const },
    startDate: "2026-09-02",
    timezone: "UTC",
  };
  const view = await f.read(query);
  expect(view.days).toHaveLength(30);
  expect(view.days.at(-1)).toMatchObject({
    coverage: { state: "incomplete", zero: false },
    date: "2026-10-01",
    totalTokens: 20,
  });
  expect(view.summary.totalTokens).toBe(30);
  expect(view.summary.excludedTokens).toBe(7);
  expect(view.days.at(-1)?.excludedTokens).toBe(7);
  expect(view.next).toBe(false);
  expect(
    await f.harness.experimental_call("calendarReport", { ...query, startDate: "2026-09-03" }),
  ).toEqual({ reason: "range-unavailable", state: "unavailable" });
  await f.harness.experimental_dispose();
});
it("does not certify today as a full-day zero even with inactivity evidence", async () => {
  const f = await calendarFixture();
  recordCoverage(f.db, {
    end: "2026-10-02T00:00:00Z",
    id: "inactive-through-today",
    kind: "observed-inactivity",
    start: "2026-09-02T00:00:00Z",
    threadId: null,
    workspace: "/original",
  });
  f.db.close();
  const view = await f.read({
    group: "workspace",
    scope: { kind: "workspace", workspace: "/original" },
    startDate: "2026-09-02",
    timezone: "UTC",
  });
  expect(view.state).toBe("unknown");
  expect(view.days.at(-1)?.coverage).toMatchObject({ state: "incomplete", zero: false });
  expect(view.days.slice(0, -1).every((day) => day.coverage.zero)).toBe(true);
  await f.harness.experimental_dispose();
});
it("bounds model attribution without losing unknown totals or including excluded scopes", async () => {
  const f = await calendarFixture();
  for (let n = 1; n <= 10; n += 1) {
    put(f.db, n, undefined, "/original", 10, null, `model-${String(n).padStart(2, "0")}`);
  }
  put(f.db, 11, undefined, "/original", 5, null, "expired");
  f.db.prepare("UPDATE usage_compact SET detail_available=0 WHERE total=5").run();
  put(f.db, 12, undefined, "/excluded", 7, null, "excluded");
  f.db.prepare("UPDATE usage_compact SET accepted=0 WHERE total=7").run();
  put(f.db, 13, undefined, "/different", 20, null, "different");
  f.db.close();
  const view = await f.read({
    group: "workspace",
    scope: { kind: "workspace", workspace: "/original" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  const { 14: day } = view.days;
  expect(day.totalTokens).toBe(105);
  expect(day.models).toEqual({
    named: Array.from({ length: 8 }, (_, n) => ({
      model: `model-${String(n + 1).padStart(2, "0")}`,
      totalTokens: 10,
    })),
    otherTokens: 20,
  });
  expect(day.classes.state).toBe("unavailable");
  expect(view.summary.totalTokens).toBe(105);
  await f.harness.experimental_dispose();
});
it("invalidates cached completed days on same-size in-place updates even when mtime is unchanged", async () => {
  const f = await calendarFixture();
  put(f.db, 1, "2026-09-15T12:00:00.000Z", "/original", 10);
  f.db.close();
  const pinned = new Date(Date.UTC(2026, 8, 20, 0, 0, 0));
  await utimes(f.path, pinned, pinned);
  const query = {
    group: "workspace" as const,
    scope: { kind: "host" as const },
    startDate: "2026-09-02",
    timezone: "UTC",
  };
  const first = await f.read(query);
  expect(first.summary.totalTokens).toBe(10);
  const second = await f.read(query);
  expect(second.summary.totalTokens).toBe(10);
  const beforeStat = await lstat(f.path);
  const reopened = requireFixtureValue(await openHistoryDatabase(f.path));
  reopened.prepare("UPDATE usage_compact SET total=25 WHERE total=10").run();
  reopened.close();
  await utimes(f.path, pinned, pinned);
  const afterStat = await lstat(f.path);
  expect(afterStat.size).toBe(beforeStat.size);
  expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  const updated = await f.read(query);
  expect(updated.summary.totalTokens).toBe(25);
  expect(updated.days[13].totalTokens).toBe(25);
  await f.harness.experimental_dispose();
});
