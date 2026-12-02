import { readFileSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

const THREAD_ID = "thr_manualcompactq";

let harness: FakePiBridgeHarness | undefined;
let nextId = 3000;

afterEach(async () => {
  await harness?.teardown();
  harness = undefined;
});

const start = async function start(delayedSettlement = false) {
  const bridge = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-manual-compaction-",
  });
  harness = bridge;
  const releasePath = join(bridge.workspaceDir, "release-compaction");
  const commandLogPath = join(bridge.workspaceDir, "commands.log");
  vi.stubEnv("FAKE_PI_COMPACTION_RELEASE_FILE", releasePath);
  vi.stubEnv("FAKE_PI_COMMAND_LOG", commandLogPath);
  const settlementPath = join(bridge.workspaceDir, "release-settlement");
  if (delayedSettlement) {
    vi.stubEnv("FAKE_PI_SETTLEMENT_RELEASE_FILE", settlementPath);
    const speedState = join(bridge.workspaceDir, "speed-state.json");
    writeFileSync(speedState, JSON.stringify({ tiers: ["priority"] }));
    vi.stubEnv("FAKE_PI_SPEED_STATE", speedState);
  }
  const started = await bridge.startThread(THREAD_ID, {
    options: {
      ...FULL_PERMISSION_OPTIONS,
      ...(delayedSettlement ? { model: "openai-codex/gpt-5.5" } : {}),
    },
  });
  const { result } = started;
  if (
    !result ||
    typeof result !== "object" ||
    !("providerThreadId" in result) ||
    typeof result.providerThreadId !== "string"
  ) {
    throw new Error("missing provider identity");
  }
  const { providerThreadId } = result;
  const turn = (clientRequestId: string, text: string) =>
    bridge.request((nextId += 1), "turn/start", {
      clientRequestId,
      input: [{ mentions: [], text, type: "text" }],
      options: FULL_PERMISSION_OPTIONS,
      providerThreadId,
      threadId: THREAD_ID,
    });
  const promptCount = () =>
    readFileSync(commandLogPath, "utf-8")
      .split("\n")
      .filter((line) => line === "prompt").length;
  const releaseCompaction = () => writeFileSync(releasePath, "");
  const boundaries = () => bridge.deltasOf(THREAD_ID).filter((d) => d.kind === "turn.boundary");
  const settledAfterReply = (text: string) => {
    const deltas = bridge.deltasOf(THREAD_ID);
    const reply = deltas.findIndex(
      (d) => d.kind === "item.textClose" && d.text === `Response to: ${text}`,
    );
    return reply !== -1 && deltas.slice(reply).some((d) => d.kind === "turn.boundary");
  };
  return {
    boundaries,
    bridge,
    promptCount,
    providerThreadId,
    releaseCompaction,
    releaseSettlement: () => writeFileSync(settlementPath, ""),
    settledAfterReply,
    turn,
  };
};

it("does not let refresh settle compaction-held input after an older run settles", async () => {
  const t = await start(true);
  const result2 = await t.turn("creq_ab23456789", "/compact-on-settle");
  expect(result2.error).toBeUndefined();
  await t.bridge.waitForDelta(
    THREAD_ID,
    (delta) =>
      delta.kind === "item.open" && (delta.item as { type?: string })?.type === "compaction",
  );
  const result3 = await t.turn("creq_cd23456789", "B held behind compaction");
  expect(result3.error).toBeUndefined();
  expect(t.promptCount()).toBe(1);
  t.releaseSettlement();
  await t.bridge.waitFor(() => t.boundaries().length >= 1, "A's delayed settlement");
  const boundariesBeforeRefresh = t.boundaries().length;
  const result4 = await t.turn("creq_ef23456789", "/speed refresh");
  expect(result4.error).toBeUndefined();
  expect(t.boundaries()).toHaveLength(boundariesBeforeRefresh);
  expect(t.promptCount()).toBe(1);
  expect(t.settledAfterReply("B held behind compaction")).toBe(false);

  t.releaseCompaction();
  await t.bridge.waitFor(
    () => t.settledAfterReply("B held behind compaction"),
    "B to run after compaction ends",
  );
  expect(t.promptCount()).toBe(2);
  expect(t.boundaries().map((delta) => delta.status)).not.toContain("failed");
}, 30_000);

it("holds a prompt sent while a Pi extension compacts and sends it when compaction ends", async () => {
  const t = await start();
  const result5 = await t.turn("creq_ab23456789", "/compact-on-settle");
  expect(result5.error).toBeUndefined();
  await t.bridge.waitFor(() => t.boundaries().length >= 1, "the compacting turn to settle");

  const queued = await t.turn("creq_cd23456789", "sent during compaction");
  expect(queued.error).toBeUndefined();
  expect(t.promptCount()).toBe(1);

  t.releaseCompaction();
  await t.bridge.waitFor(
    () => t.settledAfterReply("sent during compaction"),
    "the queued prompt to run",
  );
  expect(t.boundaries().map((d) => d.status)).not.toContain("failed");
  expect(t.promptCount()).toBe(2);
}, 30_000);

it("retries a prompt Pi rejected before the bridge saw the compaction start", async () => {
  const t = await start();
  const result6 = await t.turn("creq_ab23456789", "/compact-on-settle-late");
  expect(result6.error).toBeUndefined();
  await t.bridge.waitFor(() => t.boundaries().length >= 1, "the compacting turn to settle");

  const queued = await t.turn("creq_cd23456789", "raced with compaction");
  expect(queued.error).toBeUndefined();
  expect(t.promptCount()).toBe(2);

  t.releaseCompaction();
  await t.bridge.waitFor(
    () => t.settledAfterReply("raced with compaction"),
    "the retried prompt to run",
  );
  expect(t.boundaries().map((d) => d.status)).not.toContain("failed");
  expect(t.promptCount()).toBe(3);
}, 30_000);

it("drops a prompt held behind compaction when the thread is released", async () => {
  const t = await start();
  const result7 = await t.turn("creq_ab23456789", "/compact-on-settle");
  expect(result7.error).toBeUndefined();
  await t.bridge.waitFor(() => t.boundaries().length >= 1, "the compacting turn to settle");
  const result8 = await t.turn("creq_cd23456789", "never sent");
  expect(result8.error).toBeUndefined();

  const released = await t.bridge.request((nextId += 1), "thread/stop", {
    activeTurnId: null,
    intent: "release",
    providerThreadId: t.providerThreadId,
    threadId: THREAD_ID,
  });
  expect(released.error).toBeUndefined();
  expect(t.promptCount()).toBe(1);
}, 30_000);
