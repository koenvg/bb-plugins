import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { COLLECTOR_ENTRY } from "./collector-entry.js";
import { usageRecordSchema, confirmationSchema } from "./usage-record.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const assistantMessage = (cost?: number) => ({
  role: "assistant",
  provider: "openai-codex",
  model: "gpt-5",
  timestamp: 1234567890000,
  usage: {
    input: 3,
    output: 4,
    cacheRead: 2,
    cacheWrite: 1,
    reasoning: 2,
    totalTokens: 10,
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  },
  content: "conversation-secret",
  toolArgs: "tool-credential-secret",
});

const fixture = async function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(1234567890000);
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
      getSessionId: () => "synthetic-session",
      getSessionFile: () => "/bounded/provider.jsonl",
      getLeafId: () => leaf,
      getEntry: (id: string) => {
        entryReads += 1;
        return entries.get(id);
      },
    },
  };
  const persist = (message: unknown, id: string) => {
    entries.set(id, { type: "message", id, parentId: leaf, message });
    leaf = id;
  };
  return {
    root,
    ctx,
    persist,
    message: assistantMessage,
    handlers,
    reads: () => entryReads,
    log: join(root, "history/events-v1-2009-02-13.jsonl"),
  };
};
it.each(["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"])(
  "preserves %s usage with captured or missing money",
  async (model) => {
    const f = await fixture();
    for (const cost of [0.125, undefined]) {
      const message = { ...f.message(cost), model };
      await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
    }
    await requireFixtureValue(f.handlers.get("session_shutdown"))({}, f.ctx);
    const records = (await readFile(f.log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => usageRecordSchema.parse(JSON.parse(line)));
    expect(
      records.map(({ model, totalTokens, capturedCost }) => ({ model, totalTokens, capturedCost })),
    ).toEqual([
      { model, totalTokens: 10, capturedCost: 0.125 },
      { model, totalTokens: 10, capturedCost: null },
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
  const text = await readFile(f.log, "utf8");
  const records = text
    .trim()
    .split("\n")
    .map((line) => usageRecordSchema.parse(JSON.parse(line)));
  expect(records).toHaveLength(3);
  expect(new Set(records.map((r) => r.eventId)).size).toBe(3);
  expect(records.map((r) => r.capturedCost)).toEqual([0.125, null, null]);
  expect(records[0]).toMatchObject({
    occurredAt: "2009-02-13T23:31:30.000Z",
    workspace: f.ctx.cwd,
    providerSessionKey: "provider.jsonl",
    claimedThreadId: "thr_claim",
    reasoningTokens: 2,
    totalTokens: 10,
  });
  const confirmations = (
    await readFile(join(f.root, "history/confirmations-v1-2009-02-13.jsonl"), "utf8")
  )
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
  for (const message of [
    { ...f.message(), provider: "anthropic" },
    { ...f.message(), model: "" },
    { ...f.message(), timestamp: NaN },
    { ...f.message(), usage: { ...f.message().usage, input: -1 } },
  ]) {
    await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
  }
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
  expect(JSON.parse((await readFile(f.log, "utf8")).trim()).workspace).toBe(
    join(f.root, "workspace"),
  );
});

it("captures assistant response IDs without subscribing to obsolete legacy tier events", async () => {
  const f = await fixture();
  expect(f.handlers.has("provider_stream_event")).toBe(false);
  const message = {
    ...f.message(0.03),
    responseId: "resp_match",
    service_tier: "priority",
    content: "synthetic-secret-body",
  };
  await requireFixtureValue(f.handlers.get("message_end"))({ message }, f.ctx);
  f.persist(message, "entry-match");
  await requireFixtureValue(f.handlers.get("message_end"))(
    { message: { ...f.message(), responseId: "resp_missing" } },
    f.ctx,
  );
  await requireFixtureValue(f.handlers.get("session_shutdown"))({}, f.ctx);
  const body = await readFile(f.log, "utf8");
  const records = body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records[0]).toMatchObject({
    version: 2,
    usage: { capturedCost: 0.03, totalTokens: 10 },
    metadata: { responseId: "resp_match" },
  });
  expect(records[0].metadata).toEqual({ responseId: "resp_match" });
  expect(body).not.toMatch(/serviceTier|service_tier/);
  expect(records[1].metadata).toEqual({ responseId: "resp_missing" });
  expect(body).not.toContain("secret");
});
