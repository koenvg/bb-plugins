// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubagentsView } from "./subagents-view.js";
import type { ViewState } from "../subagents-contract.js";
import { restoreViewHistory } from "../view-history.js";

installTestPluginRuntime();
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);
const required = function required<T>(value: T | null | undefined, label = "fixture value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
};

function byCss<K extends keyof HTMLElementTagNameMap>(
  scope: ParentNode,
  selector: K,
): HTMLElementTagNameMap[K];
function byCss<E extends Element = Element>(scope: ParentNode, selector: string): E;
function byCss(scope: ParentNode, selector: string) {
  return required(scope.querySelector(selector), selector);
}

const disclosure = function disclosure(
  scope: ParentNode,
  kind: "capture" | "task" | "conversation" | "tool",
) {
  return byCss<HTMLDetailsElement>(scope, `details.pi-subagents-${kind}`);
};

const openFirst = function openFirst(view: ReturnType<typeof render>) {
  fireEvent.click(required(within(view.getByRole("navigation")).getAllByRole("button")[0]));
};
const base = {
  generation: 1,
  incomplete: false,
  kind: "subagent",
  observedAt: 10000,
  sessionId: "pi",
  source: "background",
  state: "complete",
} as const;
const state: ViewState = {
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 1,
  reason: "",
  rows: [
    {
      ...base,
      capture: { capturedAt: 1, finalOutput: "answer", status: "captured", task: "first\nsecond" },
      durationMs: 42000,
      id: "root",
      label: "Root",
      runId: "r",
    },
    {
      ...base,
      capture: { capturedAt: 2, reason: "No reply", status: "timeout" },
      id: "child",
      incomplete: true,
      label: "Child",
      parentId: "root",
      runId: "c",
      startedAt: 1000,
      state: "running",
    },
  ],
  updatedAt: 1,
  version: 1,
};
const rootRow = required(state.rows[0], "root row");
const enriched: ViewState = {
  ...state,
  rows: [
    {
      ...rootRow,
      capture: {
        ...required(rootRow.capture),
        messages: [
          { kind: "text", role: "assistant", text: "**before**", textTruncated: true },
          { kind: "toolCall", name: "bash", role: "assistant", text: "<script>unsafe</script>" },
          { isError: true, kind: "toolResult", name: "bash", role: "toolResult", text: "denied" },
          { kind: "text", role: "assistant", text: "after" },
        ],
        resolvedModel: { capturedAt: 1, model: "child-model", provider: "child-provider" },
        truncated: { finalOutput: true, messages: 3, task: true },
      },
      source: "foreground",
    },
  ],
};
const enrichedRow = required(enriched.rows[0], "enriched root row");
const enrichedCapture = required(enrichedRow.capture, "enriched capture");

it("keeps full IDs in capture details, with snapshot-local Entry navigation", () => {
  const runId = "e0957e6e-9a8b-4ab5-b2d8-6b0d97e1df80";
  const view = render(<SubagentsView state={{ ...state, rows: [{ ...rootRow, runId }] }} />);
  const nav = view.getByRole("navigation");
  expect(nav.textContent).not.toContain(runId);
  expect(nav.textContent).toContain("Root");
  expect(nav.textContent).toContain("Entry 1");
  expect(byCss(within(nav).getByRole("button"), "strong").textContent).toBe("Root");
  expect(byCss(within(nav).getByRole("button"), ".pi-subagents-purpose").textContent).toBe(
    "first second",
  );
  expect(nav.textContent).not.toContain("e1df80");
  expect(nav.textContent).not.toContain("Model unavailable");
  expect(nav.textContent).not.toContain("Total 42s");
  openFirst(view);
  const details = disclosure(view.container, "capture");
  expect(details.open).toBe(false);
  details.open = true;
  expect(details.textContent).toContain(runId);
  expect(details.textContent).toContain("Model unavailable");
});
const accountingReason =
  "Native accounting requires an observed parent turn at an idle boundary in this bridge generation";

