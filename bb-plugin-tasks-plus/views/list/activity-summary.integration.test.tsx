// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { TaskWorkStatus, ThreadExecution } from "../../shared/contract.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import { ListView } from "./index.js";

beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    addEventListener() {},
    addListener() {},
    dispatchEvent: () => false,
    matches: query === COMPACT_VIEWPORT_QUERY,
    media: query,
    onchange: null,
    removeEventListener() {},
    removeListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const List = () => {
  return (
    <TasksRefreshProvider>
      <ListView projectId="project-a" />
    </TasksRefreshProvider>
  );
};

const renderList = function renderList() {
  const tasks = [
    makeTask({ id: "parent", key: "ALP-1", projectId: "project-a", title: "Parent" }),
    makeTask({
      id: "child",
      key: "ALP-2",
      parentTaskId: "parent",
      projectId: "project-a",
      title: "Child",
    }),
    makeTask({
      id: "other",
      key: "ALP-3",
      projectId: "project-a",
      status: "in_progress",
      title: "Other",
    }),
  ];
  const executions: Record<string, ThreadExecution> = {
    child: "working",
    other: "failed",
    parent: "idle",
  };
  const status = (taskId: string): TaskWorkStatus => ({
    availability: "available",
    observedAt: new Date().toISOString(),
    pullRequests: { availability: "available", items: [], unavailableThreadIds: [] },
    threads: [
      {
        archive: "unarchived",
        execution: executions[taskId] ?? missingValue("Expected executions[taskId]"),
        presetName: "Default",
        threadId: `thr_${taskId}`,
        title: `Agent for ${taskId}`,
      },
    ],
  });
  const observe = vi.fn((raw: unknown) => {
    const ids = rpcInput(raw).taskIds as string[];
    return { byTaskId: Object.fromEntries(ids.map((id) => [id, status(id)])) };
  });
  const slot = renderSlot(
    { component: List },
    {},
    {
      rpc: {
        listLabels: () => ({ labels: [] }),
        listProjects: () => ({ projects: [] }),
        listTaskWorkStatus: observe,
        listTasks: (raw: unknown) => {
          const statuses = rpcInput(raw).statuses as string[] | undefined;
          return {
            nextCursor: null,
            tasks: statuses ? tasks.filter((task) => statuses.includes(task.status)) : tasks,
          };
        },
      },
    },
  );
  return { observe, slot };
};

it("summarizes only observed rows as subtasks and status groups collapse and expand", async () => {
  const { slot, observe } = renderList();
  await slot.findByRole("button", { name: /Threads for ALP-1: 1 Idle/u });
  const headers =
    slot.container.querySelector(".task-list-columns") ?? missingValue("Expected a non-null value");
  expect([...headers.children].map((cell) => cell.textContent)).toEqual([
    "Task",
    "",
    "Subtasks",
    "Agents",
    "Dependencies & PR",
  ]);
  expect(slot.queryByText("Child")).toBeNull();
  const summary = () => slot.getByLabelText("Agent activity for listed tasks").textContent;
  expect(summary()).toBe("1 failed · 1 idle");
  expect(
    rpcInput((observe.mock.calls.at(-1) ?? missingValue("Expected observe.mock.calls.at(-1)"))[0])
      .taskIds,
  ).toEqual(["other", "parent"]);
  expect(slot.queryByText("Agent activity loading")).toBeNull();

  fireEvent.click(slot.getByRole("button", { name: "Expand subtasks of ALP-1" }));
  await slot.findByRole("button", { name: /Threads for ALP-2: 1 Running/u });
  expect(summary()).toBe("1 failed · 1 running · 1 idle");

  fireEvent.click(slot.getByRole("button", { name: "Todo" }));
  await waitFor(() => expect(summary()).toBe("1 failed"));
  expect(slot.queryByText("Parent")).toBeNull();
  expect(slot.queryByText("Child")).toBeNull();
  expect(slot.queryByText("Agent activity loading")).toBeNull();

  fireEvent.click(slot.getByRole("button", { name: "In Progress" }));
  await waitFor(() => expect(slot.queryByLabelText("Agent activity for listed tasks")).toBeNull());
  expect(slot.queryByText("Agent activity loading")).toBeNull();

  fireEvent.click(slot.getByRole("button", { name: "Todo" }));
  await slot.findByRole("button", { name: /Threads for ALP-2: 1 Running/u });
  expect(summary()).toBe("1 running · 1 idle");
});

it("keeps activity counts consistent with the filtered rows and their visible parent context", async () => {
  const { slot } = renderList();
  await slot.findByRole("button", { name: /Threads for ALP-1: 1 Idle/u });
  fireEvent.click(slot.getByRole("button", { name: "Status" }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Todo" }));
  await slot.findByRole("button", { name: /Threads for ALP-2: 1 Running/u });
  await waitFor(() => {
    expect(slot.getByLabelText("Agent activity for listed tasks").textContent).toBe(
      "1 running · 1 idle",
    );
  });
  expect(slot.queryByText("Other")).toBeNull();
  expect(slot.queryByText("Agent activity loading")).toBeNull();
});
