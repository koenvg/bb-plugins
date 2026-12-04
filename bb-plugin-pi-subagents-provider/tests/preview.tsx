import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { createRoot } from "react-dom/client";
import { boundedValue, VIEW_BYTES, viewSchema } from "../src/subagents-contract.js";
import type { ViewState } from "../src/subagents-contract.js";
import { describeObservedActivity } from "../src/observed-activity.js";
import { SubagentsView } from "../src/ui/subagents-view.js";
import "../src/ui/subagents.css";

const state: ViewState = {
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 2,
  reason: "",
  rows: [
    {
      capture: { capturedAt: 100_000, status: "captured", task: "Coordinate captured reviews." },
      generation: 1,
      id: "workflow",
      incomplete: false,
      kind: "workflow",
      label: "Review workflow",
      observedAt: 100_000,
      runId: "workflow-run",
      sessionId: "synthetic-session",
      source: "foreground",
      state: "complete",
    },
    {
      generation: 1,
      id: "workflow-child",
      incomplete: false,
      kind: "step",
      label: "Check captured review structure",
      observedAt: 100_000,
      parentId: "workflow",
      runId: "workflow-child-run",
      sessionId: "synthetic-session",
      source: "foreground",
      state: "complete",
    },
    {
      capture: {
        capturedAt: 99_000,
        finalOutput: "BETA final-output sentinel. Only the beta review is complete.",
        messages: [
          {
            kind: "text",
            role: "assistant",
            text: "BETA transcript sentinel. Attribution belongs to beta.",
          },
        ],
        status: "captured",
        task: "Review beta captured attribution and confirm that the repeated label selects only the intended conversation.\n\nKeep beta task line two exactly as captured.",
        truncated: { finalOutput: false, messages: 3, task: false },
      },
      generation: 1,
      id: "beta",
      incomplete: false,
      kind: "subagent",
      label:
        "delegate reviewing captured conversation attribution and repeated labels across narrow Subagents panels without changing the original source text",
      observedAt: 100_000,
      runId: "captured-beta-run",
      sessionId: "synthetic-session",
      source: "background",
      state: "complete",
    },
    {
      capture: {
        capturedAt: 98_000,
        finalOutput: "ALPHA final-output sentinel. Only the alpha review is complete.",
        messages: [
          {
            kind: "text",
            role: "assistant",
            text: "ALPHA transcript sentinel. Attribution belongs to alpha.",
          },
        ],
        status: "captured",
        task: "Review alpha captured attribution and confirm that the repeated label selects only the intended conversation.\n\nKeep alpha task line two exactly as captured.",
        truncated: { finalOutput: false, messages: 1, task: false },
      },
      generation: 1,
      id: "alpha",
      incomplete: false,
      kind: "subagent",
      label:
        "delegate reviewing captured conversation attribution and repeated labels across narrow Subagents panels without changing the original source text",
      observedAt: 100_000,
      runId: "captured-alpha-run",
      sessionId: "synthetic-session",
      source: "background",
      state: "complete",
    },
  ],
  updatedAt: 100_000,
  version: 1,
};
const scenario = new URLSearchParams(location.search).get("scenario");
if (scenario === "activity") {
  state.omitted = 0;
  const scenarios: Pick<
    ViewState["rows"][number],
    "id" | "label" | "state" | "activity" | "parentId" | "incomplete" | "capture"
  >[] = [
    {
      activity: describeObservedActivity({ activityState: "needs_attention", currentTool: "bash" }),
      capture: {
        capturedAt: 100_000,
        status: "captured",
        task: "Synthetic attention observation with reported bash tool. No live session is represented.",
      },
      id: "attention",
      incomplete: false,
      label: "Review captured activity",
      state: "running",
    },
    {
      activity: describeObservedActivity({
        activityState: "active_long_running",
        currentTool: `synthetic_verification_tool_${"long_name_".repeat(12)}`,
      }),
      id: "tool",
      incomplete: false,
      label: "Long-running verification",
      state: "running",
    },
    {
      activity: describeObservedActivity({ activityState: "needs_attention", currentTool: "bash" }),
      id: "paused",
      incomplete: false,
      label: "Package-paused review",
      state: "paused",
    },
    {
      activity: "waiting",
      id: "legacy",
      incomplete: false,
      label: "Legacy activity record",
      state: "running",
    },
    {
      activity: describeObservedActivity({ activityState: "waiting", currentTool: "bg_wait" }),
      id: "waiting",
      incomplete: false,
      label: "Reported waiting token",
      state: "running",
    },
    {
      activity: describeObservedActivity({ activityState: "needs_attention", currentTool: "read" }),
      capture: {
        capturedAt: 100_000,
        finalOutput: "SYNTHETIC retained final answer. Attention does not erase this result.",
        status: "captured",
        task: "Synthetic completed root with a retained running descendant and historical attention.",
      },
      id: "terminal",
      incomplete: true,
      label: "Completed review",
      state: "complete",
    },
    {
      activity: describeObservedActivity({ activityState: "needs_attention", currentTool: "bash" }),
      id: "nested",
      incomplete: true,
      label: "Review captured activity",
      parentId: "terminal",
      state: "running",
    },
  ];
  state.rows = scenarios.map((row) => ({
    generation: 1,
    kind: "subagent",
    observedAt: 100_000,
    runId: row.id,
    sessionId: "synthetic-activity-session",
    source: "background",
    startedAt: 1000,
    ...row,
  }));
}
const readingFixture = scenario === "reader" || scenario === "reader-layout";
if (readingFixture) {
  const alpha = state.rows.find((row) => row.id === "alpha");
  if (!alpha?.capture) {
    throw new Error("Missing synthetic alpha capture");
  }
  alpha.capture.messages = Array.from({ length: 16 }, (_, index) => ({
    kind: "toolCall",
    name: `Captured tool ${index + 1}`,
    role: "assistant",
    text: `Synthetic tool input ${index + 1}`,
  }));
}
installTestPluginRuntime();

