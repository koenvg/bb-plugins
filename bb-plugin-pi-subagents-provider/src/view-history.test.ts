import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { restoreViewHistory } from "./view-history.js";

const state = (rows: unknown[]) => ({
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 0,
  reason: "",
  rows,
  updatedAt: 1,
  version: 1,
});
const row = {
  generation: 1,
  id: "owned",
  incomplete: false,
  kind: "subagent",
  label: "reviewer",
  observedAt: 1,
  runId: "r",
  sessionId: "pi",
  source: "background",
  state: "complete",
};
it("restores final output and original capture time after refresh, missing artifacts and replacement", () => {
  const before = state([
    { ...row, capture: { capturedAt: 1, finalOutput: "answer", status: "captured" } },
  ]);
  const after = state([
    {
      ...row,
      capture: { capturedAt: 20, reason: "Missing artifact", status: "unavailable" },
      generation: 2,
    },
  ]);
  const savedHistory = JSON.stringify([after, before]);
  const restored =
    restoreViewHistory(JSON.parse(savedHistory)) ?? missingValue("Expected a non-null value");
  expect((restored.rows[0] ?? missingValue("Expected restored.rows[0]")).capture).toMatchObject({
    attemptedAt: 20,
    capturedAt: 1,
    finalOutput: "answer",
    status: "unavailable",
  });
  expect((restored.rows[0] ?? missingValue("Expected restored.rows[0]")).state).toBe("complete");
});
it("preserves older terminal evidence but does not fabricate survival of an absent live child", () => {
  const restored =
    restoreViewHistory([state([]), state([{ ...row, state: "running" }])]) ??
    missingValue("Expected a non-null value");
  expect(restored.rows[0]).toMatchObject({ incomplete: true, state: "unknown" });
  expect(restoreViewHistory([{ ...state([]), version: 2 }])).toBeUndefined();
});

it("retains enriched model provenance and tools through failed and successful newer captures", () => {
  const model = { capturedAt: 2, model: "child-model", provider: "child-provider" };
  const messages = [
    { isError: true, kind: "toolResult", name: "bash", role: "toolResult", text: "failed" },
  ];
  const old = state([
    {
      ...row,
      capture: {
        capturedAt: 2,
        finalOutput: "answer",
        messages,
        resolvedModel: model,
        status: "captured",
        task: "task",
        truncated: { finalOutput: true, messages: 3, task: true },
      },
    },
  ]);
  for (const capture of [
    { capturedAt: 10, status: "timeout" },
    {
      capturedAt: 10,
      messages: [],
      status: "captured",
      truncated: { finalOutput: false, messages: 0, task: false },
    },
  ]) {
    const restored =
      (
        (
          restoreViewHistory([state([{ ...row, capture }]), old]) ??
          missingValue("Expected a non-null value")
        ).rows[0] ?? missingValue("Expected a non-null value")
      ).capture ?? missingValue("Expected a non-null value");
    expect(restored).toMatchObject({
      finalOutput: "answer",
      messages,
      resolvedModel: model,
      task: "task",
      truncated: { finalOutput: true, messages: 3, task: true },
    });
    expect(restored.capturedAt).toBe(capture.status === "timeout" ? 2 : 10);
    expect(restored.attemptedAt).toBe(capture.status === "timeout" ? 10 : undefined);
  }
  const replacement = { ...model, capturedAt: 12, model: "new-model" };
  expect(
    (
      (
        (
          restoreViewHistory([
            state([
              {
                ...row,
                capture: { capturedAt: 12, resolvedModel: replacement, status: "captured" },
              },
            ]),
            old,
          ]) ?? missingValue("Expected a non-null value")
        ).rows[0] ?? missingValue("Expected a non-null value")
      ).capture ?? missingValue("Expected a non-null value")
    ).resolvedModel,
  ).toEqual(replacement);
});

it.each(["timeout", "captured"] as const)(
  "keeps the newest accepted capture time across three events with an older %s capture",
  (oldestStatus) => {
    const oldest = state([
      {
        ...row,
        capture: {
          capturedAt: 3,
          status: oldestStatus,
          ...(oldestStatus === "captured" ? { finalOutput: "older answer" } : {}),
        },
      },
    ]);
    const accepted = state([
      {
        ...row,
        capture: {
          capturedAt: 10,
          finalOutput: "new answer",
          resolvedModel: { capturedAt: 10, model: "child-model", provider: "child-provider" },
          status: "captured",
        },
      },
    ]);
    const failed = state([
      {
        ...row,
        capture: {
          attemptedAt: 12,
          capturedAt: 10,
          finalOutput: "new answer",
          reason: "No reply",
          resolvedModel: { capturedAt: 10, model: "child-model", provider: "child-provider" },
          status: "timeout",
        },
        generation: 2,
        label: "newest identity",
        observedAt: 12,
      },
    ]);
    const restored =
      restoreViewHistory([failed, accepted, oldest]) ?? missingValue("Expected a non-null value");
    expect((restored.rows[0] ?? missingValue("Expected restored.rows[0]")).capture).toMatchObject({
      attemptedAt: 12,
      capturedAt: 10,
      finalOutput: "new answer",
      reason: "No reply",
      resolvedModel: { capturedAt: 10, model: "child-model", provider: "child-provider" },
      status: "timeout",
    });
    expect(restored.rows[0]).toMatchObject({
      generation: 2,
      label: "newest identity",
      observedAt: 12,
      state: "complete",
    });
  },
);

