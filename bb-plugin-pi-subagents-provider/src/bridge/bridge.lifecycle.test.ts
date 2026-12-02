import { fail as missingValue } from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import nodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_closeAllForTests, experimental_scratchDirForTests } from "./bridge.js";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-lifecycle-",
    processLog: true,
  });
}, 90_000);

afterEach(async () => {
  await harness.teardown();
}, 90_000);

let nextId = 1000;

const resultProviderThreadId = function resultProviderThreadId(result: unknown): string {
  const { providerThreadId } = result as { providerThreadId?: unknown };
  expect(typeof providerThreadId).toBe("string");
  if (typeof providerThreadId !== "string") {
    throw new TypeError("missing providerThreadId");
  }
  return providerThreadId;
};

const providerThreadIdFor = function providerThreadIdFor(threadId: string): string {
  let identity: (typeof harness.messages)[number] | undefined;
  for (const message of harness.messages) {
    if (
      message.method === "thread/identity" &&
      (message.params as { threadId?: unknown }).threadId === threadId
    ) {
      identity = message;
    }
  }
  return resultProviderThreadId(identity?.params);
};

const expectEveryChildGone = async function expectEveryChildGone(
  expectedSpawns: number,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  const checkChildren = async function checkChildren(): Promise<void> {
    const log = harness.readProcessLog();
    const allExited =
      log.spawned.length >= expectedSpawns &&
      log.spawned.every((pid) => log.exited.includes(pid)) &&
      harness.runningChildPids().length === 0;
    if (allExited) {
      expect(log.spawned.length).toBe(expectedSpawns);
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `pi children still running: spawned ${JSON.stringify(log.spawned)}, exited ${JSON.stringify(log.exited)}, alive ${JSON.stringify(harness.runningChildPids())}`,
      );
    }
    await delay(25);
    await checkChildren();
  };
  await checkChildren();
};

const startThread = async function startThread(threadId: string): Promise<string> {
  const response = await harness.startThread(threadId, {
    dynamicTools: [
      {
        description: "A bb tool.",
        inputSchema: {
          properties: { value: { type: "string" } },
          type: "object",
        },
        name: "bb_probe",
      },
    ],
  });
  const providerThreadId = resultProviderThreadId(response.result);
  expect(providerThreadId).toMatch(/^pi_/u);
  expect(response.result).toMatchObject({ providerThreadId });
  return providerThreadId;
};

it("stop{release} ends the child after a local-file-only turn", async () => {
  const threadId = "thr_lc_release";
  const filePath = join(harness.workspaceDir, "notes.md");
  const providerThreadId = await startThread(threadId);
  const turn = await harness.request((nextId += 1), "turn/start", {
    clientRequestId: "creq_ab23456789",
    input: [
      {
        mimeType: "text/markdown",
        name: "notes.md",
        path: filePath,
        sizeBytes: 6,
        type: "localFile",
      },
    ],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId,
    threadId,
  });
  expect(turn.result).toEqual({ threadId });
  await harness.waitForTurnBoundary(threadId, 0);
  expect(
    harness
      .deltasOf(threadId)
      .some(
        (delta) =>
          delta.kind === "item.textDelta" &&
          String(delta.text).includes(`[Attached file "notes.md": ${filePath}]`),
      ),
  ).toBe(true);
  const stop = await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId,
    threadId,
  });
  expect(stop.result).toMatchObject({
    ok: true,
    providerCheckpointId: "leaf-1",
  });
  await expectEveryChildGone(1);
}, 90_000);

it("stop{interrupt} of a live run ends the child, and the turn settled before the result", async () => {
  await startThread("thr_lc_interrupt");
  await harness.request((nextId += 1), "turn/start", {
    clientRequestId: "creq_cd23456789",
    input: [{ mentions: [], text: "/hold", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: providerThreadIdFor("thr_lc_interrupt"),
    threadId: "thr_lc_interrupt",
  });
  const stop = await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: "turn-1",
    intent: "interrupt",
    providerThreadId: providerThreadIdFor("thr_lc_interrupt"),
    threadId: "thr_lc_interrupt",
  });
  expect(stop.result).toMatchObject({ ok: true });
  await expectEveryChildGone(1);
}, 90_000);

