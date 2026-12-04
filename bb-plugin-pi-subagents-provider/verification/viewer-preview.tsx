// Unsigned source preview. The public SDK harness uses a plain-text Markdown stand-in.
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { createRoot } from "react-dom/client";
import { SubagentsView } from "../src/ui/subagents-view.js";
import type { ViewState } from "../src/subagents-contract.js";
import "../src/ui/subagents.css";

installTestPluginRuntime();
const base = {
  generation: 1,
  incomplete: false,
  kind: "subagent",
  observedAt: 100_000,
  sessionId: "preview",
  source: "foreground",
  state: "complete",
} as const;
const state: ViewState = {
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 0,
  reason: "",
  rows: [
    {
      ...base,
      id: "empty-root",
      kind: "workflow",
      label: "Empty review workflow",
      runId: "empty-root-run",
    },
    {
      ...base,
      capture: {
        capturedAt: 100_000,
        finalOutput: "Review complete. Capture limits and provenance remain visible.",
        messages: [
          {
            kind: "text",
            role: "assistant",
            text: "The run list stays above the conversation. Captured metadata does not imply a live model feed.",
          },
          {
            kind: "toolCall",
            name: "read",
            role: "assistant",
            text: '{"path":"src/subagents-contract.ts"}',
          },
          {
            kind: "toolResult",
            name: "read",
            role: "toolResult",
            text: "Optional capture metadata stays bounded.",
          },
          {
            kind: "text",
            role: "assistant",
            text: "Task, prose, and final output use the public host renderer. Tools remain escaped and collapsed.\n\n".repeat(
              8,
            ),
          },
        ],
        resolvedModel: { capturedAt: 99_000, model: "gpt-5.4", provider: "openai" },
        status: "captured",
        task: "Review the captured conversation viewer. Keep execution and capture availability separate.",
      },
      durationMs: 102_000,
      id: "review",
      label: "Review viewer behavior",
      parentId: "empty-root",
      runId: "review-run",
    },
    {
      ...base,
      capture: {
        capturedAt: 100_000,
        messages: [
          {
            kind: "text",
            role: "assistant",
            text: "This run was running at observation. It is not a live feed.",
          },
        ],
        resolvedModel: { capturedAt: 100_000, model: "claude-sonnet-4-6", provider: "anthropic" },
        status: "captured",
        task: "Check model and timing metadata without changing the provider.",
      },
      durationMs: 38_000,
      id: "inspect",
      label: "Inspect capture metadata",
      runId: "inspect-run",
      state: "running",
    },
    {
      ...base,
      capture: {
        attemptedAt: 100_000,
        capturedAt: 90_000,
        finalOutput: "Prior accepted output",
        messages: [
          {
            isError: true,
            kind: "toolResult",
            name: "bash",
            role: "toolResult",
            text: "Test failed",
          },
        ],
        reason: "No reply; accepted content retained",
        status: "timeout",
      },
      durationMs: 24_000,
      id: "failed",
      label: "Check viewer tests",
      runId: "failed-run",
      state: "failed",
    },
    {
      ...base,
      capture: { capturedAt: 100_000, status: "captured" },
      id: "empty-nested",
      kind: "workflow",
      label: "Empty nested workflow",
      parentId: "review",
      runId: "empty-nested-run",
    },
    {
      ...base,
      capture: {
        capturedAt: 100_000,
        status: "captured",
        truncated: { finalOutput: false, messages: 4, task: false },
      },
      id: "nested",
      label: "Check nested capture",
      parentId: "empty-nested",
      runId: "nested-run",
      source: "background",
      state: "complete",
    },
  ],
  updatedAt: 100_000,
  version: 1,
};
const container = document.querySelector("#root");
if (!container) {
  throw new Error("Missing viewer preview root");
}
const root = createRoot(container);
const render = function render(next: ViewState | undefined, loading = false, error?: string) {
  root.render(<SubagentsView state={next} loading={loading} error={error} />);
};
declare global {
  interface Window {
    viewerPreview: { state: ViewState; render: typeof render };
  }
}
window.viewerPreview = { render, state };
render(state);
