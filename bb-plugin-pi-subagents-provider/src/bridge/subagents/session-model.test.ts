import { fail as missingValue } from "node:assert/strict";
import {
  chmod,
  link,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path2 from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { SUBAGENT_STATUS_SOURCE } from "./extension-source.js";
import { createSessionModelReader } from "./session-model.js";

const { join } = path2;

const asyncId = "11111111-1111-4111-8111-111111111111";
const executorId = "22222222-2222-4222-8222-222222222222";
const owned: string[] = [];
afterEach(async () => {
  await Array.fromAsync(owned.splice(0), (path) => rm(path, { force: true, recursive: true }));
});

const fixture = async function fixture(existing = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "bb-model-")));
  owned.push(base);
  const parentFile = join(base, "parent.jsonl");
  const root = join(base, "parent", executorId);
  const file = join(root, "run-0", "session.jsonl");
  await mkdir(root, { mode: 0o700, recursive: true });
  const started = Date.now() - 100;
  const entries = [
    {
      cwd: base,
      id: "child-header",
      parentSession: parentFile,
      timestamp: new Date(started).toISOString(),
      type: "session",
      version: 3,
    },
    {
      id: "select",
      modelId: "not-actual",
      parentId: null,
      provider: "selection",
      timestamp: new Date(started).toISOString(),
      type: "model_change",
    },
    {
      id: "answer",
      message: {
        api: "test-api",
        content: [{ text: "private fixture", type: "text" }],
        model: "child-actual",
        provider: "child-provider",
        role: "assistant",
        stopReason: "stop",
        timestamp: started + 1,
        usage: {
          cacheRead: 0,
          cacheWrite: 0,
          cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
          input: 0,
          output: 1,
          totalTokens: 1,
        },
      },
      parentId: "select",
      timestamp: new Date(started + 1).toISOString(),
      type: "message",
    },
  ] satisfies [object, object, object];
  const save = async (data = `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`) => {
    await mkdir(join(root, "run-0"), { mode: 0o700, recursive: true });
    await writeFile(file, data, { mode: 0o600 });
  };
  if (existing) {
    await save();
  }
  const context = {
    command: true,
    guard: true,
    sessionFile: parentFile,
    sessionId: "parent-header",
  };
  let current = true;
  let readContext: () => Promise<unknown> = () => Promise.try(() => context);
  const reader = createSessionModelReader({
    context: () => readContext(),
    current: () => current,
    env: { BB_PI_SUBAGENTS_BRIDGE_SESSION_DIR: base },
    generation: 7,
    parentFile,
  });
  const listeners = new Map<string, ((payload: unknown) => void)[]>();
  let observed = Promise.resolve<string | undefined>(undefined);
  const ready: string[] = [];
  const install = runInThisContext(
    `(() => { ${SUBAGENT_STATUS_SOURCE}; return installSubagentStatusChannel; })()`,
  );
  install(
    {
      events: {
        on(name: string, fn: (...args: unknown[]) => void) {
          const registered = (payload: unknown) => fn(payload);
          listeners.set(name, [...(listeners.get(name) ?? []), registered]);
          return () => {
            const remaining = (listeners.get(name) ?? []).filter(
              (candidate) => candidate !== registered,
            );
            if (remaining.length) {
              listeners.set(name, remaining);
            } else {
              listeners.delete(name);
            }
          };
        },
      },
      on() {},
    },
    () => ({
      sessionManager: {
        getSessionFile: () => context.sessionFile,
        getSessionId: () => context.sessionId,
      },
    }),
    (evidence: unknown) => {
      observed = reader.observe(evidence).then((id) => {
        if (id) {
          ready.push(id);
        }
        return id;
      });
    },
  );
  const start = {
    id: asyncId,
    mode: "single",
    nestedRoute: {
      capabilityToken: "33333333-3333-4333-8333-333333333333",
      controlInbox: "/owned-route/controls",
      eventSink: "/owned-route/events",
      rootRunId: executorId,
    },
    sessionId: parentFile,
    sessionRoot: root,
  };
  const complete = {
    durationMs: 1000,
    mode: "single",
    results: [{ context: "fresh", index: 0, sessionFile: file, sessionPath: file, success: true }],
    runId: asyncId,
    sessionId: parentFile,
    state: "complete",
    success: true,
    timestamp: Date.now(),
  };
  const emit = async (name: string, value: unknown) => {
    for (const handler of listeners.get(name) ?? []) {
      handler(value);
    }
    await observed;
  };
  const target = {
    asyncId,
    generation: 7,
    id: "row",
    kind: "subagent" as const,
    sessionFile: parentFile,
    sessionId: context.sessionId,
  };
  return {
    base,
    complete,
    context,
    emit,
    entries,
    file,
    reader,
    ready,
    replace: () => {
      current = false;
    },
    root,
    save,
    setContextRead: (fn: () => Promise<unknown>) => {
      readContext = fn;
    },
    start,
    target,
  };
};