it("discard ends the child and removes the session file", async () => {
  await startThread("thr_lc_discard");
  const sessionFile = join(
    harness.workspaceDir,
    "sessions",
    `${providerThreadIdFor("thr_lc_discard")}.jsonl`,
  );
  expect(existsSync(sessionFile)).toBe(true);
  const discard = await harness.request((nextId += 1), "thread/discard", {
    providerThreadId: providerThreadIdFor("thr_lc_discard"),
    threadId: "thr_lc_discard",
  });
  expect(discard.result).toEqual({ ok: true });
  expect(existsSync(sessionFile)).toBe(false);
  await expectEveryChildGone(1);
}, 90_000);

it("a failed construction leaves no child", async () => {
  vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
  const response = await harness.request((nextId += 1), "thread/start", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    threadId: "thr_lc_failed",
  });
  expect(response.error).toMatchObject({
    message: expect.stringContaining("pi exited"),
  });
  const log = harness.readProcessLog();
  expect(log.spawned).toHaveLength(1);
  await expectEveryChildGone(1);
}, 90_000);

it("the fork helper child exits once the fork is done", async () => {
  const sessionDir = join(harness.workspaceDir, "sessions");
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const source = SessionManager.create(harness.workspaceDir, sessionDir);
  source.appendMessage({ content: "first", role: "user", timestamp: 1 });
  source.appendMessage({
    api: "openai-responses",
    content: [{ text: "ready", type: "text" }],
    model: "fake-model",
    provider: "fake-provider",
    role: "assistant",
    stopReason: "stop",
    timestamp: 2,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
  });
  const sourceFile = source.getSessionFile() ?? missingValue("Expected source.getSessionFile()");
  const sourceBefore = readFileSync(sourceFile, "utf-8");
  mkdirSync(sessionDir, { recursive: true });
  copyFileSync(sourceFile, join(sessionDir, "thr_lc_src.jsonl"));
  const forkResponse = await harness.request((nextId += 1), "thread/fork", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    sourceProviderThreadId: "thr_lc_src",
    threadId: "thr_lc_fork",
  });
  expect(forkResponse.result).toMatchObject({
    providerThreadId: "thr_lc_fork",
  });
  expect(readFileSync(join(sessionDir, "thr_lc_src.jsonl"), "utf-8")).toBe(sourceBefore);
  expect(existsSync(join(sessionDir, "thr_lc_fork.jsonl"))).toBe(true);
  await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: "thr_lc_fork",
    threadId: "thr_lc_fork",
  });
  await expectEveryChildGone(2);
}, 90_000);

const scratchFiles = function scratchFiles(): string[] {
  return readdirSync(experimental_scratchDirForTests())
    .filter((name) => name !== "bb-pi-extension.mjs")
    .toSorted();
};

const expectScratchFilesGone = async function expectScratchFilesGone(): Promise<void> {
  const deadline = Date.now() + 10_000;
  const checkScratch = async function checkScratch(): Promise<void> {
    if (scratchFiles().length === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`scratch files left behind: ${scratchFiles().join(", ")}`);
    }
    await delay(25);
    await checkScratch();
  };
  await checkScratch();
};

