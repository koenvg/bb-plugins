import type { ViewState } from "../../subagents-contract.js";
import { fail as missingValue } from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { experimental_createDeltaAssembler as createAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { ThreadEvent } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { threadDeltaSchema } from "@get-bb/plugin-sdk/provider-bridge";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { createSubagentObservation } from "./observation.js";
import type { ObservationOptions } from "./observation.js";

import { createViewStore } from "./view-store.js";
import type { CaptureTarget } from "./capture.js";
import { restoreViewHistory } from "../../view-history.js";

const sessionFile = "/owned/session.jsonl";
const root = (state = "running", children: unknown[] = []) => ({
  activity: { currentTool: "read" },
  children,
  id: "run-1",
  kind: "subagent",
  label: "reviewer",
  startedAt: 1000,
  state,
  updatedAt: 2000,
});
const receipt = function receipt(
  runs: unknown[],
  omitted?: { byteLimitExceeded: boolean; children: number; runs: number },
) {
  return {
    ping: {
      capabilities: {
        asyncStatusSnapshot: { kind: "pi-subagents.async-status-snapshot", version: 1 },
        status: true,
        statusProjection: { targeted: "executor", untargeted: "in-memory-when-ready", version: 1 },
      },
      methods: ["ping", "status"],
      session: { sessionFile, sessionId: "pi-session-1" },
      version: 1,
    },
    sessionFile,
    sessionId: "pi-session-1",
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
        omitted: omitted ?? { byteLimitExceeded: false, children: 0, runs: 0 },
        runs,
        version: 1,
      },
    },
  };
};
const harness = function harness(
  view?: ReturnType<typeof createViewStore>,
  initiallyAnchored = true,
  inspect?: ObservationOptions["inspect"],
) {
  let anchored = initiallyAnchored;
  let value: unknown = receipt([root()]);
  let now = 3000;
  const deltas: ThreadDelta[] = [];
  const events: ThreadEvent[] = [];
  const assembler = createAssembler({
    now: () => now,
    progressThrottleMs: 0,
    providerId: "pi-subagents",
  });
  const emit = (batch: readonly ThreadDelta[]) => {
    for (const delta of batch) {
      threadDeltaSchema.parse(delta);
    }
    deltas.push(...batch);
    events.push(...assembler.assemble({ deltas: batch, threadId: "thread-1" }));
  };
  const parentTurn = () =>
    emit([
      { clientRequestId: "creq_ab23456789", kind: "input.accepted" },
      { kind: "turn.open" },
      { kind: "turn.boundary", status: "completed" },
    ]);
  if (anchored) {
    parentTurn();
  }
  const observation = createSubagentObservation({
    canAttachNativeItem: () => anchored,
    emit,
    generation: 1,
    inspect,
    now: () => now,
    reconcile: () => Promise.try(() => value),
    schedule: () => () => {},
    sessionFile,
    view,
  });
  const items = () =>
    events.flatMap((event) =>
      "item" in event && event.item.type === "backgroundTask" ? [event.item] : [],
    );
  return {
    anchor: () => {
      anchored = true;
      parentTurn();
    },
    assembler,
    deltas,
    emit,
    events,
    items,
    observation,
    set: (next: unknown) => {
      value = next;
    },
    time: (next: number) => {
      now = next;
    },
  };
};
it("keeps native accounting equal when a supported long session ID exceeds presentation limits", async () => {
  const value = receipt([root()]);
  value.sessionId = "s".repeat(1800);
  value.ping.session.sessionId = value.sessionId;
  const view = createViewStore(
    () => {},
    () => 3000,
  );
  const a = harness();
  const b = harness(view);
  a.set(value);
  b.set(value);
  await a.observation.refresh();
  await b.observation.refresh();
  expect(b.deltas).toEqual(a.deltas);
  expect(b.items()).toHaveLength(1);
  expect(view.snapshot().omitted).toBeGreaterThan(0);
  a.observation.dispose("release");
  b.observation.dispose("release");
});
it("does not let failed detail publication suppress native settlement or disposal", async () => {
  const view = createViewStore(
    () => {
      throw new Error("Rejected detail publication");
    },
    () => 3000,
  );
  const h = harness(view);
  await h.observation.refresh().catch(() => {});
  expect(h.items().at(-1)?.status).toBe("pending");
  expect(() => h.observation.dispose("release")).not.toThrow();
  expect(h.items().at(-1)?.status).toBe("interrupted");
});
it("discloses the SDK anchor limit without emitting progress for an unopened item", async () => {
  const h = harness(undefined, false);
  await h.observation.refresh();
  expect(h.items()).toEqual([]);
  expect(h.observation.state().reason).toContain("observed parent turn");
  h.anchor();
  await h.observation.refresh();
  expect(h.events.filter((e) => e.type === "item/started")).toHaveLength(1);
  h.set(receipt([root("complete")]));
  await h.observation.refresh();
  expect(h.items().at(-1)?.status).toBe("completed");
  expect(h.events.filter((e) => e.type === "turn/started")).toHaveLength(1);
});
it("publishes one coherent unavailable state for equal no-anchor receipts and clears it on a real turn", async () => {
  const states: ViewState[] = [];
  const view = createViewStore(
    (s) => states.push(structuredClone(s)),
    () => 3000,
  );
  const h = harness(view, false);
  h.observation.tool({
    result: {
      details: {
        mode: "single",
        results: [
          { agent: "reader", exitCode: 0, finalOutput: "accepted output", index: 0, task: "read" },
        ],
        runId: "earlier-foreground",
      },
    },
    toolName: "subagent",
    type: "tool_execution_end",
  });
  await h.observation.refresh();
  expect(states).toHaveLength(1);
  expect(
    states.every(
      (s) => s.availability === "unavailable" && s.reason.includes("observed parent turn"),
    ),
  ).toBe(true);
  await Array.fromAsync(
    Array.from({ length: 80 }, (_, index) => index),
    async (i) => {
      h.time(3000 + i * 5000);
      await h.observation.refresh();
    },
  );
  expect(states).toHaveLength(1);
  expect(
    (states[0] ?? missingValue("Expected states[0]")).rows.some(
      (r) => r.capture?.finalOutput === "accepted output",
    ),
  ).toBe(true);
  h.anchor();
  await h.observation.refresh();
  expect(states).toHaveLength(2);
  expect(states.at(-1)?.availability).toBe("available");
  expect(h.events.filter((e) => e.type === "turn/started")).toHaveLength(1);
  h.observation.dispose("release");
});
const reply = (target: CaptureTarget, requestId: string, finalOutput?: string) => ({
  asyncId: target.asyncId,
  kind: "pi-subagents.inspect-reply",
  requestId,
  task: "owned task",
  version: 1,
  ...(finalOutput === undefined ? {} : { finalOutput }),
});

