import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { fitViewState } from "./view-budget.js";
import { parseViewState } from "./subagents-contract.js";
import type { ViewRow, ViewState } from "./subagents-contract.js";

const row: ViewRow = {
  generation: 1,
  id: "run",
  incomplete: false,
  kind: "subagent",
  label: "reader",
  observedAt: 1,
  runId: "run",
  sessionId: "pi",
  source: "background",
  state: "complete",
};
const state = (rows: ViewRow[]): ViewState => ({
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 3,
  reason: "",
  rows,
  updatedAt: 1,
  version: 1,
});

it("fits nonmutating and idempotently with task prefixes, output tails and error evidence", () => {
  const candidate = state(
    Array.from({ length: 20 }, (_, i) => ({
      ...row,
      activity: `Last observed activity: Needs attention · Reported tool: ${"界".repeat(160)}`,
      capture: {
        attemptedAt: 8,
        capturedAt: 7,
        finalOutput: `${"😀".repeat(3900)} RESULT-${i}`,
        messages: Array.from({ length: 20 }, (_unused, index) => ({
          kind: "toolResult",
          role: "toolResult",
          text: `message-${index} ${"😀".repeat(480)}`,
          ...(index === 0 ? { isError: true } : {}),
        })),
        status: "captured",
        task: `TASK-${i} ${"😀".repeat(990)}`,
        truncated: { finalOutput: false, messages: 5, task: false },
      },
      id: `run-${i}`,
    })),
  );
  const before = structuredClone(candidate);
  const fitted = fitViewState(candidate);
  expect(candidate).toEqual(before);
  expect(fitted.rows).toHaveLength(20);
  expect(fitted.omitted).toBe(3);
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(65_536);
  expect(parseViewState(fitted)).toEqual(fitted);
  expect(fitViewState(fitted)).toEqual(fitted);
  for (const [i, item] of fitted.rows.entries()) {
    expect(item.activity).toBe(
      `Last observed activity: Needs attention · Reported tool: ${"界".repeat(160)}`,
    );
    expect(item.capture?.task?.startsWith(`TASK-${i} `)).toBe(true);
    expect(item.capture?.finalOutput?.endsWith(` RESULT-${i}`)).toBe(true);
    expect(item.capture).toMatchObject({
      attemptedAt: 8,
      capturedAt: 7,
      truncated: { finalOutput: true, task: true },
    });
    expect(item.capture?.messages?.[0]).toMatchObject({ isError: true, textTruncated: true });
    expect(item.capture?.truncated?.messages).toBe(
      25 -
        (
          (item.capture ?? missingValue("Expected item.capture")).messages ??
          missingValue("Expected a non-null value")
        ).length,
    );
  }
});

it("enforces the row count without destroying detail that already fits the byte budget", () => {
  const fitted = fitViewState(
    state(
      Array.from({ length: 129 }, (_, i) => ({
        ...row,
        capture: { capturedAt: 1, finalOutput: "useful answer", status: "captured" },
        id: `run-${i}`,
      })),
    ),
  );
  expect(fitted.rows).toHaveLength(128);
  expect((fitted.rows[0] ?? missingValue("Expected fitted.rows[0]")).capture?.finalOutput).toBe(
    "useful answer",
  );
  expect((fitted.rows[127] ?? missingValue("Expected fitted.rows[127]")).id).toBe("run-127");
  expect(fitted.omitted).toBe(4);
  expect(fitViewState(fitted)).toEqual(fitted);
});

it("evicts metadata deterministically without clipping identities or dangling parents", () => {
  const candidate = state(
    Array.from({ length: 128 }, (_, i) => ({
      ...row,
      id: `${i}-${"i".repeat(1790)}`,
      sessionId: "s".repeat(4096),
      ...(i === 0 ? { parentId: `127-${"i".repeat(1790)}` } : {}),
      capture: {
        capturedAt: 1,
        finalOutput: "answer",
        messages: [{ kind: "text", role: "assistant", text: "text" }],
        status: "captured",
        task: "task",
      },
    })),
  );
  const fitted = fitViewState(candidate);
  expect((fitted.rows[0] ?? missingValue("Expected fitted.rows[0]")).id).toBe(
    (candidate.rows[0] ?? missingValue("Expected candidate.rows[0]")).id,
  );
  expect((fitted.rows[0] ?? missingValue("Expected fitted.rows[0]")).sessionId).toBe(
    "s".repeat(4096),
  );
  expect((fitted.rows[0] ?? missingValue("Expected fitted.rows[0]")).parentId).toBeUndefined();
  expect((fitted.rows[0] ?? missingValue("Expected fitted.rows[0]")).capture).toMatchObject({
    finalOutput: "answer",
    messages: [],
    task: "task",
    truncated: { finalOutput: false, messages: 1, task: false },
  });
  expect(fitted.omitted).toBe(3 + 128 - fitted.rows.length);
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(65_536);
  expect(parseViewState(fitted)).toEqual(fitted);
  expect(fitViewState(fitted)).toEqual(fitted);
});

it("keeps useful excerpts for a larger retained history rather than clearing all results", () => {
  const fitted = fitViewState(
    state(
      Array.from({ length: 100 }, (_, index) => ({
        ...row,
        capture: {
          capturedAt: 1,
          finalOutput: `${"😀".repeat(3990)} RESULT-${index}`,
          status: "captured",
          task: `Review ${index}`,
        },
        id: `run-${index}`,
      })),
    ),
  );
  expect(fitted.rows).toHaveLength(100);
  expect(fitted.omitted).toBe(3);
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(65_536);
  for (const [index, item] of fitted.rows.entries()) {
    expect(item.capture?.task).toBe(`Review ${index}`);
    expect(item.capture?.finalOutput?.endsWith(` RESULT-${index}`)).toBe(true);
    expect(item.capture?.truncated?.finalOutput).toBe(true);
  }
  expect(parseViewState(fitted)).toEqual(fitted);
  expect(fitViewState(fitted)).toEqual(fitted);
});