it("start_after_release_selects_fresh_pi_session", async () => {
  const threadId = "thr_lc_start_fresh";
  const sentinel = "legacy session sentinel";
  const first = await harness.startThread(threadId);
  const oldProviderThreadId = resultProviderThreadId(first.result);
  const oldSessionFile = join(harness.sessionDir, `${oldProviderThreadId}.jsonl`);
  expect(existsSync(oldSessionFile)).toBe(true);

  const released = await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: oldProviderThreadId,
    threadId,
  });
  expect(released.result).toMatchObject({ ok: true });
  await expectEveryChildGone(1);
  await expectScratchFilesGone();

  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const session = SessionManager.open(oldSessionFile, harness.sessionDir, harness.workspaceDir);
  session.appendMessage({ content: sentinel, role: "user", timestamp: 3 });
  const reopened = SessionManager.open(oldSessionFile, harness.sessionDir, harness.workspaceDir);
  expect(reopened.getEntries().some((entry) => JSON.stringify(entry).includes(sentinel))).toBe(
    true,
  );
  const oldBytes = readFileSync(oldSessionFile, "utf-8");

  const second = await harness.startThread(threadId, {
    options: { ...FULL_PERMISSION_OPTIONS, instructions: "fresh instructions" },
  });
  const newProviderThreadId = resultProviderThreadId(second.result);
  expect(newProviderThreadId).not.toBe(oldProviderThreadId);
  expect(oldProviderThreadId).toMatch(
    /^pi_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(newProviderThreadId).toMatch(
    /^pi_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(readFileSync(oldSessionFile, "utf-8")).toBe(oldBytes);
  const freshSessionFile = join(harness.sessionDir, `${newProviderThreadId}.jsonl`);
  expect(freshSessionFile).not.toBe(oldSessionFile);
  expect(existsSync(freshSessionFile)).toBe(true);
  const freshSession = SessionManager.open(
    freshSessionFile,
    harness.sessionDir,
    harness.workspaceDir,
  );
  const freshContext = freshSession.buildSessionContext();
  expect(freshContext.messages).toEqual([]);
  const identities = harness.messages
    .filter((message) => message.method === "thread/identity")
    .map((message) => message.params as { threadId?: unknown; providerThreadId?: unknown })
    .filter((params) => params.threadId === threadId);
  expect(identities).toHaveLength(2);
  expect(identities.map((params) => params.providerThreadId)).toEqual([
    oldProviderThreadId,
    newProviderThreadId,
  ]);
  await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: newProviderThreadId,
    threadId,
  });
  await expectEveryChildGone(2);
  await expectScratchFilesGone();
}, 90_000);

