import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { COLLECTOR_ENTRY } from "./collector-entry.js";
import { usageRecordSchema, confirmationSchema } from "./usage-record.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
const assistantMessage = (cost?: number) => ({
  content: "conversation-secret",
  model: "gpt-5",
  provider: "openai-codex",
  role: "assistant",
  timestamp: 1_234_567_890_000,
  toolArgs: "tool-credential-secret",
  usage: {
    cacheRead: 2,
    cacheWrite: 1,
    input: 3,
    output: 4,
    reasoning: 2,
    totalTokens: 10,
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  },
});
const fixture = async function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(1_234_567_890_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "bbp18-writer-")));
  roots.push(root);
  await mkdir(join(root, "history"));
  await mkdir(join(root, "workspace"));
  await writeFile(
    join(root, "history/collector-control-v1.json"),
    '{"protocol":2,"revision":"00000000-0000-4000-8000-000000000001","enabled":true}',
  );
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const module = await import(
    /* @vite-ignore */
    `data:text/javascript,${encodeURIComponent(`export default ${COLLECTOR_ENTRY}`)}`
  );
  module.default(
    { on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) },
    { dataDir: root, protocol: 2 },
  );
  let leaf: string | null = null;
  let entryReads = 0;
  const entries = new Map<string, unknown>();
  const ctx = {
    cwd: join(root, "workspace"),
    sessionManager: {
      getEntry: (id: string) => {
        entryReads += 1;
        return entries.get(id);
      },
      getLeafId: () => leaf,
      getSessionFile: () => "/bounded/provider.jsonl",
      getSessionId: () => "synthetic-session",
    },
  };
  const persist = (message: unknown, id: string) => {
    entries.set(id, { id, message, parentId: leaf, type: "message" });
    leaf = id;
  };
  return {
    ctx,
    handlers,
    log: join(root, "history/events-v1-2009-02-13.jsonl"),
    message: assistantMessage,
    persist,
    reads: () => entryReads,
    root,
  };
};
it.each(["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"])(
  "preserves %s usage with captured or missing money",
  async (model) => {
    const f = await fixture();
    const send = async (cost: number | undefined) => {
      const message = { ...f.message(cost), model };
      await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
    };
    await send(0.125);
    await send(undefined);
    await requireFixtureValue(f.handlers.get("session_shutdown"))({}, f.ctx);
    const contents = await readFile(f.log, "utf-8");
    const records = contents
      .trim()
      .split("\n")
      .map((line) => usageRecordSchema.parse(JSON.parse(line)));
    expect(
      records.map(({ model: modelId, totalTokens, capturedCost }) => ({
        capturedCost,
        model: modelId,
        totalTokens,
      })),
    ).toEqual([
      { capturedCost: 0.125, model, totalTokens: 10 },
      { capturedCost: null, model, totalTokens: 10 },
    ]);
  },
);
it("serializes actual compact writes, validates metadata, preserves original price/time, confirms only object identity and drains on shutdown", async () => {
  const f = await fixture();
  const messages = [f.message(0.125), f.message(0), f.message()];
  const prior = process.env.BB_THREAD_ID;
  process.env.BB_THREAD_ID = "thr_claim";
  try {
    for (const [i, message] of messages.entries()) {
      requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
      f.persist(message, `entry-${i}`);
    }
    await requireFixtureValue(f.handlers.get("session_shutdown"))({}, f.ctx);
  } finally {
    if (prior === undefined) {
      delete process.env.BB_THREAD_ID;
    } else {
      process.env.BB_THREAD_ID = prior;
    }
  }
  const text = await readFile(f.log, "utf-8");
  const records = text
    .trim()
    .split("\n")
    .map((line) => usageRecordSchema.parse(JSON.parse(line)));
  expect(records).toHaveLength(3);
  expect(new Set(records.map((r) => r.eventId)).size).toBe(3);
  expect(records.map((r) => r.capturedCost)).toEqual([0.125, null, null]);
  expect(records[0]).toMatchObject({
    claimedThreadId: "thr_claim",
    occurredAt: "2009-02-13T23:31:30.000Z",
    providerSessionKey: "provider.jsonl",
    reasoningTokens: 2,
    totalTokens: 10,
    workspace: f.ctx.cwd,
  });
  const contents = await readFile(
    join(f.root, "history/confirmations-v1-2009-02-13.jsonl"),
    "utf-8",
  );
  const confirmations = contents
    .trim()
    .split("\n")
    .map((line) => confirmationSchema.parse(JSON.parse(line)));
  expect(confirmations).toHaveLength(3);
  expect(f.reads()).toBeLessThanOrEqual(128);
  expect(text + JSON.stringify(confirmations)).not.toContain("secret");
});
it("ignores non-Codex and invalid fields, paused or incompatible controls; no raw exception reaches diagnostics", async () => {
  const f = await fixture();
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  const invalidMessages = [
    { ...f.message(), provider: "anthropic" },
    { ...f.message(), model: "" },
    { ...f.message(), timestamp: Number.NaN },
    { ...f.message(), usage: { ...f.message().usage, input: -1 } },
  ];
  const sendInvalid = async (index: number): Promise<void> => {
    const message = invalidMessages[index];
    if (!message) {
      return;
    }
    await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
    await sendInvalid(index + 1);
  };
  await sendInvalid(0);
  await expect(readFile(f.log)).rejects.toThrow();
  await writeFile(
    join(f.root, "history/collector-control-v1.json"),
    '{"protocol":2,"revision":"00000000-0000-4000-8000-000000000001","enabled":false}',
  );
  await requireFixtureValue(f.handlers.get("message_end"))({ message: f.message() }, f.ctx);
  await expect(readFile(f.log)).rejects.toThrow();
  await writeFile(join(f.root, "history/collector-control-v1.json"), "private-error-secret");
  await requireFixtureValue(f.handlers.get("message_end"))({ message: f.message() }, f.ctx);
  expect(diagnostic.mock.calls.flat()).toEqual(["[bb-codex-usage] Collector work incomplete"]);
});
it("bounds confirmation traversal, does not match equal message values, and resolves workspace aliases", async () => {
  const f = await fixture();
  await symlink(f.ctx.cwd, join(f.root, "alias"));
  f.ctx.cwd = join(f.root, "alias");
  const message = f.message();
  await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
  f.persist({ ...message }, "not-same-object");
  await requireFixtureValue(f.handlers.get("agent_end"))({}, f.ctx);
  expect(f.reads()).toBe(1);
  await expect(
    readFile(join(f.root, "history/confirmations-v1-2009-02-13.jsonl")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const readsBeforeBoundedScan = f.reads();
  for (let i = 0; i < 200; i += 1) {
    f.persist({}, `ancestor-${i}`);
  }
  await requireFixtureValue(f.handlers.get("agent_end"))({}, f.ctx);
  expect(f.reads() - readsBeforeBoundedScan).toBe(128);
  await expect(
    readFile(join(f.root, "history/confirmations-v1-2009-02-13.jsonl")),
  ).rejects.toThrow();
  const contents = await readFile(f.log, "utf-8");
  expect(JSON.parse(contents.trim()).workspace).toBe(join(f.root, "workspace"));
});
it("captures assistant response IDs without subscribing to obsolete legacy tier events", async () => {
  const f = await fixture();
  expect(f.handlers.has("provider_stream_event")).toBe(false);
  const message = {
    ...f.message(0.03),
    content: "synthetic-secret-body",
    responseId: "resp_match",
    service_tier: "priority",
  };
  await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
  f.persist(message, "entry-match");
  await requireFixtureValue(f.handlers.get("message_end"))(
    { message: { ...f.message(), responseId: "resp_missing" } },
    f.ctx,
  );
  await requireFixtureValue(f.handlers.get("session_shutdown"))({}, f.ctx);
  const body = await readFile(f.log, "utf-8");
  const records = body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records[0]).toMatchObject({
    metadata: { responseId: "resp_match" },
    usage: { capturedCost: 0.03, totalTokens: 10 },
    version: 2,
  });
  expect(records[0].metadata).toEqual({ responseId: "resp_match" });
  expect(body).not.toMatch(/serviceTier|service_tier/u);
  expect(records[1].metadata).toEqual({ responseId: "resp_missing" });
  expect(body).not.toContain("secret");
});
