// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubagentsView } from "./subagents-view.js";
import type { ViewState } from "../subagents-contract.js";

installTestPluginRuntime();
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

const state: ViewState = {
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 0,
  reason: "",
  rows: [
    {
      capture: {
        capturedAt: 1,
        finalOutput: "",
        messages: [],
        status: "captured",
        task: "",
        truncated: { finalOutput: true, messages: 4, task: true },
      },
      generation: 1,
      id: "r",
      incomplete: false,
      kind: "subagent",
      label: "reader",
      observedAt: 1,
      runId: "r",
      sessionId: "pi",
      source: "background",
      state: "complete",
    },
  ],
  updatedAt: 1,
  version: 1,
};
it("distinguishes budget-omitted excerpts from content that was never captured", () => {
  const view = render(<SubagentsView state={state} />);
  fireEvent.click(view.getByRole("button", { name: /reader.*Entry/u }));
  expect(view.getByText("Task text was truncated.").textContent).toBe("Task text was truncated.");
  expect(view.getByText("Final output was truncated.").textContent).toBe(
    "Final output was truncated.",
  );
  expect(view.getByText("4 transcript entries omitted.").textContent).toBe(
    "4 transcript entries omitted.",
  );
  expect(view.queryByText("Recent transcript not captured.")).toBeNull();
  expect(view.queryByText("Task attribution not captured.")).toBeNull();
  expect(view.getByText("Recent transcript omitted by the capture budget.").textContent).toBe(
    "Recent transcript omitted by the capture budget.",
  );
  view.rerender(
    <SubagentsView
      state={{
        ...state,
        rows: [
          {
            ...(state.rows[0] ?? missingValue("Expected state.rows[0]")),
            capture: { capturedAt: 1, status: "not-captured" },
          },
        ],
      }}
    />,
  );
  expect(view.getByText("Recent transcript not captured.").textContent).toBe(
    "Recent transcript not captured.",
  );
  expect(view.getByText("Task attribution not captured.").textContent).toBe(
    "Task attribution not captured.",
  );
});
