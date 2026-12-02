import { mkdtemp, mkdir, writeFile, rm, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createHostHistory } from "../history-host.js";
import { createQuotaHostEntry } from "../../plugin/host.js";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../../plugin/server.js";
import { hostContract } from "../../quota/contract.js";
import type { ImportCommand } from "./import-contract.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { execFileSync } from "node:child_process";
import { chartData } from "../calendar/calendar-chart-data.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { force: true, recursive: true })));
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp22-host-"));
  roots.push(root);
  const source = join(root, "source");
  const workspace = join(root, "workspace");
  await mkdir(source);
  await mkdir(workspace);
  const paths = { dataDir: join(root, "data"), tempDir: join(root, "temp") };
  let reads = 0;
  const history = createHostHistory({
    agentDir: () => join(root, "agent"),
    bodyRead: () => (reads += 1) - 1,
    now: () => Date.parse("2026-10-03T00:00:00.000Z"),
  });
  const entry = createQuotaHostEntry({
    auth: () => Promise.resolve({ status: "auth-required" }),
    history,
    read: () => Promise.reject(new Error("No account request")),
  });
  const harness = experimental_createHostEntryHarness(entry, {
    experimental_paths: paths,
  });
  const input = (command: ImportCommand) => ({
    command,
    hostId: "host-a",
    knownWorkspaces: [workspace],
  });
  const configure = () =>
    harness.experimental_call(
      "historicalImport",
      input({
        action: "configure",
        configuration: {
          bbRoot: source,
          ordinaryRoots: [],
          workspaces: [workspace],
        },
      }),
    );
  const identities = {
    generation: 1,
    hostId: "host-a",
    offset: 0,
    rows: [
      {
        providerIdentity: "provider-a",
        state: "available" as const,
        threadId: "thr_a",
        title: null,
      },
    ],
    total: 1,
  };
  await writeFile(
    join(source, "provider-a.jsonl"),
    [
      {
        cwd: workspace,
        id: "pi-a",
        timestamp: "2026-10-01T00:00:00.000Z",
        type: "session",
        version: 3,
      },
      {
        id: "e-a",
        message: {
          content: "PRIVATE_SYNTHETIC_TEXT",
          model: "synthetic",
          provider: "openai-codex",
          role: "assistant",
          timestamp: Date.parse("2026-10-01T00:00:00.000Z"),
          usage: {
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0 },
            input: 1,
            output: 1,
            totalTokens: 2,
          },
        },
        parentId: null,
        type: "message",
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  return {
    configure,
    harness,
    history,
    identities,
    input,
    paths,
    reads: () => reads,
    root,
    source,
    workspace,
  };
};
it.each([
  ["gpt-6.1-sol", "gpt-6.1-terra"],
  ["gpt-6.2-astra", "gpt-6.2-sol"],
])(
  "imports %s and %s separately and preserves captured chart costs",
  async (firstModel, secondModel) => {
    const f = await fixture();
    try {
      const path = join(f.source, "provider-a.jsonl");
      const contents = await readFile(path, "utf8");
      const [header, entry] = contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      entry.message.model = firstModel;
      entry.message.usage.cost.total = 0.125;
      const secondEntry = {
        ...entry,
        id: "e-second",
        message: {
          ...entry.message,
          model: secondModel,
          usage: { ...entry.message.usage, cost: { total: 0.25 }, input: 6, totalTokens: 7 },
        },
        parentId: "e-a",
      };
      await writeFile(
        path,
        [header, entry, secondEntry].map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
      await f.configure();
      await f.harness.experimental_call("historyReadiness", { identities: f.identities });
      let view = await f.harness.experimental_call(
        "historicalImport",
        f.input({ action: "start" }),
      );
      const resumeImport = async function resumeImport(remaining: number): Promise<void> {
        if (remaining === 0 || view.generation?.state !== "stopped") {
          return;
        }
        view = await f.harness.experimental_call("historicalImport", f.input({ action: "resume" }));
        await resumeImport(remaining - 1);
      };
      await resumeImport(10);
      expect(view.generation).toMatchObject({ records: 2, state: "completed" });
      const report = await f.harness.experimental_call("calendarReport", {
        group: "workspace",
        scope: { kind: "host" },
        startDate: "2026-09-04",
        timezone: "UTC",
      });
      if (report.state === "unavailable") {
        throw new Error(report.reason);
      }
      const day = report.days[27];
      expect(day.models).toEqual({
        named: [
          { model: secondModel, totalTokens: 7 },
          { model: firstModel, totalTokens: 2 },
        ],
        otherTokens: 0,
      });
      const tokens = chartData([day], "tokens");
      expect(tokens.models.map((series) => series.label)).toEqual([firstModel, secondModel]);
      expect(tokens.rows[0].modelFacts).toEqual({ m0: 2, m1: 7 });
      const costs = chartData([day], "cost");
      expect(costs.models.map((series) => series.label)).toEqual([firstModel, secondModel]);
      expect(costs.rows[0].modelFacts).toEqual({ c0: 0.125, c1: 0.25 });
      expect(costs.rows[0].costFacts.c0).toEqual({
        capturedCost: 0.125,
        pricedRecords: 1,
        reason: "ok",
        records: 1,
        state: "available",
      });
    } finally {
      await f.harness.experimental_dispose();
    }
  },
);
it("opens status without setup, supports import-only storage, persists reload and releases every lease", async () => {
  const f = await fixture();
  try {
    const response = await f.harness.experimental_call(
      "historicalImport",
      f.input({ action: "status" }),
    );
    expect(response.reason).toBe("not-configured");
    expect(await f.configure()).toMatchObject({ reason: "ok" });
    const ready = await f.harness.experimental_call("historyReadiness", {
      identities: f.identities,
    });
    expect(ready.state).toBe("not-configured");
    expect(ready.attribution?.discovery).toBe("complete");
    expect(f.reads()).toBe(0);
    await f.harness.experimental_call("historicalImport", f.input({ action: "start" }));
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await f.harness.experimental_dispose();
    const history = createHostHistory({
      agentDir: () => join(f.root, "agent"),
    });
    const context = {
      dataDir: f.paths.dataDir,
      hostId: "host-a",
      knownWorkspaces: [f.workspace],
      signal: new AbortController().signal,
    };
    const saved = await history.controlImport({ action: "status" }, context);
    expect(saved.generation?.state).toBe("stopped");
    expect(saved.generation?.bytes).toBe(0);
    let view = saved;
    const resumeImport = async function resumeImport(remaining: number): Promise<void> {
      if (remaining === 0 || view.generation?.state !== "stopped") {
        return;
      }
      view = await history.controlImport({ action: "resume" }, context);
      await resumeImport(remaining - 1);
    };
    await resumeImport(10);
    expect(view.generation?.state).toBe("completed");
    const db = requireFixtureValue(
      await openHistoryDatabase(join(f.paths.dataDir, "history/usage-v1.sqlite"), true),
    );
    try {
      expect(db.prepare("SELECT total_tokens FROM workspace_totals").get()).toEqual({
        total_tokens: 2,
      });
      expect(db.prepare("SELECT * FROM collector_meta").all()).toEqual([]);
      expect(JSON.stringify(db.prepare("SELECT payload FROM usage_events").all())).not.toContain(
        "PRIVATE_",
      );
    } finally {
      db.close();
    }
    const install = await history.control("install", context);
    expect(install.state).toBe("available");
    expect(install.collection?.workspaces[0].totalTokens).toBe(2);
  } finally {
    await f.harness.experimental_dispose();
  }
});
it("leaves newer schemas untouched and quota usable", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.paths.dataDir, "history"), { recursive: true });
    const path = join(f.paths.dataDir, "history/usage-v1.sqlite");
    const db = requireFixtureValue(await openHistoryDatabase(path));
    db.exec("PRAGMA user_version=99");
    db.close();
    const before = await readFile(path);
    const result = await f.configure();
    expect(result.reason).toBe("storage-incompatible");
    expect(await readFile(path)).toEqual(before);
    expect(await f.harness.experimental_call("quota", {})).toMatchObject({
      reason: "auth-required",
    });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await f.harness.experimental_dispose();
  }
});
it("cancels queued work before dispatch and releases lifecycle-aborted leases", async () => {
  const f = await fixture();
  try {
    await f.configure();
    await f.harness.experimental_call("historyReadiness", {
      identities: f.identities,
    });
    const ctx = {
      dataDir: f.paths.dataDir,
      hostId: "host-a",
      knownWorkspaces: [f.workspace],
      signal: new AbortController().signal,
    };
    const start = f.history.controlImport({ action: "start" }, ctx);
    const cancel = f.history.controlImport({ action: "cancel" }, ctx);
    const result = await start;
    expect(result.reason).toBe("selection-changed");
    await cancel;
    expect(f.reads()).toBe(0);
    const pending = f.harness.experimental_call("historicalImport", f.input({ action: "start" }));
    await f.harness.experimental_dispose();
    await pending;
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await f.harness.experimental_dispose();
  }
});
it.each([
  { action: "start" as const, stage: "identity" },
  { action: "start" as const, stage: "environment-page" },
  { action: "resume" as const, stage: "identity" },
])(
  "Cancel invalidates $action during $stage without host dispatch or leaked leases",
  async ({ action, stage }) => {
    const f = await fixture();
    try {
      await f.configure();
      const ready = await f.harness.experimental_call("historyReadiness", {
        identities: f.identities,
      });
      if (action === "resume") {
        await f.harness.experimental_call("historicalImport", f.input({ action: "start" }));
      }
      let release!: () => void;
      let entered!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let releaseAccount!: () => void;
      let enteredAccount!: () => void;
      const accountHeld = new Promise<void>((resolve) => {
        releaseAccount = resolve;
      });
      const accountStarted = new Promise<void>((resolve) => {
        enteredAccount = resolve;
      });
      let accountSignal: AbortSignal | undefined;
      const dispatches: string[] = [];
      let pages = 0;
      const server = createFakePluginHost({
        experimental_callHostRpc: async ({ method, signal, input }) => {
          if (method === "quota") {
            accountSignal = signal;
            enteredAccount();
            await accountHeld;
            return { reason: "service", snapshot: null, state: "unavailable" };
          }
          if (method === "historyReadiness") {
            if (stage === "identity") {
              entered();
              await wait;
            }
            return ready;
          }
          if (method !== "historicalImport") {
            throw new Error("unexpected dispatch");
          }
          dispatches.push((input as { command: { action: string } }).command.action);
          signal?.throwIfAborted();
          return f.harness.experimental_call(
            "historicalImport",
            hostContract.historicalImport.input.parse(input),
          );
        },
        pluginId: "codex-quota",
        sdk: {
          hosts: {
            get: fixtureReply(({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId })),
          },
        },
      });
      await plugin(server.bb);
      server.harness.inspection.sdk.stub("environments.list", async () => {
        if ((pages += 1) === 1) {
          return Array.from({ length: 50 }, () => ({ hostId: "host-a", path: f.workspace }));
        }
        entered();
        await wait;
        return [];
      });
      await server.harness.behavior.callRpc("selectHost", { hostId: "host-a" });
      const request = { generation: 1, hostId: "host-a" };
      const account = server.harness.behavior.callRpc("read", request);
      await accountStarted;
      try {
        const pending = server.harness.behavior.callRpc("historicalImport", {
          ...request,
          command: { action },
        });
        await blocked;
        await server.harness.behavior.callRpc("historicalImport", {
          ...request,
          command: { action: "cancel" },
        });
        release();
        expect(await pending).toMatchObject({ reason: "selection-changed" });
        expect(dispatches).toEqual(["cancel"]);
        expect(f.reads()).toBe(0);
        expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
        expect(accountSignal?.aborted).toBe(false);
      } finally {
        release();
        releaseAccount();
        await account;
        await server.harness.lifecycle.dispose();
      }
    } finally {
      await f.harness.experimental_dispose();
    }
  },
);
it("omits a FIFO without blocking Cancel, readiness, collector controls or lease disposal", async () => {
  const f = await fixture();
  try {
    await f.configure();
    await f.harness.experimental_call("historyReadiness", {
      identities: f.identities,
    });
    const path = join(f.source, "provider-a.jsonl");
    await unlink(path);
    execFileSync("mkfifo", [path]);
    await f.harness.experimental_call("historicalImport", f.input({ action: "start" }));
    const view = await f.harness.experimental_call(
      "historicalImport",
      f.input({ action: "resume" }),
    );
    expect(view.generation?.diagnostics).toEqual(["missing-source"]);
    expect(view.generation?.omissions).toBe(1);
    await f.harness.experimental_call("historicalImport", f.input({ action: "cancel" }));
    const ready = await f.harness.experimental_call("historyReadiness", null);
    expect(ready.storage).toBe("compatible");
    await f.harness.experimental_call("collectorControl", { action: "pause" });
    expect(f.reads()).toBe(0);
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await f.harness.experimental_dispose();
  }
}, 3000);
