import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { setImmediate } from "node:timers/promises";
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

const { join } = nodePath;
const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const heldRead = vi.hoisted(() => ({
  gate: null as null | {
    entered: () => void;
    wait: Promise<void>;
    name?: string;
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FileSystemPromises>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const { gate } = heldRead;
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
  group: "workspace",
  scope: { kind: "host" },
  startDate: "2026-09-02",
  timezone: "UTC",
};
const identities = { generation: 1, hostId: "host_a", offset: 0, rows: [], total: 0 };
afterEach(async () => {
  vi.restoreAllMocks();
  await roots.splice(0).reduce(async (previous, root) => {
    await previous;
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
const record = function record(n: number, capturedCost: number | null = 0.125) {
  return usageRecordSchema.parse({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    capturedCost,
    claimedThreadId: null,
    eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    inputTokens: 1,
    model: "synthetic",
    occurredAt: "2026-10-01T10:00:00.000Z",
    outputTokens: 2,
    provenance: "observed",
    provider: "openai-codex",
    providerSessionKey: null,
    reasoningTokens: 0,
    sessionId: "synthetic",
    totalTokens: 3,
    version: 1,
    workspace: "/original",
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
        enabled: false,
        protocol: 2,
        revision: "00000000-0000-4000-8000-000000000000",
      }),
    );
  }
  const bodyRead = vi.fn();
  const forbidden = vi.fn(() => {
    return Promise.reject(
      new Error("No management, collector assets, or account requests allowed"),
    );
  });
  const history = createHostHistory({ bodyRead, collector: forbidden, ingestRows, now: () => now });
  const harness = experimental_createHostEntryHarness(
    createQuotaHostEntry({ auth: forbidden, history, read: forbidden }),
    { experimental_paths: { dataDir, tempDir: join(dataDir, "temp") } },
  );
  return {
    async append(
      n: number,
      cost: number | null = 0.125,
      identity?: {
        claimedThreadId: string;
        providerSessionKey: string;
      },
    ) {
      const usage = usageRecordSchema.parse({ ...record(n, cost), ...identity });
      await appendFile(join(directory, "events-v1-2026-10-01.jsonl"), `${JSON.stringify(usage)}\n`);
      await appendFile(
        join(directory, "confirmations-v1-2026-10-01.jsonl"),
        `${JSON.stringify({
          entryId: `entry-${n}`,
          eventId: usage.eventId,
          sessionId: usage.sessionId,
          version: 1,
        })}\n`,
      );
    },
    bodyRead,
    controlPath,
    directory,
    forbidden,
    harness,
    history,
    path,
    prepare: () => harness.experimental_call("reportPreparation", { identities }),
    async read() {
      const value = await harness.experimental_call("calendarReport", query);
      if (value.state === "unavailable") {
        throw new Error(value.reason);
      }
      return value;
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
  expect(await f.prepare()).toEqual({ reason: "storage-incompatible", state: "unavailable" });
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
      const date = new Date(Date.parse("2026-06-30T00:00:00Z") + n * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const usage = { ...record(n + 1), occurredAt: `${date}T10:00:00.000Z` };
      logs.set(`events-v1-${date}.jsonl`, `${JSON.stringify(usage)}\n`);
      logs.set(
        `confirmations-v1-${date}.jsonl`,
        `${JSON.stringify({
          entryId: `entry-${n + 1}`,
          eventId: usage.eventId,
          sessionId: usage.sessionId,
          version: 1,
        })}\n`,
      );
    }
    await [...logs].reduce(async (previous, [name, body]) => {
      await previous;
      await writeFile(join(f.directory, name), body);
    }, Promise.resolve());
    await f.append(100);
    const progress = new Set<string>();
    let settled = false;
    const prepareNext = async function prepareNext(round: number): Promise<void> {
      if (round >= 8) {
        return;
      }
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      progress.add(result.progress);
      if (round === 0) {
        // No old sources in this slice does not mean the omitted range was scanned.
        expect(result.ingestionPending).toBe(true);
        const storedValue = await f.read();
        expect(storedValue.summary.totalTokens).toBe(3);
      }
      if (!result.ingestionPending && !result.attribution.backlog) {
        expect(round).toBe(5);
        settled = true;
        return;
      }
      await prepareNext(round + 1);
    };
    await prepareNext(0);
    expect(settled).toBe(true);
    expect(progress.size).toBe(6);
    await ["2026-07-01", "2026-08-01"].reduce(async (previous, startDate) => {
      await previous;
      const view = await f.harness.experimental_call("calendarReport", { ...query, startDate });
      if (view.state === "unavailable") {
        throw new Error(view.reason);
      }
      expect(view.summary.totalTokens).toBe(startDate === "2026-07-01" ? 90 : 48);
    }, Promise.resolve());
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(
      after.prepare("SELECT count(*) AS n FROM usage_compact WHERE confirmed=1").get(),
    ).toEqual({ n: 49 });
    expect(after.prepare("SELECT * FROM collector_log_retention").get()).toEqual({
      date: "2026-08-01",
      id: 1,
    });
    expect(after.prepare("SELECT * FROM history_retention").get()).toEqual(retention);
    after.close();
    const reads = f.bodyRead.mock.calls.length;
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    await [...logs].reduce(async (previous, [name, body]) => {
      await previous;
      expect(await readFile(join(f.directory, name), "utf-8")).toBe(body);
    }, Promise.resolve());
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
    await (
      [
        ["2026-07-01", [1, 2, 3]],
        ["2026-07-16", [4]],
      ] as const
    ).reduce(async (previous, [date, ids]) => {
      await previous;
      await writeFile(
        join(f.directory, `events-v1-${date}.jsonl`),
        ids
          .map(
            (n) =>
              `${JSON.stringify({
                ...record(n),
                occurredAt: `${date}T10:00:00.000Z`,
              })}\n`,
          )
          .join(""),
      );
      await writeFile(
        join(f.directory, `confirmations-v1-${date}.jsonl`),
        ids
          .map(
            (n) =>
              `${JSON.stringify({
                entryId: `entry-${n}`,
                eventId: record(n).eventId,
                sessionId: record(n).sessionId,
                version: 1,
              })}\n`,
          )
          .join(""),
      );
    }, Promise.resolve());
    const progress = new Set<string>();
    await Array.from({ length: 3 }).reduce(async (previous) => {
      await previous;
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      expect(result.ingestionPending).toBe(true);
      progress.add(result.progress);
    }, Promise.resolve());
    expect(progress.size).toBe(3);
    const partial = await f.harness.experimental_call("calendarReport", {
      ...query,
      startDate: "2026-07-01",
    });
    if (partial.state === "unavailable") {
      throw new Error(partial.reason);
    }
    expect(partial.summary.totalTokens).toBe(9);
    await Array.from({ length: 3 }).reduce(async (previous) => {
      await previous;
      await f.prepare();
    }, Promise.resolve());
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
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
      `${JSON.stringify({ ...record(1), occurredAt: "2026-07-01T10:00:00.000Z" })}\n`,
    );
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const waitGate = Promise.withResolvers<void>();
    release = waitGate.resolve;
    const wait = waitGate.promise;
    heldRead.gate = { entered, name, wait };
    const controller = new AbortController();
    const preparing = requireFixtureValue(f.history.prepare)({
      dataDir: join(f.directory, ".."),
      identities,
      signal: controller.signal,
    });
    await started;
    controller.abort();
    expect(await preparing).toEqual({ reason: "selection-changed", state: "unavailable" });
    release();
    // This read waits for actual cancellation completion and storage close.
    await f.read();
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(after.prepare("SELECT * FROM collector_sources").all()).toEqual([]);
    expect(after.prepare("SELECT * FROM collector_log_retention").get()).toBeUndefined();
    after.close();
    const first = await f.prepare();
    expect(first).toMatchObject({ ingestionPending: true, state: "available" });
    await Array.from({ length: 4 }).reduce(async (previous) => {
      await previous;
      await f.prepare();
    }, Promise.resolve());
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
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
    makeThreadResponse({ archivedAt: now, environmentId: "env_a", id, providerId: "pi" });
  let threads = [archived("thr_gone")];
  const notFound = Object.assign(new Error("Thread not found"), {
    code: "thread_not_found",
    status: 404,
  });
  let failure: Error | null = null;
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ method, input }) => {
      expect(method).toBe("reportPreparation");
      return f.harness.experimental_call(
        "reportPreparation",
        input as {
          identities: IdentityBatch;
        },
      );
    },
    pluginId: "codex-quota",
    sdk: {
      environments: { list: () => Promise.resolve([{ hostId: "host_a", id: "env_a" }]) },
      hosts: { get: fixtureReply(() => makeHostResponse({ id: "host_a" })) },
      threads: {
        events: {
          list: fixtureReply(({ threadId }: { threadId: string }) => {
            if (threadId === "thr_new") {
              throw notFound;
            }
            if (threadId === "thr_gone" && failure) {
              throw failure;
            }
            return [
              {
                data: { providerThreadId: `provider-${threadId}` },
                seq: 1,
                threadId,
                type: "thread/identity",
              },
            ];
          }),
        },
        list: fixtureReply(({ archived: isArchived }: { archived?: boolean } = {}) =>
          isArchived ? threads : [],
        ),
      },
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
      const prepareBatch = async function prepareBatch(batch: number): Promise<Preparation> {
        if (batch >= 16) {
          throw new Error("Report preparation did not finish");
        }
        const result = (await harness.behavior.callRpc("reportPreparation", {
          generation,
          hostId: "host_a",
          refresh: refresh && batch === 0,
        })) as Preparation;
        if (result.state !== "pending") {
          return result;
        }
        return prepareBatch(batch + 1);
      };
      return await prepareBatch(0);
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
    await (
      [
        [503, "thread_not_found"],
        [404, "route_not_found"],
      ] as const
    ).reduce(async (previous, [status, code]) => {
      await previous;
      failure = Object.assign(new Error("Events lookup failed"), { code, status });
      expect(await prepare(true)).toMatchObject({
        reason: "discovery-unavailable",
        state: "unavailable",
      });
    }, Promise.resolve());

    await append(2, "thr_new");
    await append(2, "thr_new");
    await append(3, "thr_visible");
    const rawPaths = ["events", "confirmations"].map((kind) =>
      join(f.directory, `${kind}-v1-2026-10-01.jsonl`),
    );
    const raw = await Promise.all(rawPaths.map((path) => readFile(path, "utf-8")));
    const storedValue = await f.read();
    expect(storedValue.summary.totalTokens).toBe(3);

    failure = notFound;
    expect(await prepare()).toMatchObject({ state: "settled" });
    expect(await f.read()).toMatchObject({
      summary: { money: { capturedCost: 0.375 }, totalTokens: 9 },
    });
    await (
      [
        ["thr_gone", 3],
        ["thr_visible", 3],
        ["thr_new", 0],
      ] as const
    ).reduce(async (previous, [threadId, totalTokens]) => {
      await previous;
      expect(await readByThread(threadId)).toMatchObject({
        identity: "complete",
        summary: { totalTokens },
      });
    }, Promise.resolve());
    expect(await Promise.all(rawPaths.map((path) => readFile(path, "utf-8")))).toEqual(raw);
  } finally {
    await harness.lifecycle.dispose();
    await f.harness.experimental_dispose();
    discovery.close();
  }
});
it("loads events appended after a graph read through preparation, without management", async () => {
  const f = await fixture();
  try {
    const storedValue = await f.read();
    expect(storedValue.summary.totalTokens).toBe(0);
    const control = await readFile(f.controlPath, "utf-8");
    await f.append(1);
    // Calendar reads alone must not ingest new collector data.
    const storedValue2 = await f.read();
    expect(storedValue2.summary.totalTokens).toBe(0);
    expect(f.bodyRead).not.toHaveBeenCalled();
    expect(await f.prepare()).toMatchObject({ state: "available" });
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(3);
    expect(view.summary.money).toMatchObject({ capturedCost: 0.125 });
    expect(view.days.at(-1)).toMatchObject({ date: "2026-10-01", totalTokens: 3 });
    const reads = f.bodyRead.mock.calls.length;
    await f.prepare();
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    const storedValue3 = await f.read();
    expect(storedValue3.summary).toEqual(view.summary);
    expect(await readFile(f.controlPath, "utf-8")).toBe(control);
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});
it.each([false, true])(
  "keeps storage and the queue owned through a held collector read, cancel=%s",
  async (cancel) => {
    const f = await fixture();
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    const { promise: wait, resolve: release } = Promise.withResolvers<void>();
    const controller = new AbortController();
    try {
      await f.append(1);
      heldRead.gate = { entered, wait };
      const preparing = requireFixtureValue(f.history.prepare)({
        dataDir: join(f.directory, ".."),
        identities,
        signal: controller.signal,
      });
      await started;
      if (cancel) {
        controller.abort();
        expect(await preparing).toEqual({ reason: "selection-changed", state: "unavailable" });
      }
      let readFinished = false;
      const queued = f.read().then((value) => {
        readFinished = true;
        return value;
      });
      await setImmediate();
      expect(readFinished).toBe(false);
      release();
      if (!cancel) {
        expect(await preparing).toMatchObject({ state: "available" });
      }
      const result = await queued;
      expect(result.summary.totalTokens).toBe(cancel ? 0 : 3);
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
      `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
    await writeFile(
      join(f.directory, "confirmations-v1-2026-10-01.jsonl"),
      `${records
        .map((r, n) =>
          JSON.stringify({
            entryId: `entry-${n + 1}`,
            eventId: r.eventId,
            sessionId: r.sessionId,
            version: 1,
          }),
        )
        .join("\n")}\n`,
    );
    const progress = new Set<string>();
    let rounds = 0;
    const prepareUntilSettled = async function prepareUntilSettled(): Promise<void> {
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      progress.add(result.progress);
      rounds += 1;
      if (!result.ingestionPending && !result.attribution.backlog) {
        return;
      }
      expect(rounds).toBeLessThan(10);
      expect(result.attribution.discovery).toBe("complete");
      await prepareUntilSettled();
    };
    await prepareUntilSettled();
    expect(rounds).toBe(3);
    expect(progress.size).toBe(rounds);
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(1503);
    expect(view.summary.money.capturedCost).toBe(62.625);
    // Reopen all public host storage connections and replay an accepted identity.
    await f.append(1);
    await f.prepare();
    const storedValue = await f.read();
    expect(storedValue.summary).toEqual(view.summary);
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
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
    const view = await f.read();
    expect(view.summary.totalTokens).toBe(3);
    expect(view.summary.money).toMatchObject({ capturedCost: null, state: "unavailable" });
    expect(view.days.at(-1)?.coverage).toMatchObject({
      pauses: 1,
      state: "incomplete",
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
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
    const storedValue = await f.read();
    expect(storedValue.summary).toEqual(before.summary);
    expect(f.bodyRead).not.toHaveBeenCalled();
    await expect(readFile(f.controlPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});
it.each(["missing", "version", "backfill"] as const)(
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
      const reasons = {
        backfill: "storage-unavailable",
        missing: "not-configured",
        version: "storage-incompatible",
      };
      expect(await f.prepare()).toMatchObject({ reason: reasons[mode], state: "unavailable" });
      expect(f.bodyRead).not.toHaveBeenCalled();
      if (mode === "missing") {
        await expect(readFile(f.path)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const db = requireFixtureValue(await openHistoryDatabase(f.path));
        expect(
          (
            db.prepare("PRAGMA user_version").get() as {
              user_version: number;
            }
          ).user_version,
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
    await writeFile(source, `invalid\n${JSON.stringify(record(1))}`);
    expect(await f.prepare()).toMatchObject({ ingestionPending: true, state: "available" });
    const reads = f.bodyRead.mock.calls.length;
    const progress = new Set<string>();
    await Array.from({ length: 4 }).reduce(async (previous) => {
      await previous;
      const result = await f.prepare();
      if (result.state !== "available") {
        throw new Error(result.reason);
      }
      expect(result.ingestionPending).toBe(true);
      progress.add(result.progress);
    }, Promise.resolve());
    expect(progress.size).toBe(1);
    expect(f.bodyRead).toHaveBeenCalledTimes(reads);
    await appendFile(source, "\n");
    expect(await f.prepare()).toMatchObject({ ingestionPending: false, state: "available" });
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
      `${JSON.stringify({
        entryId: "entry-1",
        eventId: usage.eventId,
        sessionId: usage.sessionId,
        version: 1,
      })}\n`,
    );
    await f.prepare();
    const storedValue = await f.read();
    expect(storedValue.summary.totalTokens).toBe(0);
    await appendFile(join(f.directory, "events-v1-2026-10-01.jsonl"), `${JSON.stringify(usage)}\n`);
    await f.prepare();
    const storedValue2 = await f.read();
    expect(storedValue2.summary.totalTokens).toBe(3);
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    // Keep a recorded exclusion and replay tombstone. Preparation must not repair them.
    db.prepare("UPDATE usage_compact SET accepted=0 WHERE event_id=?").run(usage.eventId);
    db.prepare("INSERT INTO usage_expired VALUES (?)").run(record(2).eventId);
    db.close();
    await f.append(1);
    await f.append(2);
    await appendFile(
      join(f.directory, "events-v1-2026-10-01.jsonl"),
      `${JSON.stringify({
        ...record(3),
        occurredAt: "2020-01-01T00:00:00.000Z",
      })}\n`,
    );
    await f.prepare();
    const view = await f.read();
    expect(view.summary).toMatchObject({ excludedTokens: 3, totalTokens: 0 });
    const after = requireFixtureValue(await openHistoryDatabase(f.path));
    expect(after.prepare("SELECT event_id,accepted FROM usage_compact").all()).toEqual([
      { accepted: 0, event_id: usage.eventId },
    ]);
    after.close();
    expect(f.forbidden).not.toHaveBeenCalled();
  } finally {
    await f.harness.experimental_dispose();
  }
});