it("attributes the completed assistant through real projection, distinct executor/async IDs and a pre-completion absent run-0", async () => {
  const h = await fixture();
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  expect(h.ready).toEqual([asyncId]);
  expect(await h.reader.resolve(h.target, new AbortController().signal)).toEqual({
    capturedAt: expect.any(Number),
    model: "child-actual",
    provider: "child-provider",
  });
  h.reader.dispose();
});
it("never attributes an already-existing child file even with matching fresh completion", async () => {
  const h = await fixture(true);
  await h.emit("subagent:async-started", h.start);
  await h.emit("subagent:async-complete", h.complete);
  expect(h.ready).toEqual([]);
  expect(await h.reader.resolve(h.target, new AbortController().signal)).toBeUndefined();
  h.reader.dispose();
});

const readyFixture = async function readyFixture() {
  const h = await fixture();
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  return h;
};
const resolveModel = (h: Awaited<ReturnType<typeof fixture>>) =>
  h.reader.resolve(h.target, new AbortController().signal);

it.each([
  { generation: 8 },
  { sessionId: "foreign" },
  { sessionFile: "/foreign" },
  { asyncId: "another" },
  { kind: "workflow" as const },
  { kind: "host-step" as const },
  { childId: "step:0" },
  { childId: "step:1", kind: "step" as const },
])("rejects foreign or non-concrete target %j", async (change) => {
  const h = await readyFixture();
  expect(
    await h.reader.resolve({ ...h.target, ...change }, new AbortController().signal),
  ).toBeUndefined();
});
it("allows only the exact step:0 child address", async () => {
  const h = await readyFixture();
  expect(
    await h.reader.resolve(
      { ...h.target, childId: "step:0", kind: "step" },
      new AbortController().signal,
    ),
  ).toMatchObject({ model: "child-actual", provider: "child-provider" });
});
it.each([
  "missed-start",
  "wrong-root",
  "same-executor-id",
  "foreign-owner",
  "header-owner-not-file",
  "fallback-only",
  "wrong-path",
  "wrong-index",
  "fork",
  "workflow",
  "nested",
  "external",
  "remote",
  "revival",
  "failed",
  "multiple",
  "conflicting-start",
  "conflicting-completion",
  "envelope-replaced",
  "reused-root",
  "completion-racing-probe",
  "missing-route",
  "inherited-route",
  "malformed-route",
  "foreign-completion-route",
])("keeps %s ineligible through actual event projection", async (scenario) => {
  const h = await fixture();
  const start = { ...h.start } as Record<string, unknown>;
  const complete: Omit<typeof h.complete, "results"> & {
    isNested?: boolean;
    nestedRoute?: typeof h.start.nestedRoute;
    sessionFile?: string;
    results: (Omit<(typeof h.complete.results)[number], "sessionFile"> & {
      sessionFile?: string;
      runner?: { type: string };
      placement?: { machine: string };
    })[];
  } = structuredClone(h.complete);
  const [result] = complete.results;
  if (!result) {
    throw new Error("Missing completion result in fixture");
  }
  const mutateRoute = new Map<string, () => void>([
    [
      "missing-route",
      () => {
        delete start.nestedRoute;
      },
    ],
    [
      "inherited-route",
      () => {
        start.nestedRoute = {
          ...h.start.nestedRoute,
          rootRunId: "44444444-4444-4444-8444-444444444444",
        };
      },
    ],
    [
      "malformed-route",
      () => {
        start.nestedRoute = { rootRunId: executorId };
      },
    ],
    [
      "foreign-completion-route",
      () => {
        complete.nestedRoute = {
          ...h.start.nestedRoute,
          rootRunId: "44444444-4444-4444-8444-444444444444",
        };
      },
    ],
    [
      "wrong-root",
      () => {
        start.sessionRoot = join(h.base, "outside", executorId);
      },
    ],
    [
      "same-executor-id",
      () => {
        start.id = executorId;
      },
    ],
    [
      "foreign-owner",
      () => {
        start.sessionId = "/foreign";
      },
    ],
    [
      "header-owner-not-file",
      () => {
        start.sessionId = h.context.sessionId;
      },
    ],
    [
      "workflow",
      () => {
        start.parentWorkflowRunId = "workflow";
      },
    ],
  ]);
  mutateRoute.get(scenario)?.();
  if (scenario === "nested") {
    complete.isNested = true;
  }
  if (scenario === "external") {
    result.runner = { type: "external-cli" };
  }
  if (scenario === "remote") {
    result.placement = { machine: "remote" };
  }
  if (scenario === "revival") {
    start.sessionRoot = join(h.base, "parent");
  }
  if (scenario === "fallback-only") {
    complete.sessionFile = h.file;
    delete result.sessionFile;
  }
  if (scenario === "wrong-path") {
    result.sessionPath = join(h.base, "other.jsonl");
  }
  if (scenario === "wrong-index") {
    result.index = 1;
  }
  if (scenario === "fork") {
    result.context = "fork";
  }
  if (scenario === "failed") {
    complete.success = false;
  }
  if (scenario === "multiple") {
    complete.results.push({ ...result });
  }
  if (scenario === "completion-racing-probe") {
    const probe = h.emit("subagent:async-started", start);
    await h.emit("subagent:async-complete", complete);
    await probe;
  } else if (scenario !== "missed-start") {
    await h.emit("subagent:async-started", start);
  }
  if (scenario === "conflicting-start") {
    await h.emit("subagent:async-started", { ...start, mode: "chain" });
  }
  if (scenario === "envelope-replaced") {
    h.context.sessionId = "new-header";
  }
  if (scenario === "reused-root") {
    await h.emit("subagent:async-started", {
      ...start,
      id: "33333333-3333-4333-8333-333333333333",
    });
  }
  await h.save();
  await h.emit("subagent:async-complete", complete);
  if (scenario === "conflicting-completion") {
    await h.emit("subagent:async-complete", { ...complete, timestamp: complete.timestamp + 1 });
  }
  expect(await resolveModel(h)).toBeUndefined();
});
it("coalesces identical starts and completions without a second readiness notice", async () => {
  const h = await fixture();
  await h.emit("subagent:async-started", h.start);
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  await h.emit("subagent:async-complete", h.complete);
  expect(h.ready).toEqual([asyncId]);
  expect(await resolveModel(h)).toMatchObject({ model: "child-actual" });
});
it("never rearms an identity evicted by neither the record nor metadata cap", async () => {
  const h = await fixture();
  await Array.fromAsync(
    Array.from({ length: 65 }, (_, index) => index),
    async (i) => {
      await h.emit("subagent:async-complete", {
        ...h.complete,
        runId: `${String(i).padStart(8, "0")}-4444-4444-8444-444444444444`,
      });
    },
  );
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  expect(h.ready).toEqual([]);
  expect(await resolveModel(h)).toBeUndefined();
});
it("bounds oversized/deep event metadata without retaining transcript fields", async () => {
  const h = await fixture();
  await h.emit("subagent:async-started", {
    ...h.start,
    model: "not-actual",
    task: "x".repeat(1_000_000),
  });
  await h.save();
  await h.emit("subagent:async-complete", {
    ...h.complete,
    model: "not-actual",
    summary: "x".repeat(1_000_000),
  });
  expect(await resolveModel(h)).toMatchObject({
    model: "child-actual",
    provider: "child-provider",
  });
});