it("keeps the reading anchor when an availability notice appears and clears", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const task = disclosure(view.container, "task");
  const conversation = disclosure(view.container, "conversation");
  const tool = disclosure(view.container, "tool");
  task.open = conversation.open = tool.open = true;
  const summary = byCss(tool, "summary");
  summary.focus();
  reader.scrollTop = 1772;
  const rect = reader.getBoundingClientRect();
  vi.spyOn(reader, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    bottom: 760,
    top: 294 + (required(view.container.textContent).includes(accountingReason) ? 50 : 0),
    width: 400,
  }));
  vi.spyOn(summary, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top:
      508 +
      (required(view.container.textContent).includes(accountingReason) ? 50 : 0) -
      (reader.scrollTop - 1772),
  }));

  view.rerender(
    <SubagentsView
      state={{ ...available, availability: "unavailable", reason: accountingReason }}
    />,
  );
  expect(view.getByRole("status")).toBe(view.getByText(accountingReason));
  expect(reader.scrollTop).toBe(1822);
  expect(view.getByRole("region", { name: "Captured conversation" })).toBe(reader);
  expect(view.container.querySelector(".pi-subagents-tool")).toBe(tool);
  expect(task.open && conversation.open && tool.open).toBe(true);
  expect(document.activeElement).toBe(summary);

  view.rerender(<SubagentsView state={available} />);
  expect(reader.scrollTop).toBe(1772);
  expect(document.activeElement).toBe(summary);
});

it("measures the current position after manual outer scrolling, not an earlier render", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const root = byCss<HTMLElement>(view.container, ".pi-subagents");
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const rect = reader.getBoundingClientRect();
  const summary = byCss(reader, "summary");
  summary.focus();
  vi.spyOn(reader, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    bottom: 760 - root.scrollTop,
    top:
      294 -
      root.scrollTop +
      (required(view.container.textContent).includes(accountingReason) ? 50 : 0),
    width: 400,
  }));
  vi.spyOn(summary, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top:
      508 -
      root.scrollTop +
      (required(view.container.textContent).includes(accountingReason) ? 50 : 0) -
      (reader.scrollTop - 400),
  }));
  root.scrollTop = 80;
  reader.scrollTop = 400;
  view.rerender(
    <SubagentsView
      state={{ ...available, availability: "unavailable", reason: accountingReason }}
    />,
  );
  expect(reader.scrollTop).toBe(450);
  expect(root.scrollTop).toBe(80);
});

it("does not compensate twice when viewport growth already clamps a reader at the end", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const summary = byCss(reader, "summary");
  summary.focus();
  let position = 1000;
  const hasNotice = () => required(view.container.textContent).includes(accountingReason);
  Object.defineProperty(reader, "scrollTop", {
    get: () => Math.min(position, hasNotice() ? 1050 : 1000),
    set: (next: number) => {
      position = next;
    },
  });
  const rect = reader.getBoundingClientRect();
  vi.spyOn(reader, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    bottom: 760,
    top: 294 + (hasNotice() ? 50 : 0),
    width: 400,
  }));
  vi.spyOn(summary, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top: 508 + (hasNotice() ? 50 : 0) - (reader.scrollTop - 1000),
  }));
  view.rerender(
    <SubagentsView
      state={{ ...available, availability: "unavailable", reason: accountingReason }}
    />,
  );
  expect(reader.scrollTop).toBe(1050);
  view.rerender(<SubagentsView state={available} />);
  expect(reader.scrollTop).toBe(1000);
});

it("preserves the visible reading anchor without requiring focus on a tool", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const anchor = byCss(reader, ".pi-subagents-message");
  reader.scrollTop = 300;
  const rect = reader.getBoundingClientRect();
  vi.spyOn(reader, "getBoundingClientRect").mockReturnValue({
    ...rect,
    bottom: 666,
    top: 200,
    width: 400,
  });
  vi.spyOn(anchor, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top:
      400 +
      (required(view.container.textContent).includes(accountingReason) ? 50 : 0) -
      (reader.scrollTop - 300),
  }));
  const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  const point = vi.fn(() => anchor);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: point });
  try {
    view.rerender(
      <SubagentsView
        state={{ ...available, availability: "unavailable", reason: accountingReason }}
      />,
    );
    expect(point).toHaveBeenCalledWith(200, 433);
    expect(reader.scrollTop).toBe(350);
  } finally {
    if (original) {
      Object.defineProperty(document, "elementFromPoint", original);
    } else {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  }
});