it("recaptures the terminal result when settlement arrives during an earlier inspection", async () => {
  vi.useFakeTimers();
  let h: ReturnType<typeof harness> | undefined;
  try {
    const states: ViewState[] = [];
    const view = createViewStore(
      (s) => states.push(structuredClone(s)),
      () => 3000,
    );
    const { promise: first, resolve: finishFirst } = Promise.withResolvers<unknown>();
    const inspect = vi.fn((target: CaptureTarget, requestId: string): Promise<unknown> =>
      Promise.try(() =>
        inspect.mock.calls.length === 1 ? first : reply(target, requestId, "Owned final answer"),
      ),
    );
    h = harness(view, true, inspect);
    h.set(receipt([{ ...root(), activity: { currentTool: "bash", state: "needs_attention" } }]));
    await h.observation.refresh();
    expect(inspect).toHaveBeenCalledTimes(1);
    h.set(receipt([root("complete")]));
    await h.observation.refresh();
    expect(h.items().filter((item) => item.status === "completed")).toHaveLength(1);
    expect(view.snapshot().rows[0]?.capture?.finalOutput).toBeUndefined();
    const [target, requestId] =
      inspect.mock.calls[0] ?? missingValue("Expected inspect.mock.calls[0]");
    finishFirst(reply(target, requestId));
    await vi.advanceTimersByTimeAsync(0);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(view.snapshot().rows[0]?.capture?.status).toBe("captured");
    expect(view.snapshot().rows[0]?.capture?.finalOutput).toBeUndefined();
    h.time(3750);
    await vi.advanceTimersByTimeAsync(750);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(
      (inspect.mock.calls[1] ?? missingValue("Expected inspect.mock.calls[1]"))[0].terminal,
    ).toBe(true);
    expect(view.snapshot().rows[0]?.capture?.finalOutput).toBe("Owned final answer");
    h.observation.dispose("release");
    const savedHistory = states.toReversed().map((state) => JSON.stringify(state));
    const persisted = restoreViewHistory(savedHistory.map((payload) => JSON.parse(payload)));
    expect(persisted?.rows[0]?.capture?.finalOutput).toBe("Owned final answer");
    expect(h.events.filter((event) => event.type === "turn/started")).toHaveLength(1);
    expect(h.items().filter((item) => item.status === "completed")).toHaveLength(1);
  } finally {
    h?.observation.dispose("release");
    vi.useRealTimers();
  }
});

