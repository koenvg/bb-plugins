import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

const OPTIONS = {
  ...FULL_PERMISSION_OPTIONS,
  model: "fake-provider/fake-mini",
  reasoningLevel: "high",
};

const SETTINGS_PROCESS_TEST_TIMEOUT_MS = 60_000;

let harness: FakePiBridgeHarness;
let commandLogPath: string;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-settings-",
  });
  commandLogPath = join(harness.workspaceDir, "commands.log");
  vi.stubEnv("FAKE_PI_COMMAND_LOG", commandLogPath);
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

const commandsSent = function commandsSent(): string[] {
  return existsSync(commandLogPath)
    ? readFileSync(commandLogPath, "utf-8").split("\n").filter(Boolean)
    : [];
};

it(
  "pins model and thinking at spawn and never sends set_model or set_thinking_level",
  async () => {
    const threadId = "thr_settings";
    const start = await harness.request(1, "thread/start", {
      cwd: harness.workspaceDir,
      instructionMode: "append",
      options: OPTIONS,
      threadId,
    });
    const { providerThreadId } = start.result as { providerThreadId?: unknown };
    expect(typeof providerThreadId).toBe("string");
    if (typeof providerThreadId !== "string") {
      throw new TypeError("missing providerThreadId");
    }
    expect(providerThreadId).toMatch(/^pi_/u);
    await harness.request(2, "turn/start", {
      clientRequestId: "creq_ab23456789",
      input: [{ mentions: [], text: "hello", type: "text" }],
      options: OPTIONS,
      providerThreadId,
      threadId,
    });
    let seen = await harness.waitForTurnBoundary(threadId, 0);
    await harness.request(3, "turn/start", {
      clientRequestId: "creq_cd23456789",
      input: [{ mentions: [], text: "again", type: "text" }],
      options: {
        ...OPTIONS,
        model: "fake-provider/fake-model",
        reasoningLevel: "low",
      },
      providerThreadId,
      threadId,
    });
    seen = await harness.waitForTurnBoundary(threadId, seen);
    await harness.request(4, "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId,
      threadId,
    });
    const resume = await harness.request(5, "thread/resume", {
      cwd: harness.workspaceDir,
      instructionMode: "append",
      options: { ...OPTIONS, model: "fake-provider/fake-model" },
      providerThreadId,
      threadId,
    });
    expect(resume.result).toMatchObject({ providerThreadId });
    const fork = await harness.request(6, "thread/fork", {
      cwd: harness.workspaceDir,
      instructionMode: "append",
      options: OPTIONS,
      sourceProviderThreadId: providerThreadId,
      threadId: "thr_settings_fork",
    });
    void fork;

    const sent = commandsSent();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((c) => c === "set_model" || c === "set_thinking_level")).toEqual([]);
    const contextWindows = harness.messages
      .filter((m) => m.method === "thread/delta")
      .flatMap((m) => (m.params as { deltas: { kind: string; size?: number }[] }).deltas)
      .filter((d) => d.kind === "contextWindow")
      .map((d) => d.size);
    expect(contextWindows[0]).toBe(32_000);
    expect(contextWindows.at(-1)).toBe(200_000);
  },
  SETTINGS_PROCESS_TEST_TIMEOUT_MS,
);