it("release_resume_preserves_pi_session_and_replaces_configuration", async () => {
  const threadId = "thr_lc_facet_switch";
  const oldInstructions = "planner instructions: only plan the work";
  const newInstructions = "orchestrator instructions: implement the approved plan";
  const oldTool = {
    description: "Only available to the planner facet.",
    inputSchema: { properties: { plan: { type: "string" } }, type: "object" },
    name: "planner_only_tool",
  };
  const newTool = {
    description: "Only available to the orchestrator facet.",
    inputSchema: { properties: { task: { type: "string" } }, type: "object" },
    name: "orchestrator_only_tool",
  };

  const started = await harness.startThread(threadId, {
    dynamicTools: [oldTool],
    options: { ...FULL_PERMISSION_OPTIONS, instructions: oldInstructions },
  });
  const providerThreadId = resultProviderThreadId(started.result);
  expect(providerThreadId).toMatch(/^pi_/u);
  const sessionFile = join(harness.sessionDir, `${providerThreadId}.jsonl`);
  expect(existsSync(sessionFile)).toBe(true);
  const initialHeader = JSON.parse(
    readFileSync(sessionFile, "utf-8").split("\n", 1)[0] ??
      missingValue("Expected a non-null value"),
  );
  const initialFiles = scratchFiles();
  expect(initialFiles).toHaveLength(2);
  expect(
    readFileSync(
      join(
        experimental_scratchDirForTests(),
        initialFiles.find((name) => name.endsWith(".md")) ??
          missingValue("Expected a non-null value"),
      ),
      "utf-8",
    ),
  ).toContain(oldInstructions);
  expect(
    JSON.parse(
      readFileSync(
        join(
          experimental_scratchDirForTests(),
          initialFiles.find((name) => name.endsWith(".json")) ??
            missingValue("Expected a non-null value"),
        ),
        "utf-8",
      ),
    ).map((tool: { name: string }) => tool.name),
  ).toContain(oldTool.name);

  const turn = await harness.request((nextId += 1), "turn/start", {
    clientRequestId: "creq_facet23456",
    input: [{ mentions: [], text: "plan this change", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId,
    threadId,
  });
  expect(turn.error).toBeUndefined();
  await harness.waitForTurnBoundary(threadId);
  const released = await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId,
    threadId,
  });
  expect(released.result).toMatchObject({ ok: true });
  await expectEveryChildGone(1);
  await expectScratchFilesGone();
  expect(existsSync(sessionFile)).toBe(true);
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const sentinel = "facet switch persisted sentinel";
  const seeded = SessionManager.open(sessionFile, harness.sessionDir, harness.workspaceDir);
  seeded.appendMessage({ content: sentinel, role: "user", timestamp: 10 });
  const independentlySeeded = SessionManager.open(
    sessionFile,
    harness.sessionDir,
    harness.workspaceDir,
  );
  expect(JSON.stringify(independentlySeeded.buildSessionContext().messages)).toContain(sentinel);

  const resumed = await harness.request((nextId += 1), "thread/resume", {
    cwd: harness.workspaceDir,
    dynamicTools: [newTool],
    instructionMode: "append",
    options: { ...FULL_PERMISSION_OPTIONS, instructions: newInstructions },
    providerThreadId,
    threadId,
  });
  expect(resumed.result).toMatchObject({ providerThreadId });
  expect(existsSync(sessionFile)).toBe(true);
  const resumedBytes = readFileSync(sessionFile, "utf-8");
  const resumedHeader = JSON.parse(
    resumedBytes.split("\n", 1)[0] ?? missingValue("Expected a non-null value"),
  );
  expect(resumedHeader).toEqual(initialHeader);
  const independentlyResumed = SessionManager.open(
    sessionFile,
    harness.sessionDir,
    harness.workspaceDir,
  );
  expect(JSON.stringify(independentlyResumed.buildSessionContext().messages)).toContain(sentinel);
  const resumedFiles = scratchFiles();
  expect(resumedFiles).toHaveLength(2);
  const resumedPrompt = readFileSync(
    join(
      experimental_scratchDirForTests(),
      resumedFiles.find((name) => name.endsWith(".md")) ??
        missingValue("Expected a non-null value"),
    ),
    "utf-8",
  );
  const resumedTools = JSON.parse(
    readFileSync(
      join(
        experimental_scratchDirForTests(),
        resumedFiles.find((name) => name.endsWith(".json")) ??
          missingValue("Expected a non-null value"),
      ),
      "utf-8",
    ),
  );
  expect(resumedPrompt).toContain(newInstructions);
  expect(resumedPrompt).not.toContain(oldInstructions);
  expect(resumedTools.map((tool: { name: string }) => tool.name)).toContain(newTool.name);
  expect(resumedTools.map((tool: { name: string }) => tool.name)).not.toContain(oldTool.name);

  const resumedTurn = await harness.request((nextId += 1), "turn/start", {
    clientRequestId: "creq_facet34567",
    input: [{ mentions: [], text: "implement the change", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId,
    threadId,
  });
  expect(resumedTurn.error).toBeUndefined();
  await harness.waitForTurnBoundary(threadId);
  await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId,
    threadId,
  });
  await expectEveryChildGone(2);
  await expectScratchFilesGone();
}, 90_000);

it("resume_legacy_pi_session", async () => {
  const threadId = "thr_lc_legacy_resume";
  const legacyProviderThreadId = "thr_lc_legacy_file";
  const sentinel = "legacy resume sentinel";
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const source = SessionManager.create(harness.workspaceDir, harness.sessionDir);
  source.appendMessage({ content: sentinel, role: "user", timestamp: 1 });
  source.appendMessage({
    api: "openai-responses",
    content: [{ text: "legacy answer", type: "text" }],
    model: "fake-model",
    provider: "fake-provider",
    role: "assistant",
    stopReason: "stop",
    timestamp: 2,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
  });
  const legacyFile = join(harness.sessionDir, `${legacyProviderThreadId}.jsonl`);
  copyFileSync(
    source.getSessionFile() ?? missingValue("Expected source.getSessionFile()"),
    legacyFile,
  );
  const before = readFileSync(legacyFile, "utf-8");
  const reopened = SessionManager.open(legacyFile, harness.sessionDir, harness.workspaceDir);
  expect(JSON.stringify(reopened.buildSessionContext().messages)).toContain(sentinel);

  const resumed = await harness.request((nextId += 1), "thread/resume", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: legacyProviderThreadId,
    threadId,
  });
  expect(resumed.result).toMatchObject({
    providerThreadId: legacyProviderThreadId,
  });
  const after = readFileSync(legacyFile, "utf-8");
  expect(after).toBe(before);
  expect(
    JSON.parse(after.split("\n", 1)[0] ?? missingValue('Expected after.split("\\n", 1)[0]')),
  ).toEqual(
    JSON.parse(before.split("\n", 1)[0] ?? missingValue('Expected before.split("\\n", 1)[0]')),
  );
  expect(after).toContain(sentinel);
  const afterReopen = SessionManager.open(legacyFile, harness.sessionDir, harness.workspaceDir);
  expect(JSON.stringify(afterReopen.buildSessionContext().messages)).toContain(sentinel);
  const identity = harness.messages.find(
    (message) =>
      message.method === "thread/identity" &&
      (message.params as { threadId?: unknown }).threadId === threadId,
  );
  expect(identity?.params).toMatchObject({
    providerThreadId: legacyProviderThreadId,
    threadId,
  });
  await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: legacyProviderThreadId,
    threadId,
  });
  await expectEveryChildGone(1);
}, 90_000);

