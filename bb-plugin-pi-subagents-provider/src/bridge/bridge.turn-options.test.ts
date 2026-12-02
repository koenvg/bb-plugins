import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  BridgeJsonRpcObject,
  BridgeJsonRpcOutputMessage,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = path;

const TURN_OPTIONS_TEST_TIMEOUT_MS = 60_000;

const MINI = {
  ...FULL_PERMISSION_OPTIONS,
  model: "fake-provider/fake-mini",
  reasoningLevel: "medium",
};
const FULL_MODEL = { ...MINI, model: "fake-provider/fake-model" };

const sessionReplacedParamsSchema = z.object({
  contextLost: z.boolean(),
  providerThreadId: z.string().nullable(),
  reason: z.string(),
  threadId: z.string(),
});

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-turn-options-",
  });
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

const sessionReplacements = function sessionReplacements(
  threadId: string,
): z.infer<typeof sessionReplacedParamsSchema>[] {
  return harness.messages
    .filter((message) => message.method === "session/replaced")
    .map((message) => sessionReplacedParamsSchema.parse(message.params))
    .filter((params) => params.threadId === threadId);
};

const contextWindowSizes = function contextWindowSizes(threadId: string): number[] {
  return harness
    .deltasOf(threadId)
    .filter((delta) => delta.kind === "contextWindow")
    .map((delta) => delta.size)
    .filter((size): size is number => typeof size === "number");
};

const providerThreadIdFor = function providerThreadIdFor(threadId: string): string {
  const identity = [...harness.messages]
    .toReversed()
    .find(
      (message) =>
        message.method === "thread/identity" &&
        (message.params as { threadId?: unknown }).threadId === threadId,
    );
  const providerThreadId = (identity?.params as { providerThreadId?: unknown } | undefined)
    ?.providerThreadId;
  expect(typeof providerThreadId).toBe("string");
  if (typeof providerThreadId !== "string") {
    throw new TypeError("missing provider thread identity");
  }
  return providerThreadId;
};

const turnStart = function turnStart(
  id: number,
  threadId: string,
  text: string,
  options: BridgeJsonRpcObject,
): Promise<BridgeJsonRpcOutputMessage> {
  return harness.request(id, "turn/start", {
    clientRequestId: `creq_abcdefghi${"23456789"[id % 8] ?? "2"}`,
    input: [{ mentions: [], text, type: "text" }],
    options,
    providerThreadId: providerThreadIdFor(threadId),
    threadId,
  });
};

