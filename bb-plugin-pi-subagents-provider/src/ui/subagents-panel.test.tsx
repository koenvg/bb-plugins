// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { SubagentsPanel } from "./subagents-panel.js";

const h = vi.hoisted(() => {
  const list = vi.fn();
  return { list, sdk: { threads: { events: { list } } } };
});
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSdk: () => h.sdk,
}));

installTestPluginRuntime();
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

const panelContext = { environment: null };
const state = {
  availability: "available",
  kind: "pi-subagents-view",
  omitted: 0,
  reason: "",
  rows: [
    {
      capture: { capturedAt: 1, finalOutput: "accepted answer", status: "captured" },
      generation: 1,
      id: "owned",
      incomplete: false,
      kind: "subagent",
      label: "reviewer",
      observedAt: 1,
      runId: "r",
      sessionId: "pi",
      source: "foreground",
      state: "complete",
    },
  ],
  updatedAt: 1,
  version: 1,
};
const event = (kind: string, payload: unknown) => ({
  data: { kind, payload },
  type: "thread/extensionState/updated",
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("uses the public event list, filters its qualified kind and restores accepted data after remount", async () => {
  h.list.mockResolvedValue([
    event("other/fake", { ...state, rows: [] }),
    event("pi-subagents-provider/pi-subagents-view", state),
  ]);
  const first = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />);
  fireEvent.click(await first.findByRole("button", { name: /reviewer.*Entry/u }));
  await waitFor(() => expect(first.getByText("accepted answer")).toBeDefined());
  expect((h.list.mock.calls[0] ?? missingValue("Expected h.list.mock.calls[0]"))[0]).toMatchObject({
    limit: "64",
    order: "desc",
    threadId: "owned-thread",
    types: ["thread/extensionState/updated"],
  });
  const signal = (h.list.mock.calls[0] ?? missingValue("Expected h.list.mock.calls[0]"))[0]
    .signal as AbortSignal;
  first.unmount();
  expect(signal.aborted).toBe(true);
  const next = {
    ...state,
    rows: state.rows.map((row) => ({
      ...row,
      capture: { capturedAt: 2, reason: "Artifact missing", status: "unavailable" },
    })),
  };
  h.list.mockResolvedValue([
    event("pi-subagents-provider/pi-subagents-view", next),
    event("pi-subagents-provider/pi-subagents-view", state),
  ]);
  const second = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />);
  fireEvent.click(await second.findByRole("button", { name: /reviewer.*Entry/u }));
  await waitFor(() => expect(second.getByText("accepted answer")).toBeDefined());
  expect(second.getByText(/Capture unavailable: Artifact missing/u)).toBeDefined();
});
it("keeps a full-window history notice without treating accepted current data as an error", async () => {
  h.list.mockResolvedValue(
    Array.from({ length: 64 }, () => event("pi-subagents-provider/pi-subagents-view", state)),
  );
  const view = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />);
  fireEvent.click(await view.findByRole("button", { name: /reviewer.*Entry/u }));
  await waitFor(() => expect(view.getByText("accepted answer")).toBeDefined());
  expect(view.getByRole("status").textContent).toContain(
    "Older history may be outside this bounded window.",
  );
  expect(view.queryByRole("alert")).toBeNull();
});

it("shows unsupported stored state rather than accepting it as an empty success", async () => {
  h.list.mockResolvedValue([
    event("pi-subagents-provider/pi-subagents-view", { ...state, version: 2 }),
  ]);
  const view = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />);
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain("unsupported or malformed"),
  );
});