it("a child's tool and prompt files go with the child after release and failed construction", async () => {
  await harness.startThread("thr_lc_scratch", {
    dynamicTools: [
      {
        description: "A bb tool.",
        inputSchema: { type: "object" },
        name: "bb_probe",
      },
    ],
    options: { ...FULL_PERMISSION_OPTIONS, instructions: "be brief" },
  });
  expect(scratchFiles()).toEqual([
    expect.stringMatching(/^pi-append-.*\.md$/u),
    expect.stringMatching(/^pi-tools-.*\.json$/u),
  ]);
  await harness.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: providerThreadIdFor("thr_lc_scratch"),
    threadId: "thr_lc_scratch",
  });
  await expectEveryChildGone(1);
  await expectScratchFilesGone();

  vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
  const failed = await harness.request((nextId += 1), "thread/start", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: { ...FULL_PERMISSION_OPTIONS, instructions: "be brief" },
    threadId: "thr_lc_scratch_failed",
  });
  expect(failed.error).toMatchObject({
    message: expect.stringContaining("pi exited"),
  });
  const log = harness.readProcessLog();
  expect(log.spawned).toHaveLength(2);
  await expectEveryChildGone(2);
  await expectScratchFilesGone();
}, 60_000);

it("closing the catalog waits for its child to exit", async () => {
  const models = await harness.request((nextId += 1), "model/list", {
    cwd: harness.workspaceDir,
  });
  expect(models.result).toMatchObject({ models: expect.any(Array) });
  await experimental_closeAllForTests();
  const log = harness.readProcessLog();
  expect(log.spawned).toHaveLength(1);
  expect(log.exited).toContain(log.spawned[0]);
  expect(harness.runningChildPids()).toEqual([]);
}, 90_000);

it("a child that ignores EOF and SIGTERM is SIGKILLed", async () => {
  vi.stubEnv("FAKE_PI_HANG_ON_CLOSE", "1");
  await startThread("thr_lc_kill");
  const { spawned } = harness.readProcessLog();
  const pid = spawned[0] ?? missingValue("Expected spawned[0]");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    nextId += 1;
    const stopId = nextId;
    const stopping = harness.request(stopId, "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId: providerThreadIdFor("thr_lc_kill"),
      threadId: "thr_lc_kill",
    });
    await expect
      .poll(() => harness.messages.find((message) => message.id === stopId), {
        timeout: 60_000,
      })
      .toMatchObject({ result: { ok: true } });
    await vi.advanceTimersByTimeAsync(10);
    const result2 = await stopping;
    expect(result2.result).toMatchObject({ ok: true });
    expect(harness.runningChildPids()).toContain(pid);
    await vi.advanceTimersByTimeAsync(8000);
    await expect.poll(() => harness.runningChildPids(), { timeout: 15_000 }).not.toContain(pid);
  } finally {
    await vi.advanceTimersByTimeAsync(8000);
    vi.useRealTimers();
  }
}, 90_000);