it("does not undo native anchoring to visible text when the focused control is offscreen", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const summary = byCss(reader, "summary");
  const anchor = byCss(reader, ".pi-subagents-message");
  summary.focus();
  let adjustment = 0;
  const nativePosition = () =>
    required(view.container.textContent).includes("expanded task") ? 333 : 300;
  Object.defineProperty(reader, "scrollTop", {
    get: () => nativePosition() + adjustment,
    set: (value: number) => {
      adjustment = value - nativePosition();
    },
  });
  const rect = reader.getBoundingClientRect();
  vi.spyOn(reader, "getBoundingClientRect").mockReturnValue({
    ...rect,
    bottom: 666,
    top: 200,
    width: 400,
  });
  vi.spyOn(summary, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top: 50 - (reader.scrollTop - 300),
  }));
  vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue({ ...rect, top: 400 });
  const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  const point = vi.fn(() => anchor);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: point });
  try {
    const row = { ...enrichedRow, capture: { ...enrichedCapture, task: "expanded task" } };
    view.rerender(<SubagentsView state={{ ...available, rows: [row] }} />);
    expect(point).toHaveBeenCalled();
    expect(reader.scrollTop).toBe(333);
    expect(adjustment).toBe(0);
  } finally {
    if (original) {
      Object.defineProperty(document, "elementFromPoint", original);
    } else {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  }
});

it("leaves an unscrolled reader at the beginning when a notice arrives", () => {
  const available = { ...enriched, omitted: 0 };
  const view = render(<SubagentsView state={available} />);
  openFirst(view);
  const reader = view.getByRole("region", { name: "Captured conversation" });
  const rect = reader.getBoundingClientRect();
  vi.spyOn(reader, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top: required(view.container.textContent).includes(accountingReason) ? 344 : 294,
  }));
  view.rerender(
    <SubagentsView
      state={{ ...available, availability: "unavailable", reason: accountingReason }}
    />,
  );
  expect(reader.scrollTop).toBe(0);
  expect(view.getByRole("status")).toBe(view.getByText(accountingReason));
});

