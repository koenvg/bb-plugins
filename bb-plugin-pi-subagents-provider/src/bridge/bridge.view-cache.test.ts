import { afterEach, expect, it, vi } from "vitest";
import { parseViewState, VIEW_EXTENSION_KIND } from "../subagents-contract.js";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";

afterEach(() => vi.unstubAllEnvs());

it("keeps a live thread's final viewer result after other threads fill the presentation cache", async () => {
  vi.stubEnv("FAKE_PI_SUBAGENT_PROTOCOL", "1");
  vi.stubEnv("FAKE_PI_VERSION", "1.0.0");
  const harness = await startFakePiBridge({ initialize: true, prefix: "bb-pi-view-cache-" });
  let requestId = 2000;
  try {
    const threadId = "thr_cache_original";
    const first = await harness.startThread(threadId);
    const providerThreadId = (first.result as { providerThreadId: string }).providerThreadId;
    await Array.fromAsync(
      Array.from({ length: 64 }, (_, index) => index),
      async (index) => {
        const otherId = `thr_cache_other_${index}`;
        const other = await harness.startThread(otherId);
        await harness.request((requestId += 1), "thread/stop", {
          activeTurnId: null,
          intent: "release",
          providerThreadId: (other.result as { providerThreadId: string }).providerThreadId,
          threadId: otherId,
        });
      },
    );
    const since = harness.deltasOf(threadId).length;
    await harness.request((requestId += 1), "turn/start", {
      clientRequestId: "creq_ab23456789",
      input: [{ mentions: [], text: "/observe-background", type: "text" }],
      options: FULL_PERMISSION_OPTIONS,
      providerThreadId,
      threadId,
    });
    await harness.waitForTurnBoundary(threadId, since);
    const nativeComplete = (delta: Record<string, unknown>) => {
      const item = delta.item as { type?: string; status?: string } | undefined;
      return (
        delta.kind === "item.close" &&
        item?.type === "backgroundTask" &&
        item.status === "completed"
      );
    };
    await harness.waitForDelta(threadId, nativeComplete, since);
    const finalCapture = (delta: Record<string, unknown>) =>
      delta.kind === "extension.state" &&
      delta.extensionKind === VIEW_EXTENSION_KIND &&
      parseViewState(delta.payload)?.rows.some(
        (row) =>
          row.runId === "owned-run-1" &&
          row.state === "complete" &&
          row.capture?.finalOutput === "Owned final answer",
      ) === true;
    await harness.waitForDelta(threadId, finalCapture, since);
    const deltas = harness.deltasOf(threadId).slice(since);
    expect(deltas.some(nativeComplete)).toBe(true);
    expect(deltas.some(finalCapture)).toBe(true);
    const state = parseViewState(deltas.filter(finalCapture).at(-1)?.payload);
    expect(state?.rows.find((row) => row.runId === "owned-run-1")).toMatchObject({
      capture: { finalOutput: "Owned final answer", status: "captured" },
      state: "complete",
    });
  } finally {
    await harness.teardown();
  }
}, 180_000);