it.each([
  "truncated",
  "json",
  "utf-8",
  "bom",
  "deep",
  "header-version",
  "header-parent",
  "header-id",
  "header-oversize",
  "record-oversize",
  "file-oversize",
  "record-count",
  "duplicate-id",
  "missing-parent",
  "branch",
  "missing-reference",
  "timestamp",
  "inherited",
  "unknown-type",
  "assistant-shape",
  "assistant-error",
  "assistant-aborted",
  "assistant-pending",
  "assistant-deferred",
  "empty-provider",
  "long-model",
  "no-assistant",
])("fails closed for %s session data", async (scenario) => {
  const h = await readyFixture();
  const [session, selection, assistant] = structuredClone(h.entries);
  const header: typeof session & { extra?: string } = session;
  const last = {
    ...assistant,
    extra: undefined as unknown,
    message: { ...assistant.message, content: assistant.message.content as unknown[] },
    parentId: assistant.parentId as string | null,
  };
  const entries: Record<string, unknown>[] = [header, selection, last];
  let bytes: string | Buffer | undefined;
  const mutateEnvelope = new Map<string, () => void>([
    [
      "truncated",
      () => {
        bytes = entries.map((e) => JSON.stringify(e)).join("\n");
      },
    ],
    [
      "json",
      () => {
        bytes = "{invalid}\n";
      },
    ],
    [
      "utf-8",
      () => {
        bytes = Buffer.from([0xff, 10]);
      },
    ],
    [
      "bom",
      () => {
        bytes = `\uFEFF${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
      },
    ],
    [
      "deep",
      () => {
        let value: unknown = {};
        for (let i = 0; i < 25; i += 1) {
          value = { value };
        }
        last.extra = value;
      },
    ],
    [
      "header-version",
      () => {
        header.version = 2;
      },
    ],
    [
      "header-parent",
      () => {
        header.parentSession = "/foreign";
      },
    ],
    [
      "header-id",
      () => {
        header.id = h.context.sessionId;
      },
    ],
    [
      "header-oversize",
      () => {
        header.extra = "x".repeat(4096);
      },
    ],
    [
      "record-oversize",
      () => {
        last.message.content = [{ text: "x".repeat(64 * 1024), type: "text" }];
      },
    ],
    [
      "file-oversize",
      () => {
        bytes = `${"x".repeat(512 * 1024 + 1)}\n`;
      },
    ],
  ]);
  mutateEnvelope.get(scenario)?.();
  if (scenario === "record-count") {
    bytes = "{}\n".repeat(2049);
  }
  if (scenario === "duplicate-id") {
    last.id = selection.id;
  }
  if (scenario === "missing-parent") {
    last.parentId = "missing";
  }
  if (scenario === "branch") {
    last.parentId = null;
  }
  if (scenario === "missing-reference") {
    entries.push({
      id: "label",
      parentId: last.id,
      targetId: "missing",
      timestamp: last.timestamp,
      type: "label",
    });
  }
  if (scenario === "timestamp") {
    last.timestamp = new Date(h.complete.timestamp + 1).toISOString();
  }
  if (scenario === "inherited") {
    header.timestamp = "2000-01-01T00:00:00.000Z";
  }
  if (scenario === "unknown-type") {
    last.type = "unsupported";
  }
  if (scenario === "assistant-shape") {
    last.message.content = [null];
  }
  if (scenario.startsWith("assistant-") && scenario !== "assistant-shape") {
    entries.push({
      ...last,
      id: "latest",
      message: { ...last.message, stopReason: scenario.slice(10) },
      parentId: last.id,
    });
  }
  if (scenario === "empty-provider") {
    last.message.provider = " ";
  }
  if (scenario === "long-model") {
    last.message.model = "x".repeat(257);
  }
  if (scenario === "no-assistant") {
    entries.pop();
  }
  if (bytes === undefined) {
    bytes = `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
  }
  await writeFile(h.file, bytes);
  expect(await resolveModel(h)).toBeUndefined();
});
it("uses only the latest completed assistant, ignoring later selection, usage and responseModel", async () => {
  const h = await readyFixture();
  const [header, selection, assistant] = structuredClone(h.entries);
  const last = {
    ...assistant,
    message: { ...assistant.message, responseModel: "not-the-model-field" },
  };
  const entries: Record<string, unknown>[] = [header, selection, last];
  entries.push(
    {
      ...last,
      id: "latest",
      message: {
        ...last.message,
        model: "last-model",
        provider: "last-provider",
        stopReason: "toolUse",
      },
      parentId: last.id,
    },
    {
      id: "later-selection",
      modelId: "selected-model",
      parentId: "latest",
      provider: "selected-provider",
      timestamp: last.timestamp,
      type: "model_change",
    },
    {
      id: "usage",
      kind: "cache_warm",
      model: "usage-model",
      parentId: "later-selection",
      provider: "usage-provider",
      timestamp: last.timestamp,
      type: "usage",
      usage: last.message.usage,
    },
  );
  await h.save(`${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  expect(await resolveModel(h)).toMatchObject({ model: "last-model", provider: "last-provider" });
});
it.each([
  "disposal",
  "replacement",
  "context-header",
  "context-file",
  "abort",
  "conflicting-event",
])("rejects %s across an awaited context boundary", async (scenario) => {
  const h = await readyFixture();
  let release!: () => void;
  const waiting = (() => {
    const { promise, resolve: r } = Promise.withResolvers<void>();
    release = r;
    return promise;
  })();
  h.setContextRead(async () => {
    await waiting;
    return h.context;
  });
  const controller = new AbortController();
  const result = h.reader.resolve(h.target, controller.signal);
  if (scenario === "disposal") {
    h.reader.dispose();
  }
  if (scenario === "replacement") {
    h.replace();
  }
  if (scenario === "context-header") {
    h.context.sessionId = "foreign";
  }
  if (scenario === "context-file") {
    h.context.sessionFile = "/foreign";
  }
  if (scenario === "abort") {
    controller.abort();
  }
  if (scenario === "conflicting-event") {
    await h.emit("subagent:async-complete", { ...h.complete, success: false });
  }
  release();
  expect(await result).toBeUndefined();
});
it("keeps one operation gate occupied after logical timeout, including absence probes", async () => {
  const h = await readyFixture();
  let calls = 0;
  let release!: () => void;
  const waiting = (() => {
    const { promise, resolve: r } = Promise.withResolvers<void>();
    release = r;
    return promise;
  })();
  h.setContextRead(async () => {
    calls += 1;
    await waiting;
    return h.context;
  });
  expect(await resolveModel(h)).toBeUndefined();
  expect(await resolveModel(h)).toBeUndefined();
  const secondRoot = join(h.base, "parent", "44444444-4444-4444-8444-444444444444");
  const secondId = "33333333-3333-4333-8333-333333333333";
  await mkdir(secondRoot);
  await h.emit("subagent:async-started", {
    ...h.start,
    id: secondId,
    nestedRoute: { ...h.start.nestedRoute, rootRunId: "44444444-4444-4444-8444-444444444444" },
    sessionRoot: secondRoot,
  });
  expect(calls).toBe(1);
  release();
  await (() => {
    const { promise, resolve: r, reject } = Promise.withResolvers<unknown>();
    try {
      setTimeout(r, 10);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();
  h.setContextRead(() => Promise.try(() => h.context));
  expect(await resolveModel(h)).toMatchObject({ model: "child-actual" });
  const secondFile = join(secondRoot, "run-0", "session.jsonl");
  await mkdir(join(secondRoot, "run-0"));
  await writeFile(secondFile, `${h.entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  await h.emit("subagent:async-complete", {
    ...h.complete,
    results: [
      {
        ...(h.complete.results[0] ?? missingValue("Expected h.complete.results[0]")),
        sessionFile: secondFile,
        sessionPath: secondFile,
      },
    ],
    runId: secondId,
  });
  expect(h.ready).toEqual([asyncId]);
});
it("rechecks file stability after the final awaited runtime context check", async () => {
  const h = await readyFixture();
  let calls = 0;
  h.setContextRead(async () => {
    if ((calls += 1) === 2) {
      await writeFile(h.file, "changed\n");
    }
    return h.context;
  });
  expect(await resolveModel(h)).toBeUndefined();
});

it.each([
  "file-symlink",
  "directory-symlink",
  "hardlink",
  "world-writable-file",
  "world-writable-directory",
  "replaced-executor",
  "non-regular",
  "escape",
])("rejects %s filesystem routes", async (scenario) => {
  const h = await fixture();
  await h.emit(
    "subagent:async-started",
    scenario === "escape" ? { ...h.start, sessionRoot: `${h.root}/../${executorId}` } : h.start,
  );
  await h.save();
  const moved = join(h.base, "moved");
  if (scenario === "file-symlink") {
    await rename(h.file, moved);
    await symlink(moved, h.file);
  }
  if (scenario === "directory-symlink") {
    await rename(join(h.root, "run-0"), moved);
    await symlink(moved, join(h.root, "run-0"));
  }
  if (scenario === "hardlink") {
    await link(h.file, moved);
  }
  if (scenario === "world-writable-file") {
    await chmod(h.file, 0o666);
  }
  if (scenario === "world-writable-directory") {
    await chmod(h.root, 0o777);
  }
  if (scenario === "replaced-executor") {
    await rename(h.root, moved);
    await h.save();
  }
  if (scenario === "non-regular") {
    await rm(h.file);
    await mkdir(h.file);
  }
  await h.emit("subagent:async-complete", h.complete);
  expect(await resolveModel(h)).toBeUndefined();
});
it("accepts absence of the exact file when run-0 already exists", async () => {
  const h = await fixture();
  await mkdir(join(h.root, "run-0"));
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  expect(await resolveModel(h)).toMatchObject({ model: "child-actual" });
});
it("never rearms a rejected reused root even after its old file is removed", async () => {
  const h = await fixture(true);
  await h.emit("subagent:async-started", h.start);
  await rm(join(h.root, "run-0"), { recursive: true });
  const id = "33333333-3333-4333-8333-333333333333";
  await h.emit("subagent:async-started", { ...h.start, id });
  await h.save();
  await h.emit("subagent:async-complete", { ...h.complete, runId: id });
  expect(h.ready).toEqual([]);
});
it("saturates retained proof metadata without evicting or rearming routes", async () => {
  const h = await fixture();
  await Array.fromAsync(
    Array.from({ length: 63 }, (_, index) => index),
    async (i) => {
      const id = `${String(i).padStart(8, "0")}-4444-4444-8444-444444444444`;
      const root = join(
        h.base,
        "parent",
        `${String(i).padStart(8, "0")}-5555-4555-8555-555555555555`,
      );
      await mkdir(root, { recursive: true });
      await h.emit("subagent:async-started", {
        ...h.start,
        id,
        nestedRoute: {
          ...h.start.nestedRoute,
          rootRunId: `${String(i).padStart(8, "0")}-5555-4555-8555-555555555555`,
        },
        sessionRoot: root,
      });
    },
  );
  await h.emit("subagent:async-started", h.start);
  await h.save();
  await h.emit("subagent:async-complete", h.complete);
  expect(h.ready).toEqual([]);
  expect(await resolveModel(h)).toBeUndefined();
});

it.each(["unknown-completion", "foreign-duplicate", "saturated-reuse"])(
  "invalidates active reads on %s",
  async (scenario) => {
    const h = await readyFixture();
    if (scenario === "saturated-reuse") {
      await Array.fromAsync(
        Array.from({ length: 63 }, (_, index) => index),
        async (i) => {
          await h.emit("subagent:async-complete", {
            ...h.complete,
            results: [
              {
                ...(h.complete.results[0] ?? missingValue("Expected h.complete.results[0]")),
                sessionFile: "/other",
                sessionPath: "/other",
              },
            ],
            runId: `${String(i).padStart(8, "0")}-4444-4444-8444-444444444444`,
          });
        },
      );
    }
    let release!: () => void;
    const waiting = (() => {
      const { promise, resolve: r } = Promise.withResolvers<void>();
      release = r;
      return promise;
    })();
    h.setContextRead(async () => {
      await waiting;
      return h.context;
    });
    const read = resolveModel(h);
    if (scenario === "unknown-completion") {
      await h.emit("subagent:async-complete", {
        ...h.complete,
        runId: "33333333-3333-4333-8333-333333333333",
      });
    }
    if (scenario === "foreign-duplicate") {
      await h.emit("subagent:async-complete", { ...h.complete, sessionId: "/foreign" });
    }
    if (scenario === "saturated-reuse") {
      await h.emit("subagent:async-started", {
        ...h.start,
        id: "33333333-3333-4333-8333-333333333333",
      });
    }
    release();
    expect(await read).toBeUndefined();
  },
);

it.each([false, true])(
  "does not repair or rewrite the owned session when truncated=%s",
  async (truncated) => {
    const h = await readyFixture();
    if (truncated) {
      const bytes = await readFile(h.file);
      await writeFile(h.file, bytes.subarray(0, -1));
    }
    const before = await readFile(h.file);
    const metadata = await stat(h.file);
    const started = Date.now();
    const model = await resolveModel(h);
    if (truncated) {
      expect(model).toBeUndefined();
    } else {
      expect(model).toMatchObject({ model: "child-actual", provider: "child-provider" });
      expect((model ?? missingValue("Expected model")).capturedAt).toBeGreaterThanOrEqual(started);
      expect((model ?? missingValue("Expected model")).capturedAt).toBeLessThanOrEqual(Date.now());
    }
    expect(await readFile(h.file)).toEqual(before);
    expect(await stat(h.file)).toMatchObject({
      ctimeMs: metadata.ctimeMs,
      ino: metadata.ino,
      mtimeMs: metadata.mtimeMs,
      size: metadata.size,
    });
  },
);

it("does not rearm a root first seen in a missed-start completion after its file is deleted", async () => {
  const h = await fixture(true);
  await h.emit("subagent:async-complete", h.complete);
  await rm(join(h.root, "run-0"), { recursive: true });
  const id = "33333333-3333-4333-8333-333333333333";
  await h.emit("subagent:async-started", { ...h.start, id });
  await h.save();
  await h.emit("subagent:async-complete", { ...h.complete, runId: id });
  expect(h.ready).toEqual([]);
  expect(
    await h.reader.resolve({ ...h.target, asyncId: id }, new AbortController().signal),
  ).toBeUndefined();
});
