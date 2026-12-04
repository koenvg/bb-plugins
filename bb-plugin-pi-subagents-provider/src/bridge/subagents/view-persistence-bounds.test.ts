import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentObservation } from "./observation.js";
import {
  createViewStore,
  LIVE_PUBLISH_INTERVAL_MS,
  LIVE_VIEW_BYTES,
  MAX_LIVE_PERSISTED_BYTES,
} from "./view-store.js";
import { restoreViewHistory } from "../../view-history.js";
import type { ViewState } from "../../subagents-contract.js";

const owner = { generation: 1, sessionFile: "/owned/session.jsonl", sessionId: "pi" };
const runningNode = {
  id: "live-run",
  kind: "subagent",
  label: "worker",
  state: "running",
} as const;

const createFullCaptureFixture = () => ({
  fullMessages: Array.from({ length: 15 }, (_, index) => ({
    kind: "text" as const,
    role: "assistant",
    text: `message-${index} ${"m".repeat(900)}`,
  })),
  fullOutput: `OUTPUT-${"o".repeat(7990)}`,
  fullTask: `TASK-${"t".repeat(1990)}`,
});

const verifyTerminalNotCapturedReplay = (
  fixture: ReturnType<typeof createFullCaptureFixture>,
  clock: { value: number },
) => {
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => clock.value,
  );
  const completedTarget =
    view.background(
      owner,
      [{ id: "done-big", kind: "subagent", label: "done", state: "complete" }],
      false,
    )[0] ?? missingValue("Expected completed target");
  view.captureIfCurrent(completedTarget, {
    capturedAt: clock.value,
    finalOutput: fixture.fullOutput,
    messages: fixture.fullMessages,
    status: "captured",
    task: fixture.fullTask,
  });

  clock.value += 1000;
  view.captureIfCurrent(completedTarget, {
    capturedAt: clock.value,
    reason: "Inspection queue limit reached",
    status: "not-captured",
  });
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);

  const notCapturedDelta = states.at(-1) ?? missingValue("Expected not-captured live delta");
  expect(notCapturedDelta.rows[0]?.capture).toMatchObject({
    reason: "Inspection queue limit reached",
    status: "not-captured",
  });
  expect(notCapturedDelta.rows[0]?.capture?.finalOutput).toBeUndefined();

  const replayedTerminal =
    restoreViewHistory(states.slice(-64).toReversed()) ??
    missingValue("Expected replayed terminal state");
  expect(replayedTerminal.rows[0]?.capture).toMatchObject({
    attemptedAt: clock.value,
    capturedAt: 1000,
    finalOutput: fixture.fullOutput,
    reason: "Inspection queue limit reached",
    status: "not-captured",
    task: fixture.fullTask,
  });
  expect(replayedTerminal.rows[0]?.capture?.messages).toHaveLength(15);
  expect(replayedTerminal.rows[0]?.capture?.truncated).toBeUndefined();
  view.dispose(owner, "release");
};