const root = document.querySelector<HTMLElement>("#root");
if (!root) {
  throw new Error("Missing preview root");
}
if (new URLSearchParams(location.search).get("layout") === "panel") {
  root.style.width = "360px";
}
const app = createRoot(root);
const render = (next: ViewState, growHeader = false) => {
  if (!boundedValue(next, VIEW_BYTES)) {
    throw new Error("Synthetic capture exceeds VIEW_BYTES");
  }
  const view = (
    <SubagentsView
      state={viewSchema.parse(next)}
      warning="Available history is bounded to the newest 64 extension-state events. Older observations may be absent."
    />
  );
  app.render(
    scenario === "reader-layout" ? (
      <div style={{ display: "grid", gridTemplateRows: "auto minmax(0,1fr)", height: "100%" }}>
        <header style={{ height: growHeader ? 40 : 0, overflow: "hidden" }}>
          {growHeader ? "Host header expanded" : null}
        </header>
        {view}
      </div>
    ) : (
      view
    ),
  );
};
render(state);
if (readingFixture) {
  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== window) {
      return;
    }
    if (event.data === "prepend captured messages") {
      render(
        {
          ...state,
          rows: state.rows.map((row) =>
            row.id !== "alpha" || !row.capture
              ? row
              : {
                  ...row,
                  capture: {
                    ...row.capture,
                    messages: [
                      {
                        kind: "text",
                        role: "user",
                        text: "Newly available capture from earlier in the run.",
                      },
                      ...(row.capture.messages ?? []),
                    ],
                  },
                },
          ),
        },
        true,
      );
    } else if (event.data === "evict alpha capture") {
      render({ ...state, rows: state.rows.filter((row) => row.id !== "alpha") });
    }
  });
}
