import type { RunNode } from "./protocol.js";
import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { createViewStore } from "./view-store.js";
import { parseViewState } from "../../subagents-contract.js";

const owner = { sessionId: "pi", sessionFile: "/owned/session", generation: 1 };

it("preserves both maximum-length activity fields and legacy version-1 activity", () => {
  const view = createViewStore(
    () => {},
    () => 10,
  );
  view.background(
    owner,
    [
      {
        id: "bounded",
        kind: "subagent",
        label: "reader",
        state: "running",
        activity: { state: "界".repeat(160), currentTool: "工".repeat(160) },
      },
    ],
    false,
  );
  const state = view.snapshot();
  const activity =
    'Last observed activity: "' + "界".repeat(160) + '" · Reported tool: ' + "工".repeat(160);
  expect(state).toMatchObject({
    availability: "available",
    omitted: 0,
    rows: [{ state: "running", activity }],
  });
  expect(activity.length).toBeLessThanOrEqual(384);
  expect(parseViewState(state)).toEqual(state);
  const withActivity = (value: string) => ({
    ...state,
    rows: [{ ...(state.rows[0] ?? missingValue("Expected state.rows[0]")), activity: value }],
  });
  expect(
    (parseViewState(withActivity("bash"))?.rows[0] ?? missingValue("Expected a non-null value"))
      .activity,
  ).toBe("bash");
  expect(
    (
      parseViewState(withActivity("x".repeat(384)))?.rows[0] ??
      missingValue("Expected a non-null value")
    ).activity,
  ).toHaveLength(384);
  expect(parseViewState(withActivity("x".repeat(385)))).toBeUndefined();
});
it("keeps parent-scoped steps, canonical nested identities and known outcomes on capture errors", () => {
  const v = createViewStore(
    () => {},
    () => 10,
  );
  const tree = {
    id: "root",
    kind: "workflow",
    label: "review",
    state: "complete",
    children: [
      {
        id: "step:0",
        kind: "step",
        label: "outer",
        state: "complete",
        children: [
          {
            id: "child",
            kind: "subagent",
            label: "nested",
            state: "running",
            activity: { state: "needs_attention", currentTool: "bash" },
            children: [{ id: "step:0", kind: "step", label: "inner", state: "running" }],
          },
        ],
      },
    ],
  };
  const targets = v.background(owner, [tree as never], false);
  expect(v.snapshot().rows).toHaveLength(4);
  expect(new Set(v.snapshot().rows.map((r) => r.id)).size).toBe(4);
  expect(targets.find((t) => t.childId === "step:0" && t.asyncId === "child")).toBeDefined();
  v.capture((targets[0] ?? missingValue("Expected targets[0]")).id, {
    status: "timeout",
    capturedAt: 10,
    reason: "No reply",
  });
  expect(
    (v.snapshot().rows.find((r) => r.runId === "root") ?? missingValue("Expected a non-null value"))
      .state,
  ).toBe("complete");
  expect(v.snapshot().rows.find((r) => r.runId === "child")).toMatchObject({
    state: "running",
    activity: "Last observed activity: Needs attention · Reported tool: bash",
  });
});
it("foreground partial/final rows use published indices, not positions, and preserve output on disposal", () => {
  const v = createViewStore(
    () => {},
    () => 10,
  );
  const details = {
    mode: "parallel",
    runId: "fg",
    results: [{ index: 4, agent: "a", task: "task", finalOutput: "answer", exitCode: 0 }],
  };
  v.foreground(owner, details, false);
  const id = (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).id;
  v.foreground(owner, details, true);
  expect(v.snapshot().rows).toHaveLength(1);
  expect(v.snapshot().rows[0]).toMatchObject({
    id,
    state: "complete",
    capture: { finalOutput: "answer" },
  });
  v.dispose(owner, "exit");
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture?.finalOutput,
  ).toBe("answer");
});
it("coalesces equal snapshots, preserves capture time on failure and stays within the state budget", () => {
  let clock = 1;
  const states: unknown[] = [];
  const v = createViewStore(
    (s) => states.push(s),
    () => clock,
  );
  const node = { id: "root", kind: "subagent", label: "reviewer", state: "complete" } as const;
  const targets = v.background(owner, [node], false);
  clock = 2;
  v.background(owner, [node], false);
  expect(states).toHaveLength(1);
  v.capture((targets[0] ?? missingValue("Expected targets[0]")).id, {
    status: "captured",
    capturedAt: 1,
    finalOutput: "answer",
  });
  v.capture((targets[0] ?? missingValue("Expected targets[0]")).id, {
    status: "timeout",
    capturedAt: 2,
    reason: "No reply",
  });
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    capturedAt: 1,
    attemptedAt: 2,
    finalOutput: "answer",
  });
  for (let i = 0; i < 150; i += 1) {
    v.background(owner, [{ ...node, id: `r${i}` }], false);
  }
  expect(v.snapshot().rows.length).toBeLessThanOrEqual(128);
  expect(v.snapshot().omitted).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(v.snapshot()))).toBeLessThanOrEqual(256 * 1024);
});
it("does not guess the owner of materialized inner workflow lanes with repeated keys", () => {
  const v = createViewStore(
    () => {},
    () => 1,
  );
  const roots = [
    {
      id: "outer",
      kind: "workflow",
      label: "outer",
      state: "complete",
      children: [
        {
          id: "lane",
          kind: "step",
          label: "materialized",
          state: "complete",
          children: [{ id: "same-key", kind: "step", label: "inner", state: "complete" }],
        },
        { id: "same-key", kind: "step", label: "outer different output", state: "complete" },
      ],
    },
  ] as const;
  const targets = v.background(owner, roots as unknown as RunNode[], false);
  expect(targets.filter((t) => t.childId === "same-key")).toHaveLength(1);
  const outerTarget =
    targets.find((t) => t.childId === "same-key") ?? missingValue("Expected a non-null value");
  v.capture(outerTarget.id, {
    status: "captured",
    capturedAt: 1,
    finalOutput: "outer answer, not the inner result",
  });
  expect(v.snapshot().rows.find((r) => r.label === "inner")?.capture?.finalOutput).toBeUndefined();
  expect(
    v.snapshot().rows.find((r) => r.label === "outer different output")?.capture?.finalOutput,
  ).toContain("outer answer");
  expect(v.snapshot().rows.find((r) => r.label === "inner")?.capture).toMatchObject({
    status: "unavailable",
  });
});