it("leads with the agent label and keeps actual model provenance in capture details", () => {
  const view = render(<SubagentsView state={enriched} />);
  const nav = view.getByRole("navigation");
  expect(byCss(within(nav).getByRole("button"), "strong").textContent).toBe("Root");
  expect(byCss(within(nav).getByRole("button"), ".pi-subagents-purpose").textContent).toBe(
    "first second",
  );
  openFirst(view);
  expect(within(view.getByRole("article")).getByRole("heading", { level: 3 }).textContent).toBe(
    "Root",
  );
  expect(view.container.querySelector(".pi-subagents-identity .pi-subagents-purpose")).toBeNull();
  expect(
    within(view.getByRole("group", { name: "Captured task" })).getByTestId("bb-markdown")
      .textContent,
  ).toBe("first\nsecond");
  expect(nav.textContent).not.toContain("child-model");
  expect(nav.textContent).not.toContain("child-provider");
  const identity = byCss(view.container, ".pi-subagents-identity");
  expect(identity.textContent).toContain("Root");
  expect(identity.textContent).toContain("Entry 1");
  expect(identity.textContent).toContain("Captured observation, not a live feed.");
  expect(identity.textContent).not.toContain("child-model");
  const details = disclosure(view.container, "capture");
  expect(details.open).toBe(false);
  expect(
    within(details).getByText("Captured model: child-model · child-provider").textContent,
  ).toBe("Captured model: child-model · child-provider");
  expect(view.getAllByText("Captured model: child-model · child-provider")).toHaveLength(1);
});
it.each([
  { purpose: "**Inspect** the panel", task: "  **Inspect**\n\tthe   panel  " },
  {
    purpose: "Read a " + "long task ".repeat(100) + "to the end",
    task: "Read a " + "long task ".repeat(100) + "to the end",
  },
  { purpose: "Foreground workflow · task unavailable", task: "" },
  { purpose: "Foreground workflow · task unavailable", task: " \n\t " },
  { purpose: "Foreground workflow · task unavailable", task: undefined },
])(
  "shows truthful plain-text purpose for task case %# without changing the original attribution",
  ({ task, purpose }) => {
    const view = render(
      <SubagentsView
        state={{
          ...state,
          rows: [
            {
              ...rootRow,
              activity: "Not a title",
              capture: {
                capturedAt: 1,
                finalOutput: "Not a title either",
                status: "captured",
                task,
              },
              kind: "workflow",
              label: "  Original  agent  ",
              source: "foreground",
            },
          ],
        }}
      />,
    );
    const button = within(view.getByRole("navigation")).getByRole("button", {
      name: `Original agent ${purpose} Entry 1 complete Not a title`,
    });
    expect(byCss(button, "strong").textContent).toBe("  Original  agent  ");
    expect(byCss(button, ".pi-subagents-purpose").textContent).toBe(purpose);
    fireEvent.click(button);
    expect(
      within(view.getByRole("article")).getByRole("heading", { level: 3, name: "Original agent" })
        .textContent,
    ).toBe("  Original  agent  ");
    expect(view.container.querySelector(".pi-subagents-identity .pi-subagents-purpose")).toBeNull();
    const labels = view.container.querySelectorAll(".pi-subagents-label");
    expect(Array.from(labels, (label) => label.textContent)).toEqual([
      "  Original  agent  ",
      "  Original  agent  ",
    ]);
    const taskSection = view.queryByRole("group", { name: "Captured task" });
    if (task !== undefined) {
      expect(within(required(taskSection)).getByTestId("bb-markdown").textContent).toBe(task);
      expect(view.queryByText("Task attribution not captured.")).toBeNull();
    } else {
      expect(taskSection).toBeNull();
      expect(view.getByText("Task attribution not captured.").textContent).toBe(
        "Task attribution not captured.",
      );
    }
  },
);
it("uses truthful source/kind fallback and Label unavailable for absent capture and blank labels", () => {
  const row = { ...rootRow, capture: undefined, label: " \t " };
  const view = render(<SubagentsView state={{ ...state, rows: [row] }} />);
  expect(
    byCss(within(view.getByRole("navigation")).getByRole("button"), ".pi-subagents-purpose")
      .textContent,
  ).toBe("Background subagent · task unavailable");
  openFirst(view);
  expect(within(view.getByRole("article")).getByRole("heading", { level: 3 }).textContent).toBe(
    "Label unavailable",
  );
  expect(byCss(view.container, "nav .pi-subagents-label").textContent).toBe("Label unavailable");
  expect(within(view.getByRole("article")).getByRole("status").textContent).toContain(
    "Capture not-captured",
  );
});
it("keeps duplicate tasks, labels and Child 1 roots uniquely selectable by Entry", () => {
  const rows = [
    { ...rootRow, id: "one", index: 0, label: "Same", runId: "private-run-one" },
    { ...rootRow, id: "two", index: 0, label: "Same", runId: "private-run-two" },
  ];
  const view = render(<SubagentsView state={{ ...state, rows }} />);
  const nav = within(view.getByRole("navigation"));
  const first = nav.getByRole("button", { name: "Same first second Entry 1 Child 1 complete" });
  const second = nav.getByRole("button", { name: "Same first second Entry 2 Child 1 complete" });
  fireEvent.click(first);
  expect(view.getByRole("article").textContent).toContain("private-run-one");
  fireEvent.click(view.getByRole("tab", { name: "Agents" }));
  fireEvent.click(second);
  expect(
    view
      .getAllByRole("tab")
      .filter((tab) => tab.getAttribute("aria-selected") === "true")
      .map((tab) => byCss(tab, ".pi-subagents-tab-label").textContent),
  ).toEqual(["Same"]);
  expect(view.getByRole("article").textContent).toContain("private-run-two");
  expect(required(first.closest("nav")).textContent).not.toContain("private-run");
});
it("retains selected ID, open tool, summary focus and reading scroll when task arrives and Entry changes", () => {
  const row = { ...enrichedRow, capture: { ...enrichedCapture, task: undefined } };
  const initial = { ...enriched, rows: [row] };
  const view = render(<SubagentsView state={initial} />);
  fireEvent.click(within(view.getByRole("navigation")).getByRole("button"));
  const transcript = view.getByRole("region", { name: "Captured conversation" });
  const tool = disclosure(transcript, "tool");
  const summary = byCss(tool, "summary");
  tool.open = true;
  transcript.scrollTop = 120;
  summary.focus();
  vi.mocked(HTMLElement.prototype.scrollIntoView).mockClear();
  const earlier = { ...rootRow, capture: undefined, id: "earlier" };
  view.rerender(<SubagentsView state={{ ...enriched, rows: [earlier, ...enriched.rows] }} />);
  expect(view.getByRole("region", { name: "Captured conversation" })).toBe(transcript);
  expect(transcript.querySelector(".pi-subagents-tool")).toBe(tool);
  expect(tool.open).toBe(true);
  expect(byCss<HTMLElement>(view.container, ".pi-subagents-overview").hidden).toBe(true);
  expect(document.activeElement).toBe(summary);
  expect(transcript.scrollTop).toBe(120);
  expect(within(view.getByRole("article")).getByRole("heading", { level: 3 }).textContent).toBe(
    "Root",
  );
  expect(view.container.querySelector(".pi-subagents-identity .pi-subagents-purpose")).toBeNull();
  expect(
    within(view.getByRole("group", { name: "Captured task" })).getByTestId("bb-markdown")
      .textContent,
  ).toBe("first\nsecond");
  expect(byCss(view.container, ".pi-subagents-identity").textContent).toContain("Entry 2");
  expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
});
it("keeps missing-content notices in capture details rather than ahead of available output", () => {
  const view = render(
    <SubagentsView
      state={{
        ...state,
        rows: [
          {
            ...rootRow,
            capture: { capturedAt: 1, finalOutput: "Accepted answer", status: "captured" },
          },
        ],
      }}
    />,
  );
  openFirst(view);
  const transcript = view.getByRole("region", { name: "Captured conversation" });
  expect(within(transcript).queryByRole("region", { name: "Captured task" })).toBeNull();
  const details = byCss(transcript, ".pi-subagents-capture");
  expect(details.textContent).toContain("Task attribution not captured.");
  expect(details.textContent).toContain("Recent transcript not captured.");
  expect(details.previousElementSibling?.textContent).toContain("Accepted answer");
});

