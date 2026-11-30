import { fail as missingValue } from "node:assert/strict";
import { expect, it } from "vitest";
import { foregroundRows } from "./foreground.js";
import { rowSchema } from "../../subagents-contract.js";

const owner = { generation: 1, sessionFile: "/owned", sessionId: "pi" };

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
        results: [{ agent: "reader", index: 0, progressSummary }],
        runId: "summary",
      },
      false,
      1,
    );
    expect(rows[0]).toMatchObject({ activity, state: "running" });
    expect(rows).toHaveLength(1);
    expect(rowSchema.parse(rows[0])).toMatchObject({ activity, state: "running" });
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
        results: [
          {
            agent: "reader",
            index: 0,
            progress: { currentTool: "界".repeat(200) },
            progressSummary: { activityState },
          },
        ],
        runId: "bounded",
      },
      false,
      1,
    )[0] ?? missingValue("Expected a non-null value");
  expect(row.activity).toBe(expected);
  expect(rowSchema.parse(row)).toMatchObject({ activity: expected, state: "running" });
});
it("matches root progress by published index through reordered parallel results", () => {
  const rows = foregroundRows(
    owner,
    {
      mode: "parallel",
      progress: [
        {
          activityState: "waiting",
          currentTool: "read",
          durationMs: 500,
          index: 2,
          status: "running",
        },
        {
          activityState: "needs_attention",
          currentTool: "bash",
          durationMs: 900,
          index: 8,
          status: "completed",
        },
      ],
      results: [
        { agent: "a", index: 8 },
        { agent: "b", index: 2 },
      ],
      runId: "r",
    },
    false,
    1,
  );
  expect(rows[0]).toMatchObject({
    activity: "Last observed activity: Needs attention · Reported tool: bash",
    durationMs: 900,
    index: 8,
    state: "complete",
  });
  expect(rows[1]).toMatchObject({
    activity: 'Last observed activity: "waiting" · Reported tool: read',
    index: 2,
    state: "running",
  });
});
it("rejects missing/duplicate identity, omits absent fields and never counts async launch receipts", () => {
  expect(foregroundRows(owner, { mode: "single", results: [] }, true, 1)).toEqual([]);
  const r = { mode: "single", results: [{ agent: "a", index: 0 }], runId: "r" };
  expect(foregroundRows(owner, { ...r, background: true }, true, 1)).toEqual([]);
  expect(foregroundRows(owner, { ...r, results: [...r.results, ...r.results] }, true, 1)).toEqual(
    [],
  );
  expect(foregroundRows(owner, r, true, 1)[0]).toMatchObject({ state: "unknown" });
});
it("discloses structured transcript and recent-output text clipping and entry loss", () => {
  const common = {
    mode: "single",
    results: [
      { agent: "a", index: 0, messages: [{ content: "x".repeat(1200), role: "assistant" }] },
    ],
    runId: "r",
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
        agent: "a",
        index: 0,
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
        model: "parent-model",
        results: [
          {
            agent: "a",
            exitCode: 0,
            index: 0,
            messages: [
              {
                content: [
                  { text: "before", type: "text" },
                  { arguments: { command: "pwd" }, name: "bash", type: "toolCall" },
                  { text: "after", type: "text" },
                ],
                model: "old-model",
                provider: "old-provider",
                role: "assistant",
              },
              {
                content: [{ text: "denied", type: "text" }],
                isError: true,
                role: "toolResult",
                toolName: "bash",
              },
              {
                content: "finished",
                model: "child-model",
                provider: "child-provider",
                role: "assistant",
              },
              {
                content: "ignored model",
                model: "parent-model",
                provider: "parent-provider",
                role: "user",
              },
            ],
            model: "requested-model",
          },
        ],
        runId: "r",
      },
      true,
      42,
    )[0] ?? missingValue("Expected a non-null value");
  expect(capture.state).toBe("complete");
  expect((capture.capture ?? missingValue("Expected capture.capture")).resolvedModel).toEqual({
    capturedAt: 42,
    model: "child-model",
    provider: "child-provider",
  });
  expect((capture.capture ?? missingValue("Expected capture.capture")).messages).toMatchObject([
    { kind: "text", text: "before" },
    { kind: "toolCall", name: "bash", text: '{"command":"pwd"}' },
    { kind: "text", text: "after" },
    { isError: true, kind: "toolResult", name: "bash", text: "denied" },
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
          model: "parent-model",
          results: [{ agent: "a", index: 0, messages, model: "requested-model" }],
          runId: "r",
        },
        true,
        42,
      )[0] ?? missingValue("Expected a non-null value")
    ).capture ?? missingValue("Expected a non-null value");
  const expanded = capture([
    {
      content: Array.from({ length: 25 }, (_, i) => ({
        text: `${i}:` + "x".repeat(1001),
        type: "text",
      })),
      role: "assistant",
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
    { model: "m", provider: "p".repeat(161) },
    { model: "m".repeat(257), provider: "p" },
  ]) {
    expect(
      capture([{ content: "text", role: "assistant", ...fields }]).resolvedModel,
    ).toBeUndefined();
  }
});
