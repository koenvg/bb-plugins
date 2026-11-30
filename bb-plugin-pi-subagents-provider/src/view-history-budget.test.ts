import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { restoreViewHistory } from "./view-history.js";
import type { ViewRow, ViewState } from "./subagents-contract.js";

const row = (id: string): ViewRow => ({
  generation: 1,
  id,
  incomplete: false,
  kind: "subagent",
  label: "reader",
  observedAt: 1,
  runId: id,
  sessionId: "pi",
  source: "background",
  state: "complete",
});
const state = (rows: ViewRow[], omitted: number): ViewState => ({
  availability: "available",
  kind: "pi-subagents-view",
  omitted,
  reason: "",
  rows,
  updatedAt: 1,
  version: 1,
});

it("counts only rows excluded by this replay on top of the latest cumulative omissions", () => {
  const latest = state(
    Array.from({ length: 128 }, (_, i) => row(`latest-${i}`)),
    7,
  );
  const older = state([row("historical")], 90);
  const result =
    restoreViewHistory([latest, older], state([], 200)) ??
    missingValue("Expected a non-null value");
  expect(result.rows).toEqual(latest.rows);
  expect(result.omitted).toBe(8);
  expect(restoreViewHistory([latest, older], result)).toEqual(result);
  expect(restoreViewHistory([result])).toEqual(result);
});

it("retains older terminal output when newer failed captures and mounted task attribution merge", () => {
  const latest = state(
    [{ ...row("r"), capture: { capturedAt: 2, reason: "No reply", status: "timeout" } }],
    7,
  );
  const older = state(
    [
      {
        ...row("r"),
        capture: { capturedAt: 1, finalOutput: "accepted answer", status: "captured" },
      },
    ],
    90,
  );
  const mounted = state(
    [
      {
        ...row("r"),
        capture: {
          capturedAt: 1,
          status: "captured",
          task: "original task",
          truncated: { finalOutput: false, messages: 0, task: true },
        },
      },
    ],
    200,
  );
  const result =
    restoreViewHistory([latest, older], mounted) ?? missingValue("Expected a non-null value");
  expect(result.omitted).toBe(7);
  expect((result.rows[0] ?? missingValue("Expected result.rows[0]")).capture).toMatchObject({
    attemptedAt: 2,
    capturedAt: 1,
    finalOutput: "accepted answer",
    status: "timeout",
    task: "original task",
    truncated: { finalOutput: false, messages: 0, task: true },
  });
  expect(restoreViewHistory([result], result)).toEqual(result);
});
