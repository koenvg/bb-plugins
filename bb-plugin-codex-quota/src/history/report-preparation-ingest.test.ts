import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";
import plugin from "../plugin/server.js";
import { createHostHistory } from "./history-host.js";
import { openHistoryDatabase } from "./storage/history-storage.js";
import {
  initializeHistory,
  projectCompactRecord,
  recordPause,
} from "./storage/history-projection.js";
import { maintainHistory } from "./storage/history-retention.js";
import { usageRecordSchema } from "./collection/usage-record.js";
import type { CalendarQuery } from "./calendar/calendar-contract.js";
import type { IdentityBatch } from "./identity/identity-contract.js";
import type { Preparation } from "./report-preparation-contract.js";
import type * as FileSystemPromises from "node:fs/promises";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const heldRead = vi.hoisted(() => ({
  gate: null as null | { entered: () => void; wait: Promise<void>; name?: string },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FileSystemPromises>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const gate = heldRead.gate;
      if (gate && String(args[0]).endsWith(gate.name ?? "events-v1-2026-10-01.jsonl")) {
        heldRead.gate = null;
        const read = file.read.bind(file);
        vi.spyOn(file, "read").mockImplementationOnce(async (...input) => {
          gate.entered();
          await gate.wait;
          return read(...input);
        });
      }
      return file;
    },
  };
});