const verifyRunningActivityAndTimeoutReplay = (
  fixture: ReturnType<typeof createFullCaptureFixture>,
  clock: { value: number },
) => {
  const runningStates: ViewState[] = [];
  const runningView = createViewStore(
    (state) => runningStates.push(state),
    () => clock.value,
  );
  const liveTargets = runningView.background(
    owner,
    [{ id: "sibling", kind: "subagent", label: "sibling", state: "running" }, runningNode],
    false,
  );
  const liveTarget =
    liveTargets.find((target) => target.asyncId === runningNode.id) ??
    missingValue("Expected running target");
  runningView.captureIfCurrent(liveTarget, {
    capturedAt: clock.value,
    finalOutput: fixture.fullOutput,
    messages: fixture.fullMessages,
    status: "captured",
    task: fixture.fullTask,
  });
  runningView.background(
    owner,
    [{ id: "sibling", kind: "subagent", label: "sibling", state: "complete" }, runningNode],
    false,
  );

  clock.value += 1000;
  runningView.background(
    owner,
    [
      { id: "sibling", kind: "subagent", label: "sibling", state: "complete" },
      { ...runningNode, activity: { currentTool: "bash", state: "active" } },
    ],
    false,
  );
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);

  const activityDelta = runningStates.at(-1) ?? missingValue("Expected activity live delta");
  expect(activityDelta.rows.find((row) => row.runId === runningNode.id)?.capture).toBeUndefined();

  const replayedRunning =
    restoreViewHistory(runningStates.slice(-64).toReversed()) ??
    missingValue("Expected replayed running state");
  const restoredLive =
    replayedRunning.rows.find((row) => row.runId === runningNode.id) ??
    missingValue("Expected restored running row");
  expect(restoredLive.activity).toBe('Last observed activity: "active" · Reported tool: bash');
  expect(restoredLive.capture?.finalOutput).toBe(fixture.fullOutput);
  expect(restoredLive.capture?.task).toBe(fixture.fullTask);
  expect(restoredLive.capture?.messages).toHaveLength(15);
  expect(restoredLive.capture?.truncated).toBeUndefined();

  clock.value += 1000;
  runningView.captureIfCurrent(liveTarget, {
    capturedAt: clock.value,
    reason: "Inspection timed out",
    status: "timeout",
  });
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);

  const timeoutDelta = runningStates.at(-1) ?? missingValue("Expected timeout live delta");
  const timeoutRow = timeoutDelta.rows.find((row) => row.runId === runningNode.id);
  expect(timeoutRow?.capture).toMatchObject({
    reason: "Inspection timed out",
    status: "timeout",
  });
  expect(timeoutRow?.capture?.finalOutput).toBeUndefined();

  const replayedAfterTimeout =
    restoreViewHistory(runningStates.slice(-64).toReversed()) ??
    missingValue("Expected replayed running state after timeout");
  const restoredAfterTimeout =
    replayedAfterTimeout.rows.find((row) => row.runId === runningNode.id) ??
    missingValue("Expected restored running row after timeout");
  expect(restoredAfterTimeout.capture).toMatchObject({
    attemptedAt: clock.value,
    finalOutput: fixture.fullOutput,
    reason: "Inspection timed out",
    status: "timeout",
    task: fixture.fullTask,
  });
  expect(restoredAfterTimeout.capture?.messages).toHaveLength(15);
  expect(restoredAfterTimeout.capture?.truncated).toBeUndefined();
  runningView.dispose(owner, "release");
};

afterEach(() => vi.useRealTimers());

