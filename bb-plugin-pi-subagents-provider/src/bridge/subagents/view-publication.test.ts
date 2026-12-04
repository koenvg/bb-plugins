import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { createViewStore, LIVE_PUBLISH_INTERVAL_MS } from "./view-store.js";
import { restoreViewHistory } from "../../view-history.js";
import { boundedValue, VIEW_BYTES } from "../../subagents-contract.js";
import type { ViewState } from "../../subagents-contract.js";

const owner = { generation: 1, sessionFile: "/owned/session", sessionId: "pi" };
const node = { id: "run", kind: "subagent", label: "reviewer", state: "running" } as const;
afterEach(() => vi.useRealTimers());

it("publishes oversized observations only when rows change, including an omitted run", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const view = createViewStore((state) => states.push(state));
  const session = { ...owner, sessionId: "s".repeat(320) };
  const roots = Array.from({ length: 10 }, (_, i) => ({
    ...node,
    children: Array.from({ length: 8 }, (_step, j) => ({
      ...node,
      id: `step:${j}`,
      kind: "step" as const,
    })),
    id: `run-${i}`,
    kind: "workflow" as const,
  }));

  view.background(session, roots, false);
  expect(states).toHaveLength(1);
  expect(states[0]?.omitted).toBeGreaterThan(0);
  expect(states[0]?.rows.some((row) => row.runId === "run-0")).toBe(false);
  expect(states[0]?.rows.some((row) => row.kind === "step" && !row.parentId)).toBe(true);
  for (let i = 0; i < 9; i += 1) {
    view.background(session, structuredClone(roots), false);
    vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS + 25);
  }
  expect(states).toHaveLength(1);

  const updated = roots.map((root) =>
    root.id === "run-0" ? { ...root, label: "new progress" } : root,
  );
  view.background(session, updated, false);
  expect(states).toHaveLength(1);
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS - 1);
  expect(states).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(states).toHaveLength(2);
  expect(states[1]?.rows.find((row) => row.runId === "run-0")).toMatchObject({
    label: "new progress",
    state: "running",
  });

  const completed = updated.map((root) =>
    root.id === "run-0" ? { ...root, state: "complete" as const } : root,
  );
  view.background(session, completed, false);
  expect(states).toHaveLength(3);
  expect(states[2]?.rows.find((row) => row.runId === "run-0")?.state).toBe("complete");
  view.background(session, structuredClone(completed), false);
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS + 25);
  expect(states).toHaveLength(3);
  for (const state of states) {
    expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThanOrEqual(65_536);
  }
});

it("publishes the terminal step's capture when its unchanged workflow was omitted", () => {
  const states: ViewState[] = [];
  const view = createViewStore((state) => states.push(state));
  const step = { ...node, id: "step:0", kind: "step" } as const;
  const otherStep = { ...step, id: "step:1" };
  const workflow = {
    ...node,
    children: [step, otherStep],
    id: "workflow",
    kind: "workflow" as const,
  };
  const otherWorkflows = Array.from({ length: 14 }, (_, i) => ({
    ...workflow,
    children: Array.from({ length: 8 }, (_step, j) => ({ ...step, id: `step:${j}` })),
    id: `workflow-${i}`,
  }));
  view.background(owner, [workflow, ...otherWorkflows], false);
  expect(states[0]?.rows).toHaveLength(128);
  expect(states[0]?.rows.some((row) => row.runId === "workflow")).toBe(false);
  const completed = { ...workflow, children: [{ ...step, state: "complete" as const }, otherStep] };
  const targets = view.background(owner, [completed, ...otherWorkflows], false);
  const target =
    targets.find(
      (candidate) => candidate.asyncId === "workflow" && candidate.childId === "step:0",
    ) ?? missingValue("Expected completed step capture target");
  view.captureIfCurrent(target, {
    capturedAt: 10,
    finalOutput: "child output",
    status: "captured",
  });

  const rows = states.at(-1)?.rows ?? missingValue("Expected a published view");
  const parent = rows.find((row) => row.runId === "workflow");
  expect(rows.find((row) => row.id === target.id)).toMatchObject({
    capture: { finalOutput: "child output" },
    parentId: parent?.id,
    state: "complete",
  });
  expect(parent).toBeDefined();
  expect(states).toHaveLength(3);
  view.background(owner, [completed, ...otherWorkflows], false);
  expect(states).toHaveLength(3);
});