it("uses public SDK Markdown for task, prose and output, with ordered escaped tools", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  expect(view.getAllByTestId("bb-markdown").map((n) => n.textContent)).toEqual([
    "first\nsecond",
    "**before**",
    "after",
    "answer",
  ]);
  const transcript = view.getByRole("region", { name: "Captured conversation" });
  const content = Array.from(transcript.children).flatMap((node) =>
    node.matches(".pi-subagents-conversation") ? Array.from(node.children).slice(1) : [node],
  );
  expect(content.map((n) => n.textContent)).toEqual([
    expect.stringContaining("first\nsecond"),
    expect.stringContaining("**before**"),
    expect.stringContaining("<script>unsafe</script>"),
    expect.stringContaining("denied"),
    expect.stringContaining("after"),
    expect.stringContaining("Final output"),
    expect.stringContaining("Capture details"),
  ]);
  const tools = transcript.querySelectorAll<HTMLDetailsElement>(".pi-subagents-tool");
  expect(Array.from(tools).every((t) => !t.open)).toBe(true);
  required(tools[0]).open = true;
  expect(byCss(required(tools[0]), "pre").textContent).toBe("<script>unsafe</script>");
  expect(required(tools[0]).querySelector("script")).toBeNull();
  expect(required(tools[1]).textContent).toContain("Error");
  expect(
    within(view.getByRole("article")).getByLabelText("Execution state: complete"),
  ).toBeDefined();
  expect(view.getAllByText("Captured model: child-model · child-provider")).toHaveLength(1);
  expect(within(view.getByRole("article")).getByText("Total 42s")).toBeDefined();
});
it("exposes captured prose to host reading styles without including labels or tools", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  const prose = view.getAllByTestId("bb-markdown");
  expect(prose).toHaveLength(4);
  expect(prose.every((node) => node.classList.contains("pi-subagents-prose"))).toBe(true);
  const detail = view.getByRole("article");
  expect(byCss(detail, ".pi-subagents-identity").closest(".pi-subagents-prose")).toBeNull();
  expect(
    Array.from(detail.querySelectorAll(".pi-subagents-tool pre")).every(
      (node) => node.closest(".pi-subagents-prose") === null,
    ),
  ).toBe(true);
});
it("renders accepted legacy tool-result text as collapsed escaped output without guessing metadata", () => {
  const text = "<script>unsafe</script>\n**not Markdown**\n  <img src=x onerror=unsafe()> & output";
  const legacy: ViewState = {
    ...state,
    rows: [
      {
        ...rootRow,
        capture: {
          capturedAt: 1,
          finalOutput: "Answer prose",
          messages: [
            { kind: "text", role: "user", text: "User prose" },
            { kind: "text", role: "toolResult", text },
            { kind: "text", role: "assistant", text: "Assistant prose" },
            {
              isError: true,
              kind: "text",
              name: "read",
              role: "toolResult",
              text: "x".repeat(1000),
              textTruncated: true,
            },
            { kind: "text", role: "custom", text: "Custom prose" },
          ],
          status: "captured",
          task: "Task prose",
          truncated: { finalOutput: false, messages: 2, task: false },
        },
      },
    ],
  };
  const restored = restoreViewHistory([JSON.parse(JSON.stringify(legacy))]);
  expect(restored).toEqual(legacy);
  const view = render(<SubagentsView state={restored} />);
  openFirst(view);
  expect(view.getAllByTestId("bb-markdown").map((node) => node.textContent)).toEqual([
    "Task prose",
    "User prose",
    "Assistant prose",
    "Custom prose",
    "Answer prose",
  ]);
  const transcript = view.getByRole("region", { name: "Captured conversation" });
  const tools = transcript.querySelectorAll<HTMLDetailsElement>(".pi-subagents-tool");
  expect(tools).toHaveLength(2);
  expect(Array.from(tools).map((tool) => tool.open)).toEqual([false, false]);
  expect(Array.from(tools).map((tool) => byCss(tool, "summary").textContent)).toEqual([
    "Tool resultResult · toolResult",
    "readResult · toolResultError",
  ]);
  expect(byCss(required(tools[0]), "pre").textContent).toBe(text);
  expect(byCss(required(tools[1]), "pre").textContent).toBe("x".repeat(1000));
  for (const tool of Array.from(tools)) {
    expect(tool.querySelector(".pi-subagents-prose, script, img")).toBeNull();
    expect(tool.closest(".pi-subagents-prose")).toBeNull();
  }
  expect(within(required(tools[1])).getByText("Tool text was truncated.")).toBeDefined();
  expect(view.getByText("Transcript text was truncated.")).toBeDefined();
  expect(view.getByText("2 transcript entries omitted.")).toBeDefined();
  expect(view.getByText("Model unavailable")).toBeDefined();
  expect(
    transcript.querySelector(".pi-subagents-message[aria-label='toolResult message']"),
  ).toBeNull();
  expect(
    Array.from(transcript.children)
      .slice(0, 3)
      .map((node) => node.className),
  ).toEqual(["pi-subagents-task", "pi-subagents-conversation", "pi-subagents-output"]);
  expect(
    Array.from(byCss(transcript, ".pi-subagents-conversation").children)
      .slice(1)
      .map((node) => node.className),
  ).toEqual([
    "pi-subagents-message",
    "pi-subagents-tool",
    "pi-subagents-message",
    "pi-subagents-tool",
    "pi-subagents-message",
  ]);
  const tool = required(tools[0]);
  const summary = byCss(tool, "summary");
  tool.open = true;
  summary.focus();
  transcript.scrollTop = 120;
  view.rerender(
    <SubagentsView
      state={{
        ...legacy,
        rows: [
          {
            ...required(legacy.rows[0]),
            capture: {
              ...required(required(legacy.rows[0]).capture),
              attemptedAt: 20,
              messages: required(required(required(legacy.rows[0]).capture).messages).slice(1),
              reason: "No reply",
              status: "timeout",
            },
            observedAt: 20,
          },
        ],
        updatedAt: 20,
      }}
    />,
  );
  expect(transcript.querySelector(".pi-subagents-tool")).toBe(tool);
  expect(tool.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  expect(transcript.scrollTop).toBe(120);
  expect(view.getByText("Answer prose")).toBeDefined();
  view.rerender(
    <SubagentsView
      state={{
        ...legacy,
        rows: [
          {
            ...required(legacy.rows[0]),
            capture: {
              ...required(required(legacy.rows[0]).capture),
              messages: [{ kind: "text", role: "toolResult", text: "different result" }],
            },
          },
        ],
      }}
    />,
  );
  expect(disclosure(transcript, "tool").open).toBe(false);
});
it("keeps keyboard selection without execution controls and reveals observation-based timing", () => {
  const view = render(<SubagentsView state={state} />);
  const buttons = within(view.getByRole("navigation")).getAllByRole("button");
  required(buttons[0]).focus();
  fireEvent.keyDown(required(buttons[0]), { key: "ArrowDown" });
  expect(document.activeElement).toBe(buttons[1]);
  expect(view.queryByRole("article")).toBeNull();
  fireEvent.keyDown(required(buttons[1]), { key: "Enter" });
  expect(
    within(view.getByRole("article")).getByLabelText("Execution state: running").textContent,
  ).toBe("running");
  expect(view.getByRole("article").textContent).toContain("Elapsed 9s at observation");
  expect(view.getByRole("article").textContent).toContain("Capture timeout: No reply");
  expect(document.activeElement).toBe(view.getByRole("tab", { name: "Child" }));
  expect(view.getByRole("tab", { name: "Child" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(view.getByRole("tab", { name: "Agents" }));
  required(buttons[1]).focus();
  fireEvent.keyDown(required(buttons[1]), { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(required(buttons[0]), { key: "End" });
  fireEvent.keyDown(required(buttons[1]), { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[0]);
  expect(required(buttons[0]).scrollIntoView).toHaveBeenCalledWith({
    behavior: "instant",
    block: "nearest",
  });
  expect(view.queryByRole("button", { name: /spawn|stop|retry|resume|steer/i })).toBeNull();
});
it("distinguishes loading, empty, unavailable and failed reads while retaining data", () => {
  const view = render(<SubagentsView loading />);
  expect(view.getByRole("status").textContent).toContain("Loading");
  view.rerender(<SubagentsView />);
  expect(view.getByText(/No child work/)).toBeDefined();
  view.rerender(<SubagentsView state={state} />);
  openFirst(view);
  view.rerender(<SubagentsView state={state} error="Read failed" />);
  expect(view.getByRole("alert").textContent).toContain("Read failed");
  expect(view.getByText("answer")).toBeDefined();
});
it("retains capture disclosures, omission and clipping notices separately from outcome", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  const capture = disclosure(view.container, "capture");
  capture.open = true;
  for (const notice of [
    "Task text was truncated.",
    "Transcript text was truncated.",
    "Final output was truncated.",
    "3 transcript entries omitted.",
  ]) {
    expect(within(capture).getByText(notice)).toBeDefined();
  }
  expect(capture.parentElement).toBe(view.getByRole("region", { name: "Captured conversation" }));
  expect(capture.textContent).toContain("Model captured 1970-01-01T00:00:00.001Z");
  view.rerender(
    <SubagentsView
      state={{
        ...enriched,
        rows: [
          {
            ...enrichedRow,
            capture: {
              ...enrichedCapture,
              attemptedAt: 20,
              reason: "No reply",
              status: "timeout",
            },
          },
        ],
      }}
    />,
  );
  expect(capture.open).toBe(true);
  expect(capture.textContent).toContain("Last capture attempt 1970-01-01T00:00:00.020Z");
  expect(view.getByText("answer")).toBeDefined();
  expect(
    within(view.getByRole("article")).getByLabelText("Execution state: complete"),
  ).toBeDefined();
});
it("preserves scroll, disclosures and focus on same-run and metadata-only refresh", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  const transcript = view.getByRole("region", { name: "Captured conversation" });
  const tool = disclosure(transcript, "tool");
  tool.open = true;
  transcript.scrollTop = 120;
  fireEvent.click(view.getByRole("tab", { name: "Root" }));
  expect(transcript.scrollTop).toBe(120);
  expect(tool.open).toBe(true);
  const summary = byCss(tool, "summary");
  summary.focus();
  view.rerender(
    <SubagentsView
      state={{
        ...enriched,
        rows: [
          {
            ...enrichedRow,
            capture: {
              ...enrichedCapture,
              attemptedAt: 20,
            },
            observedAt: 20,
          },
        ],
        updatedAt: 20,
      }}
    />,
  );
  expect(view.getByRole("region", { name: "Captured conversation" })).toBe(transcript);
  expect(transcript.scrollTop).toBe(120);
  expect(tool.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  fireEvent.click(view.getByRole("button", { name: "Final output" }));
  expect(document.activeElement).toBe(view.getByRole("region", { name: "Final output" }));
  expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({
    behavior: "instant",
    block: "start",
  });
});
it("does not transfer open tool state to different bounded-tail records or runs", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  const tool = disclosure(view.container, "tool");
  tool.open = true;
  const changed = {
    ...enriched,
    rows: [
      {
        ...enrichedRow,
        capture: {
          ...enrichedCapture,
          messages: [{ kind: "toolCall" as const, name: "read", role: "assistant", text: "other" }],
        },
      },
    ],
  };
  view.rerender(<SubagentsView state={changed} />);
  expect(disclosure(view.container, "tool").open).toBe(false);
  const changedRow = required(changed.rows[0], "changed row");
  const other = { ...changedRow, id: "other", label: "Other" };
  view.rerender(<SubagentsView state={{ ...changed, rows: [changedRow, other] }} />);
  fireEvent.click(view.getByRole("tab", { name: "Agents" }));
  fireEvent.click(view.getByRole("button", { name: /Other/ }));
  expect(disclosure(view.getByRole("article"), "tool").open).toBe(false);
});
it("shows unavailable models and durations for legacy/container captures with generic tool labels", () => {
  const view = render(
    <SubagentsView
      state={{
        ...state,
        rows: [
          {
            ...rootRow,
            capture: {
              capturedAt: 1,
              messages: [{ kind: "toolResult", role: "toolResult", text: "legacy" }],
              status: "captured",
            },
            durationMs: undefined,
            kind: "workflow",
          },
        ],
      }}
    />,
  );
  openFirst(view);
  expect(view.getAllByText("Model unavailable")).toHaveLength(1);
  expect(view.getAllByText("Duration unavailable")).toHaveLength(1);
  expect(view.getByText("Tool result")).toBeDefined();
  expect((view.getByRole("button", { name: "Final output" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(view.getByText(/Final output not captured/)).toBeDefined();
  expect(
    within(view.getByRole("article")).getByLabelText("Execution state: complete"),
  ).toBeDefined();
});

it("starts completed detail with its result and secondary content disclosed on demand", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  expect(byCss<HTMLElement>(view.container, ".pi-subagents-overview").hidden).toBe(true);
  const task = view.container.querySelector<HTMLDetailsElement>("details.pi-subagents-task");
  const conversation = view.container.querySelector<HTMLDetailsElement>(
    ".pi-subagents-conversation",
  );
  expect(task).not.toBeNull();
  expect(conversation).not.toBeNull();
  expect(required(task).open).toBe(false);
  expect(required(conversation).open).toBe(false);
  expect(byCss(required(conversation), "summary").textContent).toContain("4 entries");
  expect(byCss(view.container, ".pi-subagents-output").closest("details")).toBeNull();
  expect(byCss(view.container, ".pi-subagents-message").closest(".pi-subagents-conversation")).toBe(
    conversation,
  );
  expect(
    within(view.getByRole("region", { name: "Final output" })).getByTestId("bb-markdown")
      .textContent,
  ).toBe("answer");
});

it("opens a retained agent tab from overview and focuses its tab", () => {
  const view = render(<SubagentsView state={state} overview />);
  const overviewPanel = view.getByRole("tabpanel", { name: "Agents" });
  expect(overviewPanel.hidden).toBe(false);
  const button = required(within(view.getByRole("navigation")).getAllByRole("button")[0]);
  button.focus();
  fireEvent.click(button);
  expect(overviewPanel.hidden).toBe(true);
  expect(document.activeElement).toBe(view.getByRole("tab", { name: "Root" }));
  expect(view.getByRole("region", { name: "Final output" })).toBeDefined();
});

it("retains opened task and conversation disclosures with tool focus during refresh", () => {
  const view = render(<SubagentsView state={enriched} />);
  openFirst(view);
  const task = disclosure(view.container, "task");
  const conversation = disclosure(view.container, "conversation");
  expect(task).not.toBeNull();
  expect(conversation).not.toBeNull();
  fireEvent.click(byCss(task, "summary"));
  fireEvent.click(byCss(conversation, "summary"));
  expect(task.open).toBe(true);
  expect(conversation.open).toBe(true);
  const tool = disclosure(conversation, "tool");
  tool.open = true;
  const summary = byCss(tool, "summary");
  summary.focus();
  const reader = view.getByRole("region", { name: "Captured conversation" });
  reader.scrollTop = 90;
  view.rerender(<SubagentsView state={{ ...enriched, updatedAt: 200 }} />);
  expect(view.container.querySelector(".pi-subagents-task")).toBe(task);
  expect(view.container.querySelector(".pi-subagents-conversation")).toBe(conversation);
  expect(task.open && conversation.open && tool.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  expect(reader.scrollTop).toBe(90);
});

it.each([true, false])(
  "preserves conversation disclosure choice %s when final output arrives",
  (keepOpen) => {
    const row = { ...enrichedRow, capture: { ...enrichedCapture, finalOutput: undefined } };
    const initial = { ...enriched, rows: [row] };
    const view = render(<SubagentsView state={initial} />);
    openFirst(view);
    const conversation = disclosure(view.container, "conversation");
    expect(conversation).not.toBeNull();
    expect(conversation.open).toBe(true);
    if (!keepOpen) {
      fireEvent.click(byCss(conversation, "summary"));
    }
    const tool = disclosure(conversation, "tool");
    tool.open = true;
    const summary = keepOpen ? byCss(tool, "summary") : byCss(conversation, "summary");
    summary.focus();
    const reader = view.getByRole("region", { name: "Captured conversation" });
    reader.scrollTop = 110;
    view.rerender(<SubagentsView state={enriched} />);
    expect(view.container.querySelector(".pi-subagents-conversation")).toBe(conversation);
    expect(conversation.open).toBe(keepOpen);
    expect(tool.open).toBe(true);
    expect(document.activeElement).toBe(summary);
    expect(reader.scrollTop).toBe(110);
  },
);
