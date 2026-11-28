import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { foregroundRows } from "./foreground.js";
import { rowSchema } from "../../subagents-contract.js";

const owner = { sessionId: "pi", sessionFile: "/owned", generation: 1 };

it.each([
  [{ activityState: "needs_attention" }, "Last observed activity: Needs attention"],
  [{ activityState: " needs_attention " }, 'Last observed activity: " needs_attention "'],
  [{ activityState: "active" }, 'Last observed activity: "active"'],
  [
    { activityState: "waiting", currentTool: "bg_wait" },
    'Last observed activity: "waiting" · Reported tool: bg_wait',
  ],
  [{ currentTool: "bash" }, "Last reported tool: bash"],
  [{ activityState: "  ", currentTool: " " }, undefined],
  [{ activityState: 17, currentTool: false }, undefined],
  [{ activityState: {}, currentTool: ["bash"] }, undefined],
  [{ activityState: false, currentTool: "read" }, "Last reported tool: read"],
  [
    { activityState: "needs_attention", currentTool: 17 },
    "Last observed activity: Needs attention",
  ],
  [
    { activityState: "観察", currentTool: "読む" },
    'Last observed activity: "観察" · Reported tool: 読む',
  ],
])(
  "preserves reported foreground observation %j without inferring execution",
  (progressSummary, activity) => {
    const rows = foregroundRows(
      owner,
      {
        mode: "single",
        runId: "summary",
        results: [{ index: 0, agent: "reader", progressSummary }],
      },
      false,
      1,
    );
    expect(rows[0]).toMatchObject({ state: "running", activity });
    expect(rows).toHaveLength(1);
    expect(rowSchema.parse(rows[0])).toMatchObject({ state: "running", activity });
  },
);

it.each([
  [
    "needs_attention",
    "Last observed activity: Needs attention · Reported tool: " + "界".repeat(160),
  ],
  [
    "x".repeat(200),
    'Last observed activity: "' + "x".repeat(160) + '" · Reported tool: ' + "界".repeat(160),
  ],
])("bounds foreground state and tool independently for %s", (activityState, expected) => {
  const row =
    foregroundRows(
      owner,
      {
        mode: "single",
        runId: "bounded",
        results: [
          {
            index: 0,
            agent: "reader",
            progressSummary: { activityState },
            progress: { currentTool: "界".repeat(200) },
          },
        ],
      },
      false,
      1,
    )[0] ?? missingValue("Expected a non-null value");
  expect(row.activity).toBe(expected);
  expect(rowSchema.parse(row)).toMatchObject({ state: "running", activity: expected });
});
it("matches root progress by published index through reordered parallel results", () => {
  const rows = foregroundRows(
    owner,
    {
      mode: "parallel",
      runId: "r",
      results: [
        { index: 8, agent: "a" },
        { index: 2, agent: "b" },
      ],
      progress: [
        {
          index: 2,
          activityState: "waiting",
          currentTool: "read",
          durationMs: 500,
          status: "running",
        },
        {
          index: 8,
          activityState: "needs_attention",
          currentTool: "bash",
          durationMs: 900,
          status: "completed",
        },
      ],
    },
    false,
    1,
  );
  expect(rows[0]).toMatchObject({
    index: 8,
    state: "complete",
    durationMs: 900,
    activity: "Last observed activity: Needs attention · Reported tool: bash",
  });
  expect(rows[1]).toMatchObject({
    index: 2,
    state: "running",
    activity: 'Last observed activity: "waiting" · Reported tool: read',
  });
});
it("rejects missing/duplicate identity, omits absent fields and never counts async launch receipts", () => {
  expect(foregroundRows(owner, { mode: "single", results: [] }, true, 1)).toEqual([]);
  const r = { mode: "single", runId: "r", results: [{ index: 0, agent: "a" }] };
  expect(foregroundRows(owner, { ...r, background: true }, true, 1)).toEqual([]);
  expect(foregroundRows(owner, { ...r, results: [...r.results, ...r.results] }, true, 1)).toEqual(
    [],
  );
  expect(foregroundRows(owner, r, true, 1)[0]).toMatchObject({ state: "unknown" });
});
it("discloses structured transcript and recent-output text clipping and entry loss", () => {
  const common = {
    mode: "single",
    runId: "r",
    results: [
      { index: 0, agent: "a", messages: [{ role: "assistant", content: "x".repeat(1200) }] },
    ],
  };
  expect(
    ((
      (foregroundRows(owner, common, false, 1)[0] ?? missingValue("Expected a non-null value"))
        .capture ?? missingValue("Expected a non-null value")
    ).messages ?? missingValue("Expected a non-null value"))[0],
  ).toMatchObject({
    textTruncated: true,
  });
  const fallback = {
    ...common,
    results: [
      {
        index: 0,
        agent: "a",
        progress: { recentOutput: Array.from({ length: 12 }, () => "x".repeat(1200)) },
      },
    ],
  };
  const capture =
    (foregroundRows(owner, fallback, false, 1)[0] ?? missingValue("Expected a non-null value"))
      .capture ?? missingValue("Expected a non-null value");
  expect(capture.messages).toHaveLength(10);
  expect((capture.messages ?? missingValue("Expected capture.messages"))[0]).toMatchObject({
    textTruncated: true,
  });
  expect((capture.truncated ?? missingValue("Expected capture.truncated")).messages).toBe(2);
});