const nested = (state: string) => ({
  children: [{ id: "step:0", kind: "step", label: "inner step", state }],
  id: "nested-run",
  kind: "subagent",
  label: "nested",
  state,
});
const tree = (state: string) =>
  root("complete", [
    {
      children: [nested(state)],
      id: "step:0",
      kind: "step",
      label: "outer step",
      state: "complete",
    },
  ]);

const row = (index: number) => ({ agent: `agent-${index}`, index, task: "owned task" });

describe("native single-run observation", () => {
  it("opens native work on the existing parent turn without an extra turn and keeps it through parent idle and silence", async () => {
    const h = harness();
    await h.observation.refresh();
    expect(h.items()).toHaveLength(1);
    const { id } = h.items()[0] ?? missingValue("Expected h.items()[0]");
    expect(h.items()[0]).toMatchObject({
      skipTranscript: false,
      status: "pending",
      taskStatus: "running",
      taskType: "local_subagent",
      type: "backgroundTask",
    });
    expect((h.items()[0] ?? missingValue("Expected h.items()[0]")).description).toContain(
      "reviewer",
    );
    expect((h.items()[0] ?? missingValue("Expected h.items()[0]")).summary).toContain("2s");
    expect((h.items()[0] ?? missingValue("Expected h.items()[0]")).summary).toContain("read");
    expect(h.assembler.getOpenTurnId("thread-1")).toBeUndefined();
    h.time(1_000_000);
    h.observation.widget({ method: "setWidget", widgetKey: "subagent-async" });
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe("pending");
    h.set(receipt([root("complete")]));
    await h.observation.refresh();
    await h.observation.refresh();
    expect(h.items().filter((item) => item.status !== "pending")).toHaveLength(1);
    expect(h.items().at(-1)).toMatchObject({
      id,
      skipTranscript: false,
      status: "completed",
      taskStatus: "completed",
    });
    expect(h.events.filter((e) => e.type === "turn/started")).toHaveLength(1);
  });

  it("keeps a second background run countable after the first settles", async () => {
    const h = harness();
    const attentionRun = {
      ...root(),
      activity: { currentTool: "bash", state: "needs_attention" },
      id: "run-2",
    };
    const latestItems = () => [...new Map(h.items().map((item) => [item.id, item])).values()];
    h.set(receipt([root(), attentionRun]));
    await h.observation.refresh();
    await h.observation.refresh();
    expect(latestItems()).toMatchObject([
      { skipTranscript: false, status: "pending", taskStatus: "running" },
      { skipTranscript: false, status: "pending", taskStatus: "running" },
    ]);
    const ids = latestItems().map((item) => item.id);
    expect(new Set(ids).size).toBe(2);

    h.set(receipt([root("complete"), attentionRun]));
    await h.observation.refresh();
    await h.observation.refresh();
    expect(latestItems()).toMatchObject([
      { id: ids[0], skipTranscript: false, status: "completed", taskStatus: "completed" },
      { id: ids[1], skipTranscript: false, status: "pending", taskStatus: "running" },
    ]);
    expect((latestItems()[1] ?? missingValue("Expected latestItems()[1]")).summary).toContain(
      "Last observed activity: Needs attention · Reported tool: bash",
    );

    h.set(receipt([root("complete"), { ...root("failed"), id: "run-2" }]));
    await h.observation.refresh();
    await h.observation.refresh();
    expect(latestItems()).toMatchObject([
      { id: ids[0], skipTranscript: false, status: "completed", taskStatus: "completed" },
      { id: ids[1], skipTranscript: false, status: "failed", taskStatus: "failed" },
    ]);
    expect(h.items().filter((item) => item.status !== "pending")).toHaveLength(2);
    expect(h.assembler.getOpenTurnId("thread-1")).toBeUndefined();
    expect(h.events.filter((event) => event.type === "turn/started")).toHaveLength(1);
  });

  it("does not settle missing rows, incomplete snapshots, or failed reads", async () => {
    const h = harness();
    await h.observation.refresh();
    await Array.fromAsync(
      [
        receipt([]),
        receipt([root("complete")], { byteLimitExceeded: false, children: 1, runs: 0 }),
        { invalid: true },
      ],
      async (value) => {
        h.set(value);
        await h.observation.refresh();
        expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe(
          "pending",
        );
      },
    );
    expect(h.observation.state().availability).toBe("unavailable");
    h.set(receipt([root("complete")]));
    await h.observation.refresh();
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe(
      "completed",
    );
    expect(h.observation.state().inspection).toBe("not-captured");
  });

  it.each(["complete", "paused", "partial"])(
    "keeps a %s root with live descendants active",
    async (state) => {
      const view = createViewStore(
        () => {},
        () => 3000,
      );
      const h = harness(view);
      h.set(
        receipt([
          root(state, [
            {
              activity: { currentTool: "bash", state: "needs_attention" },
              id: "child-1",
              kind: "subagent",
              label: "nested",
              state: "running",
            },
          ]),
        ]),
      );
      await h.observation.refresh();
      const { id } = h.items()[0] ?? missingValue("Expected h.items()[0]");
      expect(h.items().at(-1)).toMatchObject({
        skipTranscript: false,
        status: "pending",
        taskStatus: "running",
      });
      expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).summary).toContain(
        "Live descendants last observed needing attention: 1",
      );
      expect(view.snapshot().rows).toMatchObject([
        { state },
        {
          activity: "Last observed activity: Needs attention · Reported tool: bash",
          state: "running",
        },
      ]);
      expect(new Set(h.items().map((item) => item.id)).size).toBe(1);
      h.set(
        receipt([
          root(state, [{ id: "child-1", kind: "subagent", label: "nested", state: "complete" }]),
        ]),
      );
      await h.observation.refresh();
      const endedStatus = { complete: "completed", paused: "paused" };
      expect(h.items().at(-1)).toMatchObject({
        id,
        status: state === "complete" ? "completed" : "interrupted",
        taskStatus: state === "complete" || state === "paused" ? endedStatus[state] : "stopped",
      });
      expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).summary).not.toContain(
        "Live descendants",
      );
      expect(h.deltas.filter((delta) => delta.kind === "item.close")).toHaveLength(1);
      h.observation.dispose("release");
    },
  );

  it("settles a package-paused tree without live descendants despite its historical attention", async () => {
    const view = createViewStore(
      () => {},
      () => 3000,
    );
    const h = harness(view);
    await h.observation.refresh();
    const { id } = h.items()[0] ?? missingValue("Expected h.items()[0]");
    h.set(
      receipt([{ ...root("paused"), activity: { currentTool: "bash", state: "needs_attention" } }]),
    );
    await h.observation.refresh();
    await h.observation.refresh();
    expect(h.items().at(-1)).toMatchObject({
      id,
      skipTranscript: false,
      status: "interrupted",
      summary:
        "paused; 1s; Last observed activity: Needs attention · Reported tool: bash; result not captured",
      taskStatus: "paused",
    });
    expect(view.snapshot().rows[0]).toMatchObject({
      activity: "Last observed activity: Needs attention · Reported tool: bash",
      state: "paused",
    });
    expect(h.deltas.filter((delta) => delta.kind === "item.close")).toHaveLength(1);
    h.observation.dispose("release");
  });

  it("keeps missing known descendants and correlates a promoted descendant root", async () => {
    const h = harness();
    const child = {
      activity: { currentTool: "bash", state: "needs_attention" },
      id: "child-1",
      kind: "subagent",
      label: "nested",
      state: "running",
    };
    h.set(receipt([root("complete", [child])]));
    await h.observation.refresh();
    h.set(receipt([root("complete")]));
    await h.observation.refresh();
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe("pending");
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).summary).toContain(
      "Live descendants last observed needing attention: 1",
    );
    h.set(receipt([root("complete"), { ...child, state: "complete" }]));
    await h.observation.refresh();
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe(
      "completed",
    );
    expect(new Set(h.items().map((item) => item.id)).size).toBe(1);
  });

  it.each([
    { byteLimitExceeded: false, children: 1, runs: 0 },
    { byteLimitExceeded: false, children: 0, runs: 1 },
    { byteLimitExceeded: true, children: 0, runs: 0 },
  ])(
    "does not use empty snapshot coverage to settle an incomplete terminal run",
    async (omitted) => {
      const h = harness();
      await h.observation.refresh();
      const { id } = h.items()[0] ?? missingValue("Expected h.items()[0]");
      h.set(receipt([root("complete")], omitted));
      await h.observation.refresh();
      h.set(receipt([]));
      await h.observation.refresh();
      expect(h.items().filter((item) => item.status !== "pending")).toEqual([]);
      h.set(receipt([root("complete")]));
      await h.observation.refresh();
      await h.observation.refresh();
      expect(h.items().filter((item) => item.status !== "pending")).toHaveLength(1);
      expect(h.items().at(-1)).toMatchObject({ id, status: "completed" });
    },
  );

  it("accepts parent-scoped step IDs in a terminal root with a live nested run", async () => {
    const h = harness();
    h.set(receipt([tree("running")]));
    await h.observation.refresh();
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe("pending");
    h.set(receipt([tree("complete")]));
    await h.observation.refresh();
    expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe(
      "completed",
    );
    expect(new Set(h.items().map((item) => item.id)).size).toBe(1);
  });

  it("rejects foreign identity, malformed versions, bounds, and duplicate IDs", async () => {
    const h = harness();
    await h.observation.refresh();
    const foreign = receipt([root("complete")]);
    foreign.sessionFile = "/foreign/session.jsonl";
    const version = receipt([root("complete")]);
    version.status.asyncSnapshot.version = 2;
    const deep = root("complete", [
      root("complete", [root("complete", [root("complete", [root()])])]),
    ]);
    await Array.fromAsync(
      [
        foreign,
        version,
        receipt([root(), root()]),
        receipt([deep]),
        receipt([{ ...root(), id: "x".repeat(161) }]),
        receipt([root()], { byteLimitExceeded: false, children: 0, runs: -1 }),
      ],
      async (value) => {
        h.set(value);
        await h.observation.refresh();
        expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).status).toBe(
          "pending",
        );
        expect(h.observation.state().availability).toBe("unavailable");
      },
    );
  });

  it("ignores unknown fields, duplicate snapshots, and older snapshots", async () => {
    const h = harness();
    h.set({ ...receipt([{ ...root(), future: "ignored" }]), future: true });
    await h.observation.refresh();
    await h.observation.refresh();
    expect(h.items()).toHaveLength(1);
    const old = receipt([root("complete")]);
    old.status.asyncSnapshot.generatedAt = 2999;
    h.set(old);
    await h.observation.refresh();
    expect(h.items()).toHaveLength(1);
  });

  it.each(["exit", "release", "replacement"])(
    "records %s uncertainty once and discards late replies",
    async (reason) => {
      const h = harness();
      await h.observation.refresh();
      h.observation.dispose(reason as "exit" | "release" | "replacement");
      h.observation.dispose("exit");
      h.set(receipt([root("complete")]));
      await h.observation.refresh();
      expect(h.items().at(-1)).toMatchObject({ status: "interrupted", taskStatus: "stopped" });
      expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).summary).toContain(
        "unknown",
      );
      expect(h.items().filter((item) => item.status !== "pending")).toHaveLength(1);
    },
  );

  it("has one in-flight read and rejects a reply after disposal", async () => {
    let resolve!: (value: unknown) => void;
    const deltas: ThreadDelta[] = [];
    let requests = 0;
    const observation = createSubagentObservation({
      emit: (batch) => deltas.push(...batch),
      generation: 2,
      now: () => 3000,
      reconcile: () => {
        requests += 1;
        {
          const { promise, resolve: r } = Promise.withResolvers<unknown>();
          resolve = r;
          return promise;
        }
      },
      schedule: () => () => {},
      sessionFile,
    });
    const first = observation.refresh();
    void observation.refresh();
    expect(requests).toBe(1);
    observation.dispose("replacement");
    resolve(receipt([root()]));
    await first;
    expect(deltas).toEqual([]);
  });

  it("correlates foreground rows by run and stable index without native work", () => {
    const h = harness();
    for (const type of ["tool_execution_update", "tool_execution_end"]) {
      h.observation.tool({
        partialResult: {
          details: { mode: "parallel", results: [row(4), row(1)], runId: "fg-run" },
        },
        result: { details: { mode: "parallel", results: [row(1), row(4)], runId: "fg-run" } },
        toolName: "subagent",
        type,
      });
    }
    h.observation.tool({
      partialResult: { details: { results: [row(7), row(7)], runId: "fg-run" } },
      toolName: "subagent",
      type: "tool_execution_update",
    });
    expect(
      h.observation
        .state()
        .foreground.map((r) => r.index)
        .toSorted(),
    ).toEqual([1, 4]);
    expect(h.items()).toEqual([]);
  });

  it("coalesces hint floods without delaying the first read", () => {
    const scheduled: (() => void)[] = [];
    const observation = createSubagentObservation({
      emit: () => {},
      generation: 3,
      reconcile: () => Promise.try(() => receipt([])),
      schedule: (runRefresh) => {
        scheduled.push(runRefresh);
        return () => {};
      },
      sessionFile,
    });
    for (let i = 0; i < 100; i += 1) {
      observation.hint();
    }
    expect(scheduled).toHaveLength(1);
    observation.dispose("release");
  });
});

