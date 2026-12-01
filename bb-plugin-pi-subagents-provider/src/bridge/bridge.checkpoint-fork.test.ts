import { fail as missingValue } from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

let harness: FakePiBridgeHarness;
let sessionDir: string;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-checkpoint-fork-",
  });
  ({ sessionDir } = harness);
  mkdirSync(sessionDir, { recursive: true });
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

const assistant = function assistant(text: string, timestamp: number) {
  return {
    api: "openai-responses",
    content: [{ text, type: "text" as const }],
    model: "fake-model",
    provider: "fake-provider",
    role: "assistant" as const,
    stopReason: "stop" as const,
    timestamp,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
  };
};

it("branches the source session at the checkpoint and leaves the source untouched", async () => {
  const source = SessionManager.create(harness.workspaceDir, sessionDir);
  source.appendMessage({
    content: "first question",
    role: "user",
    timestamp: 1,
  });
  const checkpointId = source.appendMessage(assistant("first answer", 2));
  source.appendMessage({
    content: "second question",
    role: "user",
    timestamp: 3,
  });
  source.appendMessage(assistant("second answer", 4));
  const sourceFile = join(sessionDir, "thr_ckpt_src.jsonl");
  copyFileSync(
    source.getSessionFile() ?? missingValue("Expected source.getSessionFile()"),
    sourceFile,
  );
  const sourceBefore = readFileSync(sourceFile, "utf-8");

  const fork = await harness.request(1, "thread/fork", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    sourceProviderCheckpointId: checkpointId,
    sourceProviderThreadId: "thr_ckpt_src",
    threadId: "thr_ckpt_fork",
  });
  expect(fork.result).toMatchObject({
    providerThreadId: "thr_ckpt_fork",
    sessionRestorable: true,
  });

  const forkFile = join(sessionDir, "thr_ckpt_fork.jsonl");
  expect(existsSync(forkFile)).toBe(true);
  const forked = SessionManager.open(forkFile, sessionDir, harness.workspaceDir);
  const texts = forked
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => {
      const { message } = entry as { message: { role: string; content: unknown } };
      return `${message.role}:${typeof message.content === "string" ? message.content : (message.content as { text: string }[]).map((c) => c.text).join("")}`;
    });
  expect(texts).toEqual(["user:first question", "assistant:first answer"]);
  expect(forked.getLeafId()).toBe(checkpointId);
  expect(readFileSync(sourceFile, "utf-8")).toBe(sourceBefore);
}, 30_000);

it("refuses a fork whose source session is missing", async () => {
  const fork = await harness.request(1, "thread/fork", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    sourceProviderThreadId: "thr_never_existed",
    threadId: "thr_ckpt_missing",
  });
  expect(fork.error).toMatchObject({
    message: expect.stringContaining("source pi session file not found"),
  });
}, 30_000);