const background = {
  ...(state.rows[0] ?? missingValue("Expected state.rows[0]")),
  capture: { capturedAt: 1, finalOutput: "background answer", status: "captured" },
  id: "background-owned",
  label: "Builder",
  runId: "bg",
  source: "background",
};
it("selects a requested background root after loading and keeps manual selection across refresh", async () => {
  vi.useFakeTimers();
  try {
    h.list.mockResolvedValue([
      event("pi-subagents-provider/pi-subagents-view", {
        ...state,
        rows: [...state.rows, background],
      }),
    ]);
    const view = render(
      <SubagentsPanel
        {...panelContext}
        threadId="owned-thread"
        params={{ rowId: background.id }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.getByRole("article", { name: "Child detail" }).textContent).toContain(
      "background answer",
    );
    fireEvent.click(view.getByRole("tab", { name: "Agents" }));
    fireEvent.click(view.getByRole("button", { name: /reviewer/u }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(view.getByRole("article", { name: "Child detail" }).textContent).toContain(
      "accepted answer",
    );
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});
it.each([{ rowId: "missing" }, { rowId: "x".repeat(1801) }, { rowId: 42 }, { rowId: "owned" }])(
  "reports unavailable or invalid targets without showing the wrong detail: %j",
  async (params) => {
    h.list.mockResolvedValue([
      event("pi-subagents-provider/pi-subagents-view", {
        ...state,
        rows: [...state.rows, background],
      }),
    ]);
    const view = render(
      <SubagentsPanel {...panelContext} threadId="owned-thread" params={params} />,
    );
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toMatch(/unavailable|invalid/u),
    );
    expect(view.queryByRole("article", { name: "Child detail" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Builder/u }));
    expect(view.getByRole("article", { name: "Child detail" }).textContent).toContain(
      "background answer",
    );
  },
);
it("applies a changed target without using a stale selection", async () => {
  h.list.mockResolvedValue([
    event("pi-subagents-provider/pi-subagents-view", {
      ...state,
      rows: [...state.rows, background],
    }),
  ]);
  const view = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={null} />);
  fireEvent.click(await view.findByRole("button", { name: /reviewer.*Entry/u }));
  expect(view.getByRole("article").textContent).toContain("accepted answer");
  view.rerender(
    <SubagentsPanel {...panelContext} threadId="owned-thread" params={{ rowId: background.id }} />,
  );
  expect(view.getByRole("article", { name: "Child detail" }).textContent).toContain(
    "background answer",
  );
});

it("opens an unselected overview and preserves a manual choice on refresh", async () => {
  vi.useFakeTimers();
  try {
    h.list.mockResolvedValue([
      event("pi-subagents-provider/pi-subagents-view", {
        ...state,
        rows: [...state.rows, background],
      }),
    ]);
    const view = render(
      <SubagentsPanel {...panelContext} threadId="owned-thread" params={{ overview: true }} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.queryByRole("article", { name: "Child detail" })).toBeNull();
    expect(view.getByRole("tabpanel", { name: "Agents" }).hidden).toBe(false);
    expect(
      (
        view.getByRole("tab", { name: "Agents" }).querySelector(".pi-subagents-tab-count") ??
        missingValue("Expected a non-null value")
      ).textContent,
    ).toBe("2");
    expect(view.queryByText("Select a captured run to view its detail.")).toBeNull();
    expect(view.queryByRole("alert")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Builder/u }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(view.getByRole("article", { name: "Child detail" }).textContent).toContain(
      "background answer",
    );
    view.rerender(
      <SubagentsPanel
        {...panelContext}
        threadId="owned-thread"
        params={{ rowId: background.id }}
      />,
    );
    view.rerender(
      <SubagentsPanel {...panelContext} threadId="owned-thread" params={{ overview: true }} />,
    );
    expect(view.queryByRole("article", { name: "Child detail" })).toBeNull();
    expect(view.getAllByRole("article", { hidden: true })).toHaveLength(1);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("retains task attribution when its event leaves the window without replacing the open reader", async () => {
  vi.useFakeTimers();
  try {
    const current = {
      ...background,
      capture: {
        capturedAt: 2,
        messages: [{ kind: "toolCall", name: "read", role: "assistant", text: "synthetic input" }],
        status: "captured",
      },
      id: '["pi","background","bg","step:0"]',
      kind: "step",
      runId: "step:0",
    };
    const payload = (rows: unknown[]) =>
      event("pi-subagents-provider/pi-subagents-view", { ...state, rows });
    const latest = payload([current]);
    const older = payload([
      {
        ...current,
        capture: { ...current.capture, capturedAt: 1, task: "Original task attribution" },
      },
    ]);
    h.list
      .mockResolvedValueOnce([...Array.from({ length: 63 }, () => latest), older])
      .mockResolvedValue(Array.from({ length: 64 }, () => latest));
    const view = render(<SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />);
    await act(async () => {
      await Promise.resolve();
    });
    const selected = view.getByRole("button", { name: /Original task attribution/u });
    fireEvent.click(selected);
    const reader = view.getByRole("region", { name: "Captured conversation" });
    const task =
      view.container.querySelector<HTMLDetailsElement>(".pi-subagents-task") ??
      missingValue("Expected a non-null value");
    const conversation =
      view.container.querySelector<HTMLDetailsElement>(".pi-subagents-conversation") ??
      missingValue("Expected a non-null value");
    const tool =
      view.container.querySelector<HTMLDetailsElement>(".pi-subagents-tool") ??
      missingValue("Expected a non-null value");
    fireEvent.click(
      task.querySelector("summary") ?? missingValue('Expected task.querySelector("summary")'),
    );
    fireEvent.click(
      tool.querySelector("summary") ?? missingValue('Expected tool.querySelector("summary")'),
    );
    (
      tool.querySelector("summary") ?? missingValue('Expected tool.querySelector("summary")')
    ).focus();
    expect(task.open).toBe(true);
    expect(tool.open).toBe(true);
    const focused = document.activeElement;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(view.getByRole("heading", { level: 3, name: "Builder" }).textContent).toBe("Builder");
    expect(
      (
        task.querySelector('[data-testid="bb-markdown"]') ??
        missingValue("Expected a non-null value")
      ).textContent,
    ).toBe("Original task attribution");
    expect(view.getByRole("button", { hidden: true, name: /Original task attribution/u })).toBe(
      selected,
    );
    expect(view.getByRole("region", { name: "Captured conversation" })).toBe(reader);
    expect(view.container.querySelector(".pi-subagents-task")).toBe(task);
    expect(view.container.querySelector(".pi-subagents-conversation")).toBe(conversation);
    expect(view.container.querySelector(".pi-subagents-tool")).toBe(tool);
    expect(task.open && conversation.open && tool.open).toBe(true);
    expect(document.activeElement).toBe(focused);
    expect(view.queryByText("Task attribution not captured.")).toBeNull();
    expect(view.getByRole("status").textContent).toContain("bounded window");
    view.unmount();
    const reopened = render(
      <SubagentsPanel {...panelContext} threadId="owned-thread" params={{}} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(reopened.getByRole("button", { name: /Builder.*Entry/u }));
    expect(reopened.queryByRole("heading", { name: "Original task attribution" })).toBeNull();
    expect(reopened.getByText("Task attribution not captured.")).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("clears retained attribution on thread changes and ignores a late reply from the previous thread", async () => {
  vi.useFakeTimers();
  try {
    const payload = (task?: string) => [
      event("pi-subagents-provider/pi-subagents-view", {
        ...state,
        rows: [
          {
            ...background,
            capture: { capturedAt: 1, status: "captured", ...(task ? { task } : {}) },
          },
        ],
      }),
    ];
    let finishOld!: (events: ReturnType<typeof payload>) => void;
    h.list
      .mockResolvedValueOnce(payload("Thread A task"))
      .mockImplementationOnce(() =>
        (() => {
          const { promise, resolve } = Promise.withResolvers<unknown>();
          finishOld = resolve;
          return promise;
        })(),
      )
      .mockResolvedValue(payload());
    const view = render(<SubagentsPanel {...panelContext} threadId="thread-a" params={{}} />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(view.getByRole("button", { name: /Builder.*Entry/u }));
    expect(
      (
        view.container.querySelector(".pi-subagents-task") ??
        missingValue("Expected a non-null value")
      ).textContent,
    ).toContain("Thread A task");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    const oldSignal = (h.list.mock.calls[1] ?? missingValue("Expected h.list.mock.calls[1]"))[0]
      .signal as AbortSignal;
    view.rerender(<SubagentsPanel {...panelContext} threadId="thread-b" params={{}} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(oldSignal.aborted).toBe(true);
    expect(
      view
        .getAllByRole("tab")
        .map(
          (tab) =>
            (
              tab.querySelector(".pi-subagents-tab-label") ??
              missingValue("Expected a non-null value")
            ).textContent,
        ),
    ).toEqual(["Agents"]);
    expect(view.queryByText("Thread A task")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Builder.*Entry/u }));
    expect(view.getByText("Task attribution not captured.")).toBeDefined();
    await act(() =>
      Promise.try(() => {
        finishOld(payload("Late thread A task"));
      }),
    );
    expect(view.queryByText("Late thread A task")).toBeNull();
    expect(view.getByText("Task attribution not captured.")).toBeDefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(h.list).toHaveBeenCalledTimes(4);
    expect(
      (h.list.mock.calls[3] ?? missingValue("Expected h.list.mock.calls[3]"))[0].threadId,
    ).toBe("thread-b");
  } finally {
    vi.useRealTimers();
  }
});