const roots: string[] = [];
const now = Date.parse("2026-10-01T12:00:00Z");
const query: CalendarQuery = {
  startDate: "2026-09-02",
  timezone: "UTC",
  group: "workspace",
  scope: { kind: "host" },
};
const identities = { hostId: "host_a", generation: 1, offset: 0, total: 0, rows: [] };
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});
const record = function record(n: number, capturedCost: number | null = 0.125) {
  return usageRecordSchema.parse({
    version: 1,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    provenance: "observed",
    occurredAt: "2026-10-01T10:00:00.000Z",
    sessionId: "synthetic",
    workspace: "/original",
    providerSessionKey: null,
    claimedThreadId: null,
    provider: "openai-codex",
    model: "synthetic",
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 3,
    capturedCost,
  });
};
const fixture = async function fixture(collector = true, ingestRows?: number) {
  const dataDir = await mkdtemp(join(tmpdir(), "graph-ingest-"));
  roots.push(dataDir);
  const directory = join(dataDir, "history");
  await mkdir(directory);
  const path = join(directory, "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(now).toISOString(), collector);
  maintainHistory(db, now);
  db.close();
  const controlPath = join(directory, "collector-control-v1.json");
  if (collector) {
    await writeFile(
      controlPath,
      JSON.stringify({
        protocol: 2,
        enabled: false,
        revision: "00000000-0000-4000-8000-000000000000",
      }),
    );
  }
  const bodyRead = vi.fn();
  const forbidden = vi.fn(async () => {
    throw new Error("No management, collector assets, or account requests allowed");
  });
  const history = createHostHistory({ now: () => now, ingestRows, bodyRead, collector: forbidden });
  const harness = experimental_createHostEntryHarness(
    createQuotaHostEntry({ history, auth: forbidden, read: forbidden }),
    { experimental_paths: { dataDir, tempDir: join(dataDir, "temp") } },
  );
  return {
    directory,
    path,
    controlPath,
    bodyRead,
    forbidden,
    history,
    harness,
    async read() {
      const value = await harness.experimental_call("calendarReport", query);
      if (value.state === "unavailable") {
        throw new Error(value.reason);
      }
      return value;
    },
    prepare: () => harness.experimental_call("reportPreparation", { identities }),
    async append(
      n: number,
      cost: number | null = 0.125,
      identity?: { claimedThreadId: string; providerSessionKey: string },
    ) {
      const usage = usageRecordSchema.parse({ ...record(n, cost), ...identity });
      await appendFile(join(directory, "events-v1-2026-10-01.jsonl"), JSON.stringify(usage) + "\n");
      await appendFile(
        join(directory, "confirmations-v1-2026-10-01.jsonl"),
        JSON.stringify({
          version: 1,
          eventId: usage.eventId,
          sessionId: usage.sessionId,
          entryId: `entry-${n}`,
        }) + "\n",
      );
    },
  };
};

it("rejects a legacy identity layout before accepting metadata or ingesting recorded events", async () => {
  const f = await fixture();
  await f.append(1);
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.exec("DROP TABLE identity_uncertain");
  db.close();
  const before = await readFile(f.path);
  expect(await f.prepare()).toEqual({ state: "unavailable", reason: "storage-incompatible" });
  expect(await readFile(f.path)).toEqual(before);
  expect(f.bodyRead).not.toHaveBeenCalled();
  expect(f.forbidden).not.toHaveBeenCalled();
  f.history.dispose();
});

it("walks an old owned-log gap through bounded public preparation without pruning", async () => {
  const f = await fixture();
  try {
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    db.prepare("UPDATE collector_meta SET first_observed=? WHERE id=1").run(
      "2026-06-01T00:00:00.000Z",
    );
    // A pruning receipt must not hide undiscovered source ranges.
    db.prepare("INSERT INTO collector_log_retention VALUES (1,?)").run("2026-08-01");
    const retention = db.prepare("SELECT * FROM history_retention").get();
    db.close();
    const control = await readFile(f.controlPath);
    const logs = new Map<string, string>();
    for (let n = 0; n < 48; n += 1) {
      const date = new Date(Date.parse("2026-06-30T00:00:00Z") + n * 86400000)
        .toISOString()
        .slice(0, 10);
      const usage = { ...record(n + 1), occurredAt: `${date}T10:00:00.000Z` };
      logs.set(`events-v1-${date}.jsonl`, JSON.stringify(usage) + "\n");
      logs.set(
        `confirmations-v1-${date}.jsonl`,
        JSON.stringify({
          version: 1,
          eventId: usage.eventId,
          sessionId: usage.sessionId,
          entryId: `entry-${n + 1}`,
        }) + "\n",
      );
    }
    for (const [name, body] of logs) {
      await writeFile(join(f.directory, name), body);
    }
    await f.append(100);
    const progress = new Set<string>();
    let settled = false;
    for (let round = 0; round < 8; round += 1) {
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      progress.add(result.progress);
      if (round === 0) {
        // No old sources in this slice does not mean the omitted range was scanned.
        expect(result.ingestionPending).toBe(true);
        expect((await f.read()).summary.totalTokens).toBe(3);
      }
      if (!result.ingestionPending && !result.attribution.backlog) {
        expect(round).toBe(5);
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
    expect(progress.size).toBe(6);
    for (const startDate of ["2026-07-01", "2026-08-01"]) {
      const view = await f.harness.experimental_call("calendarReport", { ...query, startDate });
      if (view.state === "unavailable") {
        throw new Error(view.reason);
      }
      expect(view.summary.totalTokens).toBe(startDate === "2026-07-01" ? 90 : 48);
    }
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(
      after.prepare("SELECT count(*) AS n FROM usage_compact WHERE confirmed=1").get(),
    ).toEqual({ n: 49 });
    expect(after.prepare("SELECT * FROM collector_log_retention").get()).toEqual({
      id: 1,
      date: "2026-08-01",
    });
    expect(after.prepare("SELECT * FROM history_retention").get()).toEqual(retention);
    after.close();
    const reads = f.bodyRead.mock.calls.length;
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    for (const [name, body] of logs) {
      expect(await readFile(join(f.directory, name), "utf8")).toBe(body);
    }
    expect(await readFile(f.controlPath)).toEqual(control);
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it("keeps a partly loaded old slice until its confirmations are drained", async () => {
  const f = await fixture(true, 2);
  try {
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    db.prepare("UPDATE collector_meta SET first_observed=? WHERE id=1").run(
      "2026-07-01T00:00:00.000Z",
    );
    db.close();
    for (const [date, ids] of [
      ["2026-07-01", [1, 2, 3]],
      ["2026-07-16", [4]],
    ] as const) {
      await writeFile(
        join(f.directory, `events-v1-${date}.jsonl`),
        ids
          .map(
            (n) =>
              JSON.stringify({
                ...record(n),
                occurredAt: `${date}T10:00:00.000Z`,
              }) + "\n",
          )
          .join(""),
      );
      await writeFile(
        join(f.directory, `confirmations-v1-${date}.jsonl`),
        ids
          .map(
            (n) =>
              JSON.stringify({
                version: 1,
                eventId: record(n).eventId,
                sessionId: record(n).sessionId,
                entryId: `entry-${n}`,
              }) + "\n",
          )
          .join(""),
      );
    }
    const progress = new Set<string>();
    for (let n = 0; n < 3; n += 1) {
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      expect(result.ingestionPending).toBe(true);
      progress.add(result.progress);
    }
    expect(progress.size).toBe(3);
    const partial = await f.harness.experimental_call("calendarReport", {
      ...query,
      startDate: "2026-07-01",
    });
    if (partial.state === "unavailable") {
      throw new Error(partial.reason);
    }
    expect(partial.summary.totalTokens).toBe(9);
    for (let n = 0; n < 3; n += 1) {
      await f.prepare();
    }
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    const final = await f.harness.experimental_call("calendarReport", {
      ...query,
      startDate: "2026-07-01",
    });
    if (final.state === "unavailable") {
      throw new Error(final.reason);
    }
    expect(final.summary.totalTokens).toBe(12);
    const reads = f.bodyRead.mock.calls.length;
    await f.prepare();
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(after.prepare("SELECT * FROM collector_log_retention").get()).toBeUndefined();
    after.close();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it("does not advance old discovery past a canceled source read", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    db.prepare("UPDATE collector_meta SET first_observed=? WHERE id=1").run(
      "2026-07-01T00:00:00.000Z",
    );
    db.close();
    const name = "events-v1-2026-07-01.jsonl";
    await writeFile(
      join(f.directory, name),
      JSON.stringify({ ...record(1), occurredAt: "2026-07-01T10:00:00.000Z" }) + "\n",
    );
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    heldRead.gate = { entered, wait, name };
    const controller = new AbortController();
    const preparing = requireFixtureValue(f.history.prepare)({
      dataDir: join(f.directory, ".."),
      signal: controller.signal,
      identities,
    });
    await started;
    controller.abort();
    expect(await preparing).toEqual({ state: "unavailable", reason: "selection-changed" });
    release();
    // This read waits for actual cancellation completion and storage close.
    await f.read();
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(after.prepare("SELECT * FROM collector_sources").all()).toEqual([]);
    expect(after.prepare("SELECT * FROM collector_log_retention").get()).toBeUndefined();
    after.close();
    const first = await f.prepare();
    expect(first).toMatchObject({ state: "available", ingestionPending: true });
    for (let n = 0; n < 4; n += 1) {
      await f.prepare();
    }
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    const view = await f.harness.experimental_call("calendarReport", {
      ...query,
      startDate: "2026-07-01",
    });
    if (view.state === "unavailable") {
      throw new Error(view.reason);
    }
    expect(view.summary.totalTokens).toBe(3);
  } finally {
    release?.();
    heldRead.gate = null;
    await f.harness.experimental_dispose();
  }
});

it("resumes report preparation after an archived thread disappears without losing retained usage or attribution", async () => {
  const f = await fixture();
  const discovery = requireFixtureValue(await openHistoryDatabase(":memory:"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const archived = (id: string) =>
    makeThreadResponse({ id, environmentId: "env_a", providerId: "pi", archivedAt: now });
  let threads = [archived("thr_gone")];
  const notFound = Object.assign(new Error("Thread not found"), {
    status: 404,
    code: "thread_not_found",
  });
  let failure: Error | null = null;
  const { bb, harness } = createFakePluginHost({
    pluginId: "codex-quota",
    sdk: {
      hosts: { get: async () => makeHostResponse({ id: "host_a" }) },
      environments: { list: async () => [{ id: "env_a", hostId: "host_a" }] },
      threads: {
        list: async ({ archived: isArchived }: { archived?: boolean } = {}) =>
          isArchived ? threads : [],
        events: {
          list: async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_new") {
              throw notFound;
            }
            if (threadId === "thr_gone" && failure) {
              throw failure;
            }
            return [
              {
                seq: 1,
                threadId,
                type: "thread/identity",
                data: { providerThreadId: `provider-${threadId}` },
              },
            ];
          },
        },
      },
    },
    experimental_callHostRpc: async ({ method, input }) => {
      expect(method).toBe("reportPreparation");
      return f.harness.experimental_call(
        "reportPreparation",
        input as { identities: IdentityBatch },
      );
    },
  });
  try {
    plugin({
      ...bb,
      storage: {
        ...bb.storage,
        database: () =>
          ({
            exec: discovery.exec,
            prepare: discovery.prepare,
            transaction: (work: () => unknown) => () => discovery.transaction(work),
          }) as ReturnType<typeof bb.storage.database>,
      },
    });
    const { generation } = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const prepare = async function prepare(refresh = false) {
      for (let batch = 0; batch < 16; batch += 1) {
        const result = (await harness.behavior.callRpc("reportPreparation", {
          hostId: "host_a",
          generation,
          refresh: refresh && batch === 0,
        })) as Preparation;
        if (result.state !== "pending") {
          return result;
        }
      }
      throw new Error("Report preparation did not finish");
    };
    const append = (n: number, claimedThreadId: string) =>
      f.append(n, 0.125, {
        claimedThreadId,
        providerSessionKey: `provider-${claimedThreadId}.jsonl`,
      });
    const readByThread = (threadId: string) =>
      f.harness.experimental_call("calendarReport", {
        ...query,
        group: "thread",
        scope: { kind: "thread", threadId },
      });

    await append(1, "thr_gone");
    expect(await prepare()).toMatchObject({ state: "settled" });
    expect(await readByThread("thr_gone")).toMatchObject({ summary: { totalTokens: 3 } });

    clock.mockReturnValue(now + 60_001);
    threads = [...threads, archived("thr_new"), archived("thr_visible")];
    for (const [status, code] of [
      [503, "thread_not_found"],
      [404, "route_not_found"],
    ] as const) {
      failure = Object.assign(new Error("Events lookup failed"), { status, code });
      expect(await prepare(true)).toMatchObject({
        state: "unavailable",
        reason: "discovery-unavailable",
      });
    }

    await append(2, "thr_new");
    await append(2, "thr_new");
    await append(3, "thr_visible");
    const rawPaths = ["events", "confirmations"].map((kind) =>
      join(f.directory, `${kind}-v1-2026-10-01.jsonl`),
    );
    const raw = await Promise.all(rawPaths.map((path) => readFile(path, "utf8")));
    expect((await f.read()).summary.totalTokens).toBe(3);

    failure = notFound;
    expect(await prepare()).toMatchObject({ state: "settled" });
    expect(await f.read()).toMatchObject({
      summary: { totalTokens: 9, money: { capturedCost: 0.375 } },
    });
    for (const [threadId, totalTokens] of [
      ["thr_gone", 3],
      ["thr_visible", 3],
      ["thr_new", 0],
    ] as const) {
      expect(await readByThread(threadId)).toMatchObject({
        identity: "complete",
        summary: { totalTokens },
      });
    }
    expect(await Promise.all(rawPaths.map((path) => readFile(path, "utf8")))).toEqual(raw);
  } finally {
    await harness.lifecycle.dispose();
    await f.harness.experimental_dispose();
    discovery.close();
  }
});

it("loads events appended after a graph read through preparation, without management", async () => {
  const f = await fixture();
  try {
    expect((await f.read()).summary.totalTokens).toBe(0);
    const control = await readFile(f.controlPath, "utf8");
    await f.append(1);
    // Calendar reads alone must not ingest new collector data.
    expect((await f.read()).summary.totalTokens).toBe(0);
    expect(f.bodyRead).not.toHaveBeenCalled();
    expect(await f.prepare()).toMatchObject({ state: "available" });
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(3);
    expect(view.summary.money).toMatchObject({ capturedCost: 0.125 });
    expect(view.days.at(-1)).toMatchObject({ date: "2026-10-01", totalTokens: 3 });
    const reads = f.bodyRead.mock.calls.length;
    await f.prepare();
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    expect((await f.read()).summary).toEqual(view.summary);
    expect(await readFile(f.controlPath, "utf8")).toBe(control);
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it.each([false, true])(
  "keeps storage and the queue owned through a held collector read, cancel=%s",
  async (cancel) => {
    const f = await fixture();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    try {
      await f.append(1);
      heldRead.gate = { entered, wait };
      const preparing = requireFixtureValue(f.history.prepare)({
        dataDir: join(f.directory, ".."),
        signal: controller.signal,
        identities,
      });
      await started;
      if (cancel) {
        controller.abort();
        expect(await preparing).toEqual({ state: "unavailable", reason: "selection-changed" });
      }
      let readFinished = false;
      const queued = f.read().then((value) => {
        readFinished = true;
        return value;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(readFinished).toBe(false);
      release();
      if (!cancel) {
        expect(await preparing).toMatchObject({ state: "available" });
      }
      expect((await queued).summary.totalTokens).toBe(cancel ? 0 : 3);
    } finally {
      release();
      heldRead.gate = null;
      await f.harness.experimental_dispose();
    }
  },
);

it("advances durable multi-batch ingestion progress with identity already complete and survives replay", async () => {
  const f = await fixture();
  try {
    await f.prepare();
    const records = Array.from({ length: 501 }, (_, n) => record(n + 1));
    await writeFile(
      join(f.directory, "events-v1-2026-10-01.jsonl"),
      records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await writeFile(
      join(f.directory, "confirmations-v1-2026-10-01.jsonl"),
      records
        .map((r, n) =>
          JSON.stringify({
            version: 1,
            eventId: r.eventId,
            sessionId: r.sessionId,
            entryId: `entry-${n + 1}`,
          }),
        )
        .join("\n") + "\n",
    );
    const progress = new Set<string>();
    let rounds = 0;
    for (;;) {
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      progress.add(result.progress);
      rounds += 1;
      if (!result.ingestionPending && !result.attribution.backlog) {
        break;
      }
      expect(rounds).toBeLessThan(10);
      expect(result.attribution.discovery).toBe("complete");
    }
    expect(rounds).toBe(3);
    expect(progress.size).toBe(rounds);
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(1503);
    expect(view.summary.money.capturedCost).toBe(62.625);
    // Reopen all public host storage connections and replay an accepted identity.
    await f.append(1);
    await f.prepare();
    expect((await f.read()).summary).toEqual(view.summary);
    const reads = f.bodyRead.mock.calls.length;
    await f.prepare();
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it("drains paused logs without removing pause coverage and keeps current-day usage unpriced", async () => {
  const f = await fixture();
  try {
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    recordPause(db, "2026-10-01T00:00:00.000Z");
    db.close();
    const control = await readFile(f.controlPath);
    await f.append(1, null);
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(3);
    expect(view.summary.money).toMatchObject({ state: "unavailable", capturedCost: null });
    expect(view.days.at(-1)?.coverage).toMatchObject({
      state: "incomplete",
      pauses: 1,
      zero: false,
    });
    expect(view.days[0].coverage.zero).toBe(false);
    expect(await readFile(f.controlPath)).toEqual(control);
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it("prepares retained import-only values without creating control or reading collector bodies", async () => {
  const f = await fixture(false);
  try {
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    projectCompactRecord(db, { ...record(1), provenance: "imported" });
    db.close();
    const before = await f.read();
    expect(before.summary.totalTokens).toBe(3);
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    expect((await f.read()).summary).toEqual(before.summary);
    expect(f.bodyRead).not.toHaveBeenCalled();
    await expect(readFile(f.controlPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});

it.each(["missing", "version", "backfill"])(
  "stops on %s storage without creating, migrating, or backfilling it",
  async (mode) => {
    const f = await fixture();
    try {
      if (mode === "missing") {
        await rm(f.path);
      } else {
        const db = requireFixtureValue(await openHistoryDatabase(f.path));
        db.exec(
          mode === "version"
            ? "PRAGMA user_version=99"
            : "UPDATE history_retention SET backfill_done=0 WHERE id=1",
        );
        db.close();
      }
      await f.append(1);
      expect(await f.prepare()).toMatchObject({
        state: "unavailable",
        reason:
          mode === "missing"
            ? "not-configured"
            : mode === "version"
              ? "storage-incompatible"
              : "storage-unavailable",
      });
      expect(f.bodyRead).not.toHaveBeenCalled();
      if (mode === "missing") {
        await expect(readFile(f.path)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const db = requireFixtureValue(await openHistoryDatabase(f.path));
        expect(
          (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        ).toBe(mode === "version" ? 99 : 5);
        if (mode === "backfill") {
          expect(db.prepare("SELECT backfill_done FROM history_retention").get()).toEqual({
            backfill_done: 0,
          });
        }
        expect(db.prepare("SELECT event_id FROM usage_compact").all()).toEqual([]);
        db.close();
      }
      expect(f.forbidden).not.toHaveBeenCalled();
    } finally {
      await f.harness.experimental_dispose();
    }
  },
);

it("leaves an incomplete source pending without spinning or losing invalid-data coverage", async () => {
  const f = await fixture();
  try {
    const source = join(f.directory, "events-v1-2026-10-01.jsonl");
    await writeFile(source, "invalid\n" + JSON.stringify(record(1)));
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: true });
    const reads = f.bodyRead.mock.calls.length;
    const progress = new Set<string>();
    for (let n = 0; n < 4; n += 1) {
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      expect(result.ingestionPending).toBe(true);
      progress.add(result.progress);
    }
    expect(progress.size).toBe(1);
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    await appendFile(source, "\n");
    expect(await f.prepare()).toMatchObject({ state: "available", ingestionPending: false });
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(3);
    expect(view.days.at(-1)?.coverage).toMatchObject({
      state: "incomplete",
      uncertain: true,
      zero: false,
    });
  } finally {
    await f.harness.experimental_dispose();
  }
});

it("accepts confirmation-before-event ordering while preserving exclusions and logical expiry", async () => {
  const f = await fixture();
  try {
    const usage = record(1);
    await writeFile(
      join(f.directory, "confirmations-v1-2026-10-01.jsonl"),
      JSON.stringify({
        version: 1,
        eventId: usage.eventId,
        sessionId: usage.sessionId,
        entryId: "entry-1",
      }) + "\n",
    );
    await f.prepare();
    expect((await f.read()).summary.totalTokens).toBe(0);
    await appendFile(join(f.directory, "events-v1-2026-10-01.jsonl"), JSON.stringify(usage) + "\n");
    await f.prepare();
    expect((await f.read()).summary.totalTokens).toBe(3);
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    // Keep a recorded exclusion and replay tombstone. Preparation must not repair them.
    db.prepare("UPDATE usage_compact SET accepted=0 WHERE event_id=?").run(usage.eventId);
    db.prepare("INSERT INTO usage_expired VALUES (?)").run(record(2).eventId);
    db.close();
    await f.append(1);
    await f.append(2);
    await appendFile(
      join(f.directory, "events-v1-2026-10-01.jsonl"),
      JSON.stringify({
        ...record(3),
        occurredAt: "2020-01-01T00:00:00.000Z",
      }) + "\n",
    );
    await f.prepare();
    const view = await f.read();
    expect(view.summary).toMatchObject({ totalTokens: 0, excludedTokens: 3 });
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(after.prepare("SELECT event_id,accepted FROM usage_compact").all()).toEqual([
      { event_id: usage.eventId, accepted: 0 },
    ]);
    after.close();
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});