it("publishes all twenty useful emoji capture summaries inside the complete JSON budget", () => {
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  for (let i = 0; i < 20; i += 1) {
    const target =
      view.background(owner, [{ ...node, id: `run-${i}`, state: "complete" }], false)[0] ??
      missingValue("Expected a non-null value");
    view.captureIfCurrent(target, {
      capturedAt: 1,
      finalOutput: "answer 😀".repeat(800),
      messages: Array.from({ length: 20 }, () => ({
        kind: "text",
        role: "assistant",
        text: "detail 😀".repeat(100),
      })),
      status: "captured",
      task: "task 😀".repeat(200),
    });
  }
  const last = states.at(-1) ?? missingValue("Expected states.at(-1)");
  expect(last.rows).toHaveLength(20);
  expect(last.omitted).toBe(0);
  expect(
    last.rows.every(
      (row) =>
        row.capture?.task?.startsWith("task ") && row.capture?.finalOutput?.includes("answer"),
    ),
  ).toBe(true);
  expect(last.rows.some((row) => row.capture?.truncated?.finalOutput)).toBe(true);
  expect(last.rows.some((row) => (row.capture?.truncated?.messages ?? 0) > 0)).toBe(true);
  for (const state of states) {
    expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThanOrEqual(65_536);
  }
  expect(restoreViewHistory([last])).toEqual(last);
  expect(restoreViewHistory([restoreViewHistory([last])])).toEqual(last);
});

it("keeps legacy-readable exact boundary and escape-heavy history but fits its replay output", () => {
  const view = createViewStore(
    () => {},
    () => 1,
  );
  const target =
    view.background(owner, [{ ...node, state: "complete" }], false)[0] ??
    missingValue("Expected a non-null value");
  const state = view.snapshot();
  (state.rows[0] ?? missingValue("Expected state.rows[0]")).capture = {
    capturedAt: 1,
    finalOutput: "",
    status: "captured",
  };
  const rows = Array.from({ length: 11 }, (_, i) => ({
    ...(state.rows[0] ?? missingValue("Expected state.rows[0]")),
    capture: { capturedAt: 1, finalOutput: "x".repeat(5500), status: "captured" as const },
    id: `${target.id}-${i}`,
  }));
  const exact = { ...state, rows };
  (rows[0] ?? missingValue("Expected rows[0]")).capture.finalOutput += "x".repeat(
    65_536 - Buffer.byteLength(JSON.stringify(exact)),
  );
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(65_536);
  expect(boundedValue(exact, VIEW_BYTES)).toBe(true);
  expect(restoreViewHistory([exact])).toEqual(exact);
  (rows[0] ?? missingValue("Expected rows[0]")).capture.finalOutput += "x";
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(65_537);
  expect(boundedValue(exact, VIEW_BYTES)).toBe(false);
  const replay =
    restoreViewHistory([exact]) ?? missingValue("Expected restoreViewHistory([exact])");
  expect(replay.rows).toHaveLength(11);
  expect(Buffer.byteLength(JSON.stringify(replay))).toBeLessThanOrEqual(65_536);
  for (const row of rows) {
    row.capture.finalOutput = '\u0000"\\😀'.repeat(1000);
  }
  const escaped =
    restoreViewHistory([{ ...exact, rows }]) ?? missingValue("Expected a non-null value");
  expect(escaped.rows).toHaveLength(11);
  expect(Buffer.byteLength(JSON.stringify(escaped))).toBeLessThanOrEqual(65_536);
  expect(JSON.stringify(escaped)).not.toMatch(
    /\\u[dD][89aAbB][0-9a-fA-F]{2}|\\u[dD][c-fC-F][0-9a-fA-F]{2}/u,
  );
});