it("preserves mixed block order and captures only the child's latest assistant model pair", () => {
  const capture =
    foregroundRows(
      owner,
      {
        mode: "single",
        runId: "r",
        model: "parent-model",
        results: [
          {
            index: 0,
            agent: "a",
            model: "requested-model",
            exitCode: 0,
            messages: [
              {
                role: "assistant",
                provider: "old-provider",
                model: "old-model",
                content: [
                  { type: "text", text: "before" },
                  { type: "toolCall", name: "bash", arguments: { command: "pwd" } },
                  { type: "text", text: "after" },
                ],
              },
              {
                role: "toolResult",
                toolName: "bash",
                isError: true,
                content: [{ type: "text", text: "denied" }],
              },
              {
                role: "assistant",
                provider: "child-provider",
                model: "child-model",
                content: "finished",
              },
              {
                role: "user",
                provider: "parent-provider",
                model: "parent-model",
                content: "ignored model",
              },
            ],
          },
        ],
      },
      true,
      42,
    )[0] ?? missingValue("Expected a non-null value");
  expect(capture.state).toBe("complete");
  expect((capture.capture ?? missingValue("Expected capture.capture")).resolvedModel).toEqual({
    provider: "child-provider",
    model: "child-model",
    capturedAt: 42,
  });
  expect((capture.capture ?? missingValue("Expected capture.capture")).messages).toMatchObject([
    { kind: "text", text: "before" },
    { kind: "toolCall", name: "bash", text: '{"command":"pwd"}' },
    { kind: "text", text: "after" },
    { kind: "toolResult", name: "bash", isError: true, text: "denied" },
    { kind: "text", text: "finished" },
    { kind: "text", text: "ignored model" },
  ]);
});
it("bounds entries after expansion, retains clipping, and never infers missing model data", () => {
  const capture = (messages: unknown[]) =>
    (
      foregroundRows(
        owner,
        {
          mode: "single",
          runId: "r",
          model: "parent-model",
          results: [{ index: 0, agent: "a", model: "requested-model", messages }],
        },
        true,
        42,
      )[0] ?? missingValue("Expected a non-null value")
    ).capture ?? missingValue("Expected a non-null value");
  const expanded = capture([
    {
      role: "assistant",
      content: Array.from({ length: 25 }, (_, i) => ({
        type: "text",
        text: `${i}:` + "x".repeat(1001),
      })),
    },
  ]);
  expect(expanded.messages).toHaveLength(20);
  expect(
    (
      (expanded.messages ?? missingValue("Expected expanded.messages"))[0] ??
      missingValue("Expected a non-null value")
    ).text,
  ).toMatch(/^5:/);
  expect(
    (expanded.messages ?? missingValue("Expected expanded.messages")).every(
      (m) => m.text.length === 1000 && m.textTruncated,
    ),
  ).toBe(true);
  expect((expanded.truncated ?? missingValue("Expected expanded.truncated")).messages).toBe(5);
  expect(expanded.resolvedModel).toBeUndefined();
  for (const fields of [
    { model: "alias" },
    { provider: "p" },
    { provider: "p".repeat(161), model: "m" },
    { provider: "p", model: "m".repeat(257) },
  ]) {
    expect(
      capture([{ role: "assistant", content: "text", ...fields }]).resolvedModel,
    ).toBeUndefined();
  }
});