it("preserves foreground enrichment when newer detail lacks it, and isolates sessions", () => {
  let clock = 2;
  const v = createViewStore(
    () => {},
    () => clock,
  );
  const details = {
    mode: "single",
    runId: "r",
    results: [
      {
        index: 0,
        agent: "a",
        exitCode: 0,
        task: "task",
        finalOutput: "answer",
        messages: [
          { role: "assistant", provider: "child-provider", model: "child-model", content: "text" },
          { role: "toolResult", toolName: "bash", isError: true, content: "denied" },
        ],
      },
    ],
  };
  v.foreground(owner, details, true);
  const id = (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).id;
  const model = { provider: "child-provider", model: "child-model", capturedAt: 2 };
  clock = 10;
  v.foreground(owner, { ...details, results: [{ index: 0, agent: "a", exitCode: 0 }] }, true);
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    resolvedModel: model,
    capturedAt: 10,
    finalOutput: "answer",
  });
  v.capture(id, { status: "timeout", capturedAt: 12 });
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    resolvedModel: model,
    capturedAt: 10,
    attemptedAt: 12,
    messages: [{ kind: "text" }, { name: "bash", isError: true }],
  });
  v.foreground(
    { ...owner, sessionId: "other" },
    { ...details, results: [{ index: 0, agent: "a" }] },
    true,
  );
  expect(
    (
      (
        v.snapshot().rows.find((r) => r.sessionId === "other") ??
        missingValue("Expected a non-null value")
      ).capture ?? missingValue("Expected a non-null value")
    ).resolvedModel,
  ).toBeUndefined();
});

it("rejects late captures for the same row ID in a newer generation and retains original model times", () => {
  const view = createViewStore(
    () => {},
    () => 20,
  );
  const node = {
    id: "run",
    kind: "subagent" as const,
    label: "reader",
    state: "complete" as const,
  };
  const old = view.background(owner, [node], false)[0] ?? missingValue("Expected a non-null value");
  view.background({ ...owner, generation: 2 }, [node], false);
  view.captureIfCurrent(old, {
    status: "captured",
    capturedAt: 1,
    resolvedModel: { provider: "old", model: "old", capturedAt: 1 },
  });
  expect(
    (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).capture,
  ).toBeUndefined();
  const target = { ...old, generation: 2 };
  const model = { provider: "new", model: "new", capturedAt: 8 };
  view.captureIfCurrent(target, {
    status: "captured",
    capturedAt: 10,
    resolvedModel: model,
    finalOutput: "answer",
  });
  view.captureIfCurrent(target, { status: "timeout", capturedAt: 20 });
  expect(
    (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).capture,
  ).toMatchObject({
    resolvedModel: model,
    capturedAt: 10,
    attemptedAt: 20,
    finalOutput: "answer",
  });
});