it("keeps only task text and its clipping flag from the previous reader snapshot", () => {
  const previous =
    restoreViewHistory([
      state([
        {
          ...row,
          capture: {
            capturedAt: 1,
            finalOutput: "Old output",
            messages: [{ kind: "text", role: "assistant", text: "Old transcript" }],
            resolvedModel: { capturedAt: 1, model: "old", provider: "old" },
            status: "captured",
            task: "Previously captured task",
            truncated: { finalOutput: true, messages: 5, task: true },
          },
        },
      ]),
    ]) ?? missingValue("Expected a non-null value");
  const current = state([
    {
      ...row,
      capture: {
        attemptedAt: 20,
        capturedAt: 10,
        reason: "No reply",
        status: "timeout",
        truncated: { finalOutput: false, messages: 2, task: false },
      },
      observedAt: 20,
      state: "failed",
    },
  ]);
  const result =
    restoreViewHistory([current], previous) ?? missingValue("Expected a non-null value");
  expect(result.rows[0]).toMatchObject({ observedAt: 20, state: "failed" });
  expect((result.rows[0] ?? missingValue("Expected result.rows[0]")).capture).toEqual({
    attemptedAt: 20,
    capturedAt: 10,
    reason: "No reply",
    status: "timeout",
    task: "Previously captured task",
    truncated: { finalOutput: false, messages: 2, task: true },
  });
  expect(
    (
      (
        restoreViewHistory([state([{ ...row }])], previous) ??
        missingValue("Expected a non-null value")
      ).rows[0] ?? missingValue("Expected a non-null value")
    ).capture,
  ).toEqual({
    capturedAt: 1,
    status: "not-captured",
    task: "Previously captured task",
    truncated: { finalOutput: false, messages: 0, task: true },
  });
  for (const task of ["New task", ""]) {
    const next = state([{ ...row, capture: { capturedAt: 30, status: "captured", task } }]);
    expect(
      (
        (restoreViewHistory([next], result) ?? missingValue("Expected a non-null value")).rows[0] ??
        missingValue("Expected a non-null value")
      ).capture,
    ).toEqual({
      capturedAt: 30,
      status: "captured",
      task,
    });
  }
});

it("drops absent rows and does not attribute repeated local step IDs to another run or session", () => {
  const previous =
    restoreViewHistory([
      state([{ ...row, capture: { capturedAt: 1, status: "captured", task: "Original task" } }]),
    ]) ?? missingValue("Expected a non-null value");
  expect(
    (restoreViewHistory([state([])], previous) ?? missingValue("Expected a non-null value")).rows,
  ).toEqual([]);
  expect(restoreViewHistory([], previous)).toBeUndefined();
  expect(restoreViewHistory([{ ...state([]), version: 2 }], previous)).toBeUndefined();
  for (const identity of [
    { id: "other-run/step:0" },
    { sessionId: "other-session" },
    { runId: "other-run" },
  ]) {
    const result =
      restoreViewHistory([state([{ ...row, ...identity }])], previous) ??
      missingValue("Expected a non-null value");
    expect(result.rows).toHaveLength(1);
    expect((result.rows[0] ?? missingValue("Expected result.rows[0]")).capture).toBeUndefined();
  }
  const removed =
    restoreViewHistory([state([])], previous) ?? missingValue("Expected a non-null value");
  expect(
    (
      (restoreViewHistory([state([row])], removed) ?? missingValue("Expected a non-null value"))
        .rows[0] ?? missingValue("Expected a non-null value")
    ).capture,
  ).toBeUndefined();
});

it("preserves row metadata and useful excerpts within the publication budget after retaining attribution", () => {
  const rows = Array.from({ length: 64 }, (_, index) => ({ ...row, id: `row-${index}` }));
  const previous =
    restoreViewHistory([
      state(
        rows.map((item) => ({
          ...item,
          capture: { capturedAt: 1, status: "captured", task: "t".repeat(2000) },
        })),
      ),
    ]) ?? missingValue("Expected a non-null value");
  const current = state(
    rows.map((item) => ({
      ...item,
      capture: { capturedAt: 2, finalOutput: "o".repeat(3000), status: "captured" },
    })),
  );
  expect(previous.rows).toHaveLength(64);
  expect(
    (restoreViewHistory([current]) ?? missingValue("Expected restoreViewHistory([current])")).rows,
  ).toHaveLength(64);
  const retained =
    restoreViewHistory([current], previous) ?? missingValue("Expected a non-null value");
  expect(retained.rows).toHaveLength(64);
  expect(retained.omitted).toBe(0);
  expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThanOrEqual(65_536);
  expect((retained.rows[0] ?? missingValue("Expected retained.rows[0]")).capture).toMatchObject({
    finalOutput: "o".repeat(512),
    task: "t".repeat(128),
    truncated: { finalOutput: true, messages: 0, task: true },
  });
  expect(restoreViewHistory([retained], retained)).toEqual(retained);
  const large =
    restoreViewHistory(
      [
        state(Array.from({ length: 128 }, (_, index) => ({ ...row, id: `new-${index}` }))),
        state([row]),
      ],
      previous,
    ) ?? missingValue("Expected a non-null value");
  expect(large.rows).toHaveLength(128);
  expect(large.omitted).toBe(1);
});
