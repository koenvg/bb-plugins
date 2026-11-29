import type { RunNode } from "./protocol.js";
import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { createViewStore } from "./view-store.js";
import { parseViewState } from "../../subagents-contract.js";

const owner = { generation: 1, sessionFile: "/owned/session", sessionId: "pi" };

it("preserves both maximum-length activity fields and legacy version-1 activity", () => {
  const view = createViewStore(
    () => {},
    () => 10,
  );
  view.background(
    owner,
    [
      {
        activity: { currentTool: "工".repeat(160), state: "界".repeat(160) },
        id: "bounded",
        kind: "subagent",
        label: "reader",
        state: "running",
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
    rows: [{ activity, state: "running" }],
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
    children: [
      {
        children: [
          {
            activity: { currentTool: "bash", state: "needs_attention" },
            children: [{ id: "step:0", kind: "step", label: "inner", state: "running" }],
            id: "child",
            kind: "subagent",
            label: "nested",
            state: "running",
          },
        ],
        id: "step:0",
        kind: "step",
        label: "outer",
        state: "complete",
      },
    ],
    id: "root",
    kind: "workflow",
    label: "review",
    state: "complete",
  };
  const targets = v.background(owner, [tree as never], false);
  expect(v.snapshot().rows).toHaveLength(4);
  expect(new Set(v.snapshot().rows.map((r) => r.id)).size).toBe(4);
  expect(targets.find((t) => t.childId === "step:0" && t.asyncId === "child")).toBeDefined();
  v.capture((targets[0] ?? missingValue("Expected targets[0]")).id, {
    capturedAt: 10,
    reason: "No reply",
    status: "timeout",
  });
  expect(
    (v.snapshot().rows.find((r) => r.runId === "root") ?? missingValue("Expected a non-null value"))
      .state,
  ).toBe("complete");
  expect(v.snapshot().rows.find((r) => r.runId === "child")).toMatchObject({
    activity: "Last observed activity: Needs attention · Reported tool: bash",
    state: "running",
  });
});
it("foreground partial/final rows use published indices, not positions, and preserve output on disposal", () => {
  const v = createViewStore(
    () => {},
    () => 10,
  );
  const details = {
    mode: "parallel",
    results: [{ agent: "a", exitCode: 0, finalOutput: "answer", index: 4, task: "task" }],
    runId: "fg",
  };
  v.foreground(owner, details, false);
  const id = (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).id;
  v.foreground(owner, details, true);
  expect(v.snapshot().rows).toHaveLength(1);
  expect(v.snapshot().rows[0]).toMatchObject({
    capture: { finalOutput: "answer" },
    id,
    state: "complete",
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
    capturedAt: 1,
    finalOutput: "answer",
    status: "captured",
  });
  v.capture((targets[0] ?? missingValue("Expected targets[0]")).id, {
    capturedAt: 2,
    reason: "No reply",
    status: "timeout",
  });
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    attemptedAt: 2,
    capturedAt: 1,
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
      children: [
        {
          children: [{ id: "same-key", kind: "step", label: "inner", state: "complete" }],
          id: "lane",
          kind: "step",
          label: "materialized",
          state: "complete",
        },
        { id: "same-key", kind: "step", label: "outer different output", state: "complete" },
      ],
      id: "outer",
      kind: "workflow",
      label: "outer",
      state: "complete",
    },
  ] as const;
  const targets = v.background(owner, roots as unknown as RunNode[], false);
  expect(targets.filter((t) => t.childId === "same-key")).toHaveLength(1);
  const outerTarget =
    targets.find((t) => t.childId === "same-key") ?? missingValue("Expected a non-null value");
  v.capture(outerTarget.id, {
    capturedAt: 1,
    finalOutput: "outer answer, not the inner result",
    status: "captured",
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
    results: [
      {
        agent: "a",
        exitCode: 0,
        finalOutput: "answer",
        index: 0,
        messages: [
          { content: "text", model: "child-model", provider: "child-provider", role: "assistant" },
          { content: "denied", isError: true, role: "toolResult", toolName: "bash" },
        ],
        task: "task",
      },
    ],
    runId: "r",
  };
  v.foreground(owner, details, true);
  const id = (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).id;
  const model = { capturedAt: 2, model: "child-model", provider: "child-provider" };
  clock = 10;
  v.foreground(owner, { ...details, results: [{ agent: "a", exitCode: 0, index: 0 }] }, true);
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    capturedAt: 10,
    finalOutput: "answer",
    resolvedModel: model,
  });
  v.capture(id, { capturedAt: 12, status: "timeout" });
  expect(
    (v.snapshot().rows[0] ?? missingValue("Expected v.snapshot().rows[0]")).capture,
  ).toMatchObject({
    attemptedAt: 12,
    capturedAt: 10,
    messages: [{ kind: "text" }, { isError: true, name: "bash" }],
    resolvedModel: model,
  });
  v.foreground(
    { ...owner, sessionId: "other" },
    { ...details, results: [{ agent: "a", index: 0 }] },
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
    capturedAt: 1,
    resolvedModel: { capturedAt: 1, model: "old", provider: "old" },
    status: "captured",
  });
  expect(
    (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).capture,
  ).toBeUndefined();
  const target = { ...old, generation: 2 };
  const model = { capturedAt: 8, model: "new", provider: "new" };
  view.captureIfCurrent(target, {
    capturedAt: 10,
    finalOutput: "answer",
    resolvedModel: model,
    status: "captured",
  });
  view.captureIfCurrent(target, { capturedAt: 20, status: "timeout" });
  expect(
    (view.snapshot().rows[0] ?? missingValue("Expected view.snapshot().rows[0]")).capture,
  ).toMatchObject({
    attemptedAt: 20,
    capturedAt: 10,
    finalOutput: "answer",
    resolvedModel: model,
  });
});