describe("view snapshot persistence bounds", () => {
  it("bounds live cadence, payload size, and cumulative bytes while preserving reload state", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => clock,
    );

    const completed = Array.from({ length: 40 }, (_, index) => ({
      id: `done-${index}`,
      kind: "subagent" as const,
      label: `completed-${index}`,
      state: "complete" as const,
    }));
    const targets = view.background(owner, completed, false);
    for (const target of targets) {
      view.captureIfCurrent(target, {
        capturedAt: clock,
        finalOutput: `result-${target.asyncId} ${"x".repeat(1200)}`,
        status: "captured",
        task: `task-${target.asyncId}`,
      });
    }

    const beforeLiveCount = states.length;
    for (let tick = 0; tick < 80; tick += 1) {
      clock += 250;
      view.background(
        owner,
        [
          ...completed,
          {
            ...runningNode,
            activity: { currentTool: tick % 2 === 0 ? "bash" : "read", state: "active" },
          },
        ],
        false,
      );
      vi.advanceTimersByTime(250);
    }

    const liveStates = states.slice(beforeLiveCount);
    const liveBytes = liveStates.reduce(
      (sum, state) => sum + Buffer.byteLength(JSON.stringify(state)),
      0,
    );

    expect(liveStates.length).toBeGreaterThan(0);
    expect(liveStates.length).toBeLessThanOrEqual(6);
    for (const state of liveStates) {
      expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThanOrEqual(LIVE_VIEW_BYTES);
    }
    expect(liveBytes).toBeLessThan(64 * 1024);

    const reloaded =
      restoreViewHistory(states.slice(-64).toReversed()) ??
      missingValue("Expected restored view state after reload");
    expect(reloaded.rows).toHaveLength(41);
    expect(reloaded.rows.find((row) => row.runId === "done-0")?.capture?.finalOutput).toContain(
      "result-done-0",
    );
    expect(reloaded.rows.find((row) => row.runId === "live-run")).toMatchObject({
      activity: 'Last observed activity: "active" · Reported tool: read',
      state: "running",
    });
    expect(reloaded.rows.at(-1)?.runId).toBe("live-run");

    view.dispose(owner, "release");
  });

  it("enforces the cumulative live byte ceiling, backs off cadence, refreshes periodic checkpoints, and still persists terminal settlement", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => {
        states.push(state);
      },
      () => clock,
    );

    const historical = {
      id: "historical-done",
      kind: "subagent" as const,
      label: "archivist",
      state: "complete" as const,
    };
    const historicalTarget =
      view.background(owner, [historical], false)[0] ?? missingValue("Expected historical target");
    view.captureIfCurrent(historicalTarget, {
      capturedAt: clock,
      finalOutput: "retained historical result",
      status: "captured",
    });

    const beforeLive = states.length;
    const runningTarget =
      view.background(owner, [historical, runningNode], false)[0] ??
      missingValue("Expected running target");
    const observedDelays = new Set<number>();
    for (let tick = 0; tick < 180; tick += 1) {
      const countBefore = states.length;
      clock += 1000;
      view.captureIfCurrent(runningTarget, {
        capturedAt: clock,
        messages: Array.from({ length: 7 }, (_, messageIndex) => ({
          kind: "text" as const,
          role: "assistant",
          text: `tick-${tick}-msg-${messageIndex} ${"a".repeat(900)}`,
        })),
        status: "captured",
        task: `task-${tick}`,
      });
      const startedAt = clock;
      for (let elapsed = 0; elapsed < 60_000 && states.length === countBefore; elapsed += 2000) {
        clock += 2000;
        vi.advanceTimersByTime(2000);
      }
      if (states.length > countBefore) {
        observedDelays.add(clock - startedAt);
      }
    }

    const liveStates = states.slice(beforeLive);
    const liveBytes = liveStates.reduce(
      (sum, state) => sum + Buffer.byteLength(JSON.stringify(state)),
      0,
    );

    expect(liveBytes).toBeGreaterThan(MAX_LIVE_PERSISTED_BYTES - LIVE_VIEW_BYTES * 2);
    expect(liveBytes).toBeLessThanOrEqual(MAX_LIVE_PERSISTED_BYTES);
    expect(liveStates.some((state) => state.rows.length === 1)).toBe(true);
    expect(liveStates.some((state) => state.rows.length === 2)).toBe(true);
    expect(observedDelays.has(LIVE_PUBLISH_INTERVAL_MS)).toBe(true);
    expect(observedDelays.has(LIVE_PUBLISH_INTERVAL_MS * 2.5)).toBe(true);
    expect(observedDelays.has(LIVE_PUBLISH_INTERVAL_MS * 7.5)).toBe(true);
    expect(observedDelays.has(LIVE_PUBLISH_INTERVAL_MS * 15)).toBe(true);

    const reloadedBeforeSettlement =
      restoreViewHistory(states.slice(-64).toReversed()) ??
      missingValue("Expected reloaded state before settlement");
    expect(reloadedBeforeSettlement.rows.map((row) => row.runId)).toEqual([
      "historical-done",
      "live-run",
    ]);
    expect(reloadedBeforeSettlement.rows[0]?.capture?.finalOutput).toBe(
      "retained historical result",
    );

    const terminalTarget =
      view.background(owner, [historical, { ...runningNode, state: "complete" }], false)[0] ??
      missingValue("Expected terminal capture target");
    view.captureIfCurrent(terminalTarget, {
      capturedAt: clock + 1,
      finalOutput: "final settled output",
      status: "captured",
    });

    const latest = states.at(-1) ?? missingValue("Expected terminal checkpoint");
    expect(latest.rows.find((row) => row.runId === "live-run")).toMatchObject({
      capture: { finalOutput: "final settled output", status: "captured" },
      state: "complete",
    });
    expect(latest.rows.find((row) => row.runId === "historical-done")?.capture?.finalOutput).toBe(
      "retained historical result",
    );

    view.dispose(owner, "release");
  });

  it("ignores running foreground duration ticks and timestamp-only capture churn", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => clock,
    );

    for (let second = 1; second <= 60; second += 1) {
      clock = second * 1000;
      view.foreground(
        owner,
        {
          mode: "single",
          results: [
            {
              agent: "reader",
              index: 0,
              progress: { durationMs: second * 1000, status: "running" },
              task: "inspect repo",
            },
          ],
          runId: "fg-live",
        },
        false,
      );
      vi.advanceTimersByTime(1000);
    }
    expect(states).toHaveLength(1);

    clock = 61_000;
    view.foreground(
      owner,
      {
        mode: "single",
        results: [
          {
            agent: "reader",
            exitCode: 0,
            finalOutput: "done",
            index: 0,
            progress: { durationMs: 61_000, status: "completed" },
            task: "inspect repo",
          },
        ],
        runId: "fg-live",
      },
      true,
    );
    expect(states).toHaveLength(2);
    expect(states[1]?.rows[0]).toMatchObject({
      capture: { finalOutput: "done" },
      durationMs: 61_000,
      state: "complete",
    });

    const target =
      view.background(owner, [{ ...runningNode, state: "complete" }], false)[0] ??
      missingValue("Expected target");
    view.captureIfCurrent(target, {
      capturedAt: 100,
      finalOutput: "answer",
      resolvedModel: { capturedAt: 100, model: "m", provider: "p" },
      status: "captured",
    });
    const afterCapture = states.length;
    view.captureIfCurrent(target, {
      capturedAt: 200,
      finalOutput: "answer",
      resolvedModel: { capturedAt: 200, model: "m", provider: "p" },
      status: "captured",
    });
    expect(states).toHaveLength(afterCapture);

    view.captureIfCurrent(target, { capturedAt: 300, reason: "No reply", status: "timeout" });
    const afterTimeout = states.length;
    view.captureIfCurrent(target, { capturedAt: 400, reason: "No reply", status: "timeout" });
    expect(states).toHaveLength(afterTimeout);

    view.dispose(owner, "release");
  });

  it("does not re-enqueue already-captured terminal rows or burst-flush when incomplete flips", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => clock,
    );

    const completed = Array.from({ length: 30 }, (_, index) => ({
      id: `done-${index}`,
      kind: "subagent" as const,
      label: `worker-${index}`,
      state: "complete" as const,
    }));
    const initialTargets = view.background(owner, completed, false);
    for (const target of initialTargets) {
      view.captureIfCurrent(target, {
        capturedAt: clock,
        finalOutput: `answer-${target.asyncId}`,
        status: "captured",
      });
    }

    const countBeforeFlip = states.length;
    clock += 1000;
    const flippedTargets = view.background(owner, completed, true);
    expect(flippedTargets).toEqual([]);
    expect(states.length - countBeforeFlip).toBeLessThanOrEqual(1);

    const uncaptured = Array.from({ length: 12 }, (_, index) => ({
      id: `uncaptured-${index}`,
      kind: "subagent" as const,
      label: `uncaptured-${index}`,
      state: "complete" as const,
    }));
    const uncapturedTargets = view.background(owner, [...completed, ...uncaptured], true);
    const beforeQueueRejects = states.length;
    for (const target of uncapturedTargets) {
      view.captureIfCurrent(target, {
        capturedAt: clock,
        reason: "Inspection queue limit reached",
        status: "not-captured",
      });
    }
    expect(states).toHaveLength(beforeQueueRejects);

    view.dispose(owner, "release");
  });

  it("ignores background launch receipts in observation.tool without flipping availability", async () => {
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => 3000,
    );
    const observation = createSubagentObservation({
      canAttachNativeItem: () => true,
      emit: () => {},
      generation: 1,
      now: () => 3000,
      reconcile: () =>
        Promise.resolve({
          ping: {
            capabilities: {
              asyncStatusSnapshot: { kind: "pi-subagents.async-status-snapshot", version: 1 },
              status: true,
              statusProjection: {
                targeted: "executor",
                untargeted: "in-memory-when-ready",
                version: 1,
              },
            },
            methods: ["ping", "status"],
            session: { sessionFile: owner.sessionFile, sessionId: owner.sessionId },
            version: 1,
          },
          sessionFile: owner.sessionFile,
          sessionId: owner.sessionId,
          status: {
            asyncSnapshot: {
              caps: {
                maxChildrenPerNode: 8,
                maxDepth: 3,
                maxRuns: 20,
                maxSerializedBytes: 32_768,
                maxStringLength: 160,
              },
              generatedAt: 3000,
              kind: "pi-subagents.async-status-snapshot",
              omitted: { byteLimitExceeded: false, children: 0, runs: 0 },
              runs: [],
              version: 1,
            },
          },
        }),
      schedule: () => () => {},
      sessionFile: owner.sessionFile,
      view,
    });

    await observation.refresh();
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ availability: "available", reason: "" });

    observation.tool({
      result: {
        details: {
          asyncId: "async-run-1",
          background: true,
          mode: "single",
          results: [{ agent: "reader", index: 0 }],
          runId: "async-run-1",
        },
      },
      toolName: "subagent",
      type: "tool_execution_end",
    });

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ availability: "available", reason: "" });
    observation.dispose("release");
  });

  it("evicts the oldest completed row without double-counting omitted when replaying a partial live snapshot at 128 rows", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => clock,
    );

    const completed = Array.from({ length: 128 }, (_, index) => ({
      id: `done-${index}`,
      kind: "subagent" as const,
      label: `worker-${index}`,
      state: "complete" as const,
    }));
    view.background(owner, completed, false);
    expect(states).toHaveLength(1);
    expect(states[0]?.omitted).toBe(0);

    clock += 1000;
    view.background(owner, [...completed, { ...runningNode, id: "live-128" }], false);
    vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);
    expect(states).toHaveLength(2);

    const replayed =
      restoreViewHistory(states.slice(-64).toReversed()) ??
      missingValue("Expected replayed state at 128-row boundary");
    expect(replayed.rows).toHaveLength(128);
    expect(replayed.omitted).toBe(1);
    expect(replayed.rows[0]?.runId).toBe("done-1");
    expect(replayed.rows.at(-2)?.runId).toBe("done-127");
    expect(replayed.rows.at(-1)?.runId).toBe("live-128");
    expect(replayed.rows.some((row) => row.runId === "done-0")).toBe(false);

    view.dispose(owner, "release");
  });

  it("preserves full persisted ancestor captures and keeps 30 concurrent live fan-out rows running across live replay", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const states: ViewState[] = [];
    const view = createViewStore(
      (state) => states.push(state),
      () => clock,
    );

    const workflow = {
      children: [
        { id: "step:0", kind: "step" as const, label: "child", state: "running" as const },
      ],
      id: "wf-1",
      kind: "workflow" as const,
      label: "orchestrator",
      state: "complete" as const,
    };
    const wfTargets = view.background(owner, [workflow], false);
    const rootTarget =
      wfTargets.find((target) => target.asyncId === "wf-1" && target.childId === undefined) ??
      missingValue("Expected root workflow target");
    const fullOutput = `FINAL-${"x".repeat(7990)}`;
    const fullTask = `TASK-${"t".repeat(1990)}`;
    const fullMessages = Array.from({ length: 10 }, (_, index) => ({
      kind: "text" as const,
      role: "assistant",
      text: `msg-${index} ${"m".repeat(400)}`,
    }));
    view.captureIfCurrent(rootTarget, {
      capturedAt: clock,
      finalOutput: fullOutput,
      messages: fullMessages,
      status: "captured",
      task: fullTask,
    });

    clock += 1000;
    view.background(
      owner,
      [
        {
          ...workflow,
          children: [
            {
              activity: { currentTool: "bash", state: "active" },
              id: "step:0",
              kind: "step" as const,
              label: "child",
              state: "running" as const,
            },
          ],
        },
      ],
      false,
    );
    vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);

    const liveSnapshot = states.at(-1) ?? missingValue("Expected live snapshot");
    expect(liveSnapshot.rows.find((row) => row.runId === "wf-1")?.capture).toBeUndefined();

    const replayedWorkflow =
      restoreViewHistory(states.slice(-64).toReversed()) ??
      missingValue("Expected replayed workflow state");
    const restoredParent =
      replayedWorkflow.rows.find((row) => row.runId === "wf-1") ??
      missingValue("Expected restored workflow parent");
    expect(restoredParent.capture?.finalOutput).toBe(fullOutput);
    expect(restoredParent.capture?.task).toBe(fullTask);
    expect(restoredParent.capture?.messages).toHaveLength(10);
    expect(restoredParent.capture?.truncated).toBeUndefined();

    const fanOutStates: ViewState[] = [];
    const fanOutView = createViewStore(
      (state) => fanOutStates.push(state),
      () => clock,
    );
    const uuidOwner = {
      generation: 1,
      sessionFile: "/owned/session.jsonl",
      sessionId: "11111111-1111-4111-8111-111111111111",
    };
    const fanOut = Array.from({ length: 40 }, (_, index) => ({
      activity: { currentTool: "bash", state: "active_long_running" },
      id: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`,
      kind: "subagent" as const,
      label: `worker-${index}`,
      state: "running" as const,
    }));
    fanOutView.background(uuidOwner, fanOut, false);
    clock += 1000;
    fanOutView.background(
      uuidOwner,
      fanOut.map((item, index) =>
        index === 0 ? { ...item, activity: { currentTool: "read", state: "active" } } : item,
      ),
      false,
    );
    vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS);

    const replayedFanOut =
      restoreViewHistory(fanOutStates.slice(-64).toReversed()) ??
      missingValue("Expected replayed fan-out state");
    expect(replayedFanOut.rows).toHaveLength(40);
    expect(replayedFanOut.omitted).toBe(0);
    expect(replayedFanOut.rows.every((row) => row.state === "running")).toBe(true);

    view.dispose(owner, "release");
    fanOutView.dispose(uuidOwner, "release");
  });

  it("preserves full checkpoint captures across queue-saturated not-captured deltas and running activity updates", () => {
    vi.useFakeTimers();
    const clock = { value: 1000 };
    const fixture = createFullCaptureFixture();
    verifyTerminalNotCapturedReplay(fixture, clock);
    verifyRunningActivityAndTimeoutReplay(fixture, clock);
  });
});
