import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { createViewStore, LIVE_PUBLISH_INTERVAL_MS } from "./view-store.js";
import type { ViewState } from "../../subagents-contract.js";

const owner = { generation: 1, sessionFile: "/owned/session", sessionId: "pi" };
const node = { id: "r", kind: "subagent", label: "reader", state: "running" } as const;
afterEach(() => vi.useRealTimers());

it("ignores timestamp-only receipt floods without postponing changed progress", () => {
  vi.useFakeTimers();
  let now = 1;
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => {
      const previous = now;
      now += 1;
      return previous;
    },
  );
  view.background(owner, [node], false);
  for (let i = 0; i < 1000; i += 1) {
    view.background(owner, [node], false);
  }
  expect(states).toHaveLength(1);
  for (let wave = 0; wave < 3; wave += 1) {
    for (let i = 0; i < 20; i += 1) {
      view.background(owner, [{ ...node, label: `wave-${wave}-${i}` }], false);
      vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS / 20);
    }
    expect(states).toHaveLength(wave + 2);
    expect(
      (
        (states.at(-1) ?? missingValue("Expected states.at(-1)")).rows[0] ??
        missingValue("Expected a non-null value")
      ).label,
    ).toBe(`wave-${wave}-19`);
  }
  expect(
    (
      (states[0] ?? missingValue("Expected states[0]")).rows[0] ??
      missingValue("Expected a non-null value")
    ).label,
  ).toBe("reader");
  view.dispose(owner, "exit");
});

const details = (text: string) => ({
  mode: "single",
  results: [{ agent: "reader", exitCode: 0, finalOutput: text, index: 0, task: "task" }],
  runId: "fg",
});

it("flushes foreground final receipts and changed unavailable assessments immediately", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  view.foreground(owner, details("partial"), false);
  view.foreground(owner, details("more partial"), false);
  expect(states).toHaveLength(1);
  view.foreground(owner, details("final answer"), true);
  expect(states).toHaveLength(2);
  expect((states.at(-1) ?? missingValue("Expected states.at(-1)")).rows[0]).toMatchObject({
    capture: { finalOutput: "final answer" },
    state: "complete",
  });
  view.background(owner, [node], false);
  view.availability("unavailable", "Current read failed", owner);
  expect(states.at(-1)).toMatchObject({
    availability: "unavailable",
    reason: "Current read failed",
  });
  expect(
    (states.at(-1) ?? missingValue("Expected states.at(-1)")).rows.map((row) => row.runId),
  ).toEqual(["fg", "r"]);
  const count = states.length;
  view.availability("unavailable", "Current read failed", owner);
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS * 2);
  expect(states).toHaveLength(count);
});

it("deduplicates timestamp-only capture refreshes while publishing meaningful capture changes", () => {
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  const target =
    view.background(owner, [{ ...node, state: "complete" }], false)[0] ??
    missingValue("Expected a non-null value");
  const capture = {
    capturedAt: 2,
    finalOutput: "answer",
    resolvedModel: { capturedAt: 2, model: "m", provider: "p" },
    status: "captured" as const,
  };
  view.captureIfCurrent(target, capture);
  view.captureIfCurrent(target, capture);
  view.captureIfCurrent(target, {
    ...capture,
    capturedAt: 3,
    resolvedModel: { ...capture.resolvedModel, capturedAt: 3 },
  });
  expect(states).toHaveLength(2);
  view.captureIfCurrent(target, {
    ...capture,
    resolvedModel: { capturedAt: 4, model: "m2", provider: "p" },
  });
  expect(states).toHaveLength(3);
  view.captureIfCurrent(target, { capturedAt: 5, status: "timeout" });
  view.captureIfCurrent(target, { capturedAt: 6, status: "timeout" });
  expect(states).toHaveLength(4);
  expect(
    (
      (states.at(-1) ?? missingValue("Expected states.at(-1)")).rows[0] ??
      missingValue("Expected a non-null value")
    ).capture,
  ).toMatchObject({
    attemptedAt: 5,
    capturedAt: 2,
    finalOutput: "answer",
    resolvedModel: { capturedAt: 4, model: "m2", provider: "p" },
    status: "timeout",
  });
});

it("retires an evicted store and blocks its timer, late captures, disposal and owner callbacks", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const old = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  const target =
    old.background(owner, [node], false)[0] ?? missingValue("Expected a non-null value");
  old.background(owner, [{ ...node, label: "pending old" }], false);
  old.retire();
  const replacement = createViewStore(
    (state) => states.push(state),
    () => 2,
  );
  replacement.background({ ...owner, generation: 2 }, [{ ...node, label: "replacement" }], false);
  old.captureIfCurrent(target, { capturedAt: 3, finalOutput: "late", status: "captured" });
  old.capture(target.id, { capturedAt: 3, finalOutput: "late", status: "captured" });
  old.availability("unavailable", "late", owner);
  old.dispose(owner, "exit");
  old.background(owner, [{ ...node, state: "complete" }], false);
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS * 2);
  expect(states).toHaveLength(2);
  expect(states[1] ?? missingValue("Expected states[1]")).toMatchObject({
    availability: "available",
    rows: [{ generation: 2, label: "replacement" }],
  });
  replacement.dispose({ ...owner, generation: 2 }, "exit");
});

it("scopes disposal and late availability to the exact owner, including session identity", () => {
  vi.useFakeTimers();
  const states: ViewState[] = [];
  const view = createViewStore(
    (state) => states.push(state),
    () => 1,
  );
  const other = { ...owner, sessionId: "other" };
  const target =
    view.background(owner, [node], false)[0] ?? missingValue("Expected a non-null value");
  view.background(other, [node], false);
  view.dispose(owner, "replacement");
  view.availability("unavailable", "late old failure", owner);
  view.captureIfCurrent(target, { capturedAt: 2, finalOutput: "late", status: "captured" });
  expect(states.at(-1)).toMatchObject({ availability: "available", reason: "" });
  expect(
    view.snapshot().rows.map((row) => [row.sessionId, row.state, row.capture?.finalOutput]),
  ).toEqual([
    ["pi", "unknown", undefined],
    ["other", "running", undefined],
  ]);
  view.dispose(other, "exit");
  const count = states.length;
  vi.advanceTimersByTime(LIVE_PUBLISH_INTERVAL_MS * 2);
  expect(states).toHaveLength(count);
});