it("uses a fixed progress deadline without starvation and flushes terminal and late capture changes", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  view.background(owner, [node], false);
  expect(states).toHaveLength(1);
  for (let i = 0; i < 10; i += 1) {
    view.background(owner, [{ ...node, label: `progress-${i}` }], false);
    vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS / 10 - 10);
  }
  expect(states).toHaveLength(1);
  vi.advanceTimersByTime(100);
  expect(states).toHaveLength(2);
  expect(
    (
      (states[1] ?? missingValue("Expected states[1]")).rows[0] ??
      missingValue("Expected a non-null value")
    ).label,
  ).toBe("progress-9");
  const target =
    view.background(owner, [{ ...node, state: "complete" }], false)[0] ??
    missingValue("Expected a non-null value");
  expect(states).toHaveLength(3);
  view.captureIfCurrent(target, { capturedAt: 2, finalOutput: "final answer", status: "captured" });
  expect(
    (
      (states.at(-1) ?? missingValue("Expected states.at(-1)")).rows[0] ??
      missingValue("Expected a non-null value")
    ).capture?.finalOutput,
  ).toBe("final answer");
  expect(states).toHaveLength(4);
  view.captureIfCurrent(target, { capturedAt: 3, finalOutput: "final answer", status: "captured" });
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS * 2);
  expect(states).toHaveLength(4);
  view.captureIfCurrent(target, {
    capturedAt: 4,
    finalOutput: "updated final answer",
    status: "captured",
  });
  expect(states).toHaveLength(5);
});

it("flushes current progress on old disposal without overwriting the replacement assessment", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  view.background(owner, [node], false);
  const replacement = { ...owner, generation: 2 };
  view.background(replacement, [{ ...node, label: "replacement" }], false);
  view.dispose(owner, "replacement");
  expect(states.at(-1)).toMatchObject({
    availability: "available",
    reason: "",
    rows: [{ generation: 2, label: "replacement", state: "running" }],
  });
  view.dispose(replacement, "exit");
  expect(states.at(-1)).toMatchObject({
    availability: "unavailable",
    rows: [{ incomplete: true, state: "unknown" }],
  });
  const count = states.length;
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS * 2);
  expect(states).toHaveLength(count);
});

it("retries an identical receipt after a thrown publication instead of remembering an undelivered state", () => {
  let reject = true;
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => {
      if (reject) {
        throw new Error("offline");
      }
      states.push(state);
    },
    () => 1,
  );
  expect(() => view.background(owner, [{ ...node, state: "complete" }], false)).toThrow("offline");
  reject = false;
  view.background(owner, [{ ...node, state: "complete" }], false);
  expect(states).toHaveLength(1);
  expect(
    (
      (states[0] ?? missingValue("Expected states[0]")).rows[0] ??
      missingValue("Expected a non-null value")
    ).state,
  ).toBe("complete");
});

it("does not revive budget-omitted messages or empty task and output excerpts during history merges", () => {
  const view = createViewStore(
    () => {},
    () => 1,
  );
  view.background(owner, [{ ...node, state: "complete" }], false);
  const newer = view.snapshot();
  (newer.rows[0] ?? missingValue("Expected newer.rows[0]")).capture = {
    capturedAt: 2,
    finalOutput: "",
    messages: [],
    status: "captured",
    task: "",
    truncated: { finalOutput: true, messages: 2, task: true },
  };
  const older = structuredClone(newer);
  (older.rows[0] ?? missingValue("Expected older.rows[0]")).capture = {
    capturedAt: 1,
    finalOutput: "old output",
    messages: [{ kind: "text", role: "assistant", text: "old message" }],
    status: "captured",
    task: "old task",
  };
  expect(
    (
      (restoreViewHistory([newer, older]) ?? missingValue("Expected a non-null value")).rows[0] ??
      missingValue("Expected a non-null value")
    ).capture,
  ).toEqual((newer.rows[0] ?? missingValue("Expected newer.rows[0]")).capture);
});