it(
  "rebuilds the session with environment from a later turn",
  async () => {
    const threadId = "thr_turn_options_env";
    const envLog = join(harness.workspaceDir, "env.log");
    const options = (marker: string) => ({
      ...MINI,
      envVars: { FAKE_PI_ENV_LOG: envLog, FAKE_PI_ENV_MARKER: marker },
    });
    await harness.startThread(threadId, { options: options("first") });

    const result2 = await turnStart(1, threadId, "first", options("first"));
    expect(result2.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);
    const result3 = await turnStart(2, threadId, "second", options("second"));
    expect(result3.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);

    expect(readFileSync(envLog, "utf-8").trim().split("\n")).toEqual(["first", "second"]);
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "rebuilds the session on the model a later turn carries",
  async () => {
    const threadId = "thr_turn_options_model";
    const start = await harness.startThread(threadId, { options: MINI });
    const originalProviderThreadId = providerThreadIdFor(threadId);
    expect(start.result).toMatchObject({ providerThreadId: originalProviderThreadId });

    const result4 = await turnStart(1, threadId, "first", MINI);
    expect(result4.error).toBeUndefined();
    let seen = await harness.waitForTurnBoundary(threadId, 0);
    expect(contextWindowSizes(threadId)).toEqual([32_000]);
    expect(sessionReplacements(threadId)).toEqual([]);

    const result5 = await turnStart(2, threadId, "second", FULL_MODEL);
    expect(result5.error).toBeUndefined();
    seen = await harness.waitForTurnBoundary(threadId, seen);

    expect(contextWindowSizes(threadId).at(-1)).toBe(200_000);
    expect(sessionReplacements(threadId)).toEqual([
      {
        contextLost: false,
        providerThreadId: originalProviderThreadId,
        reason: expect.stringContaining("Execution settings changed"),
        threadId,
      },
    ]);
    expect(
      harness.deltasOf(threadId).filter((delta) => delta.kind === "session.reset"),
    ).toHaveLength(2);

    const result6 = await turnStart(3, threadId, "third", FULL_MODEL);
    expect(result6.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "rebuilds the session on the reasoning level a later turn carries",
  async () => {
    const threadId = "thr_turn_options_level";
    await harness.startThread(threadId, { options: MINI });

    const result7 = await turnStart(1, threadId, "first", MINI);
    expect(result7.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);
    expect(sessionReplacements(threadId)).toEqual([]);

    const result8 = await turnStart(2, threadId, "second", {
      ...MINI,
      reasoningLevel: "high",
    });
    expect(result8.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);

    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "compacts with the model the compaction turn selected",
  async () => {
    const threadId = "thr_turn_options_compact";
    await harness.startThread(threadId, { options: MINI });

    const result9 = await turnStart(1, threadId, "first", MINI);
    expect(result9.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    const compaction = await harness.request(2, "turn/start", {
      clientRequestId: "creq_abcdefghij",
      input: [
        {
          mentions: [
            {
              end: 8,
              resource: {
                argumentHint: null,
                kind: "command",
                label: "compact",
                name: "compact",
                origin: "builtin",
                source: "command",
                trigger: "/",
              },
              start: 0,
            },
          ],
          text: "/compact",
          type: "text",
        },
      ],
      options: FULL_MODEL,
      providerThreadId: providerThreadIdFor(threadId),
      threadId,
    });
    expect(compaction.result).toMatchObject({ threadId });

    await harness.waitForDelta(
      threadId,
      (delta) => delta.kind === "contextWindow" && delta.size === 200_000,
      seen,
    );
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "fails a turn whose model cannot be resolved and keeps the live session",
  async () => {
    const threadId = "thr_turn_options_bad_model";
    await harness.startThread(threadId, { options: MINI });

    const result10 = await turnStart(1, threadId, "first", MINI);
    expect(result10.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    const result11 = await turnStart(2, threadId, "second", {
      ...MINI,
      model: "no-such-model",
    });
    expect(result11.error).toMatchObject({
      code: -32_000,
      message: 'Failed to resolve Pi model "no-such-model"',
    });
    expect(sessionReplacements(threadId)).toEqual([]);

    const result12 = await turnStart(3, threadId, "third", MINI);
    expect(result12.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(contextWindowSizes(threadId).at(-1)).toBe(32_000);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "keeps serving the thread when the replacement child never starts",
  async () => {
    const threadId = "thr_turn_options_dead_replacement";
    await harness.startThread(threadId, { options: MINI });

    const result13 = await turnStart(1, threadId, "first", MINI);
    expect(result13.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
    const failed = await turnStart(2, threadId, "second", FULL_MODEL);
    vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", undefined);

    expect(failed.error).toMatchObject({ code: -32_000 });
    expect(sessionReplacements(threadId)).toEqual([]);

    const recovered = await turnStart(3, threadId, "third", MINI);
    expect(recovered.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(contextWindowSizes(threadId).at(-1)).toBe(32_000);
    expect(sessionReplacements(threadId)).toEqual([]);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "steers the running turn without rebuilding on its options",
  async () => {
    const threadId = "thr_turn_options_steer";
    await harness.startThread(threadId, { options: MINI });

    const result14 = await turnStart(1, threadId, "/hold", MINI);
    expect(result14.error).toBeUndefined();
    await harness.waitForDelta(threadId, (delta) => delta.kind === "turn.open");

    const steer = await harness.request(2, "turn/steer", {
      clientRequestId: "creq_abcdefghik",
      expectedTurnId: "turn-1",
      input: [{ mentions: [], text: "steered", type: "text" }],
      options: FULL_MODEL,
      providerThreadId: providerThreadIdFor(threadId),
      threadId,
    });
    expect(steer.result).toMatchObject({ threadId });
    expect(sessionReplacements(threadId)).toEqual([]);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);