it("keeps attention and long tools countable, then clears attention on the same native item", async () => {
  const view = createViewStore(
    () => {},
    () => 3000,
  );
  const h = harness(view);
  h.set(receipt([{ ...root(), activity: { currentTool: "bash", state: "needs_attention" } }]));
  await h.observation.refresh();
  const { id } = h.items()[0] ?? missingValue("Expected h.items()[0]");
  expect(h.items().at(-1)).toMatchObject({
    id,
    skipTranscript: false,
    status: "pending",
    summary:
      "running; 2s; Last observed activity: Needs attention · Reported tool: bash; result not captured",
    taskStatus: "running",
  });
  expect(view.snapshot().rows[0]).toMatchObject({
    activity: "Last observed activity: Needs attention · Reported tool: bash",
    state: "running",
  });
  h.time(1_000_000);
  await h.observation.refresh();
  h.set(receipt([]));
  await h.observation.refresh();
  expect(h.items().at(-1)).toMatchObject({ id, status: "pending", taskStatus: "running" });
  expect((h.items().at(-1) ?? missingValue("Expected h.items().at(-1)")).summary).toContain(
    "999s; Last observed activity: Needs attention",
  );
  expect(h.deltas.filter((delta) => delta.kind === "item.close")).toHaveLength(0);
  h.set(receipt([{ ...root(), activity: { currentTool: "read", state: "active" } }]));
  await h.observation.refresh();
  expect(h.items().at(-1)).toMatchObject({
    id,
    skipTranscript: false,
    status: "pending",
    summary:
      'running; 999s; Last observed activity: "active" · Reported tool: read; result not captured',
    taskStatus: "running",
  });
  expect(
    (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).activity,
  ).toBe('Last observed activity: "active" · Reported tool: read');
  h.set(receipt([root("complete")]));
  await h.observation.refresh();
  await h.observation.refresh();
  expect(h.items().at(-1)).toMatchObject({
    id,
    skipTranscript: false,
    status: "completed",
    taskStatus: "completed",
  });
  expect(view.snapshot().rows[0]).toMatchObject({
    activity: "Last reported tool: read",
    state: "complete",
  });
  expect(h.deltas.filter((delta) => delta.kind === "item.close")).toHaveLength(1);
  h.observation.dispose("release");
});

it("recaptures an unchanged terminal exact run once when its file route becomes ready", async () => {
  vi.useFakeTimers();
  try {
    const view = createViewStore(() => {});
    const inspect = vi.fn((target: CaptureTarget, requestId: string) =>
      Promise.try(() => ({
        asyncId: target.asyncId,
        finalOutput: "answer",
        kind: "pi-subagents.inspect-reply",
        requestId,
        version: 1,
      })),
    );
    const resolveModel = vi.fn(() => Promise.resolve(undefined));
    const observation = createSubagentObservation({
      emit() {},
      generation: 1,
      inspect,
      reconcile: () => Promise.try(() => receipt([root("complete")])),
      resolveModel,
      sessionFile,
      view,
    });
    await observation.refresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(
      (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).capture,
    ).toMatchObject({
      finalOutput: "answer",
      status: "captured",
    });
    observation.hint("run-1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(inspect).toHaveBeenCalledTimes(2);
    await observation.refresh();
    observation.hint();
    await vi.advanceTimersByTimeAsync(1000);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls.every(([target]) => target.asyncId === "run-1")).toBe(true);
    observation.dispose("release");
  } finally {
    vi.useRealTimers();
  }
});
