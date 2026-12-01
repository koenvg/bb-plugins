// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComponentProps } from "react";
import type { Task, TaskWorkStatus } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { ListView } from "./index.js";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

window.matchMedia = (query: string) => ({
  addEventListener() {},
  addListener() {},
  dispatchEvent: () => false,
  matches: query === COMPACT_VIEWPORT_QUERY,
  media: query,
  onchange: null,
  removeEventListener() {},
  removeListener() {},
});
window.ResizeObserver ??= NoopResizeObserver;

const List = (props: ComponentProps<typeof ListView>) => {
  return (
    <TasksRefreshProvider>
      <ListView {...props} />
    </TasksRefreshProvider>
  );
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps task edits, labels and live thread/PR observations visible after selection", async () => {
  let tasks = [1, 2].map((number) =>
    makeTask({ id: `t${number}`, key: `TSK-${number}`, title: `Task ${number}` }),
  );
  const project = {
    color: "blue",
    createdAt: "2026-07-15T00:00:00Z",
    folderId: null,
    id: (tasks[0] ?? missingValue("Expected tasks[0]")).projectId,
    linkedBbProjectId: null,
    name: "Test",
    nextTaskNumber: 3,
    prefix: "TSK",
  };
  let labels = [{ color: "red", id: "bug", name: "Bug", projectId: project.id }];
  let execution: "working" | "failed" = "working";
  let prState: "open" | "merged" = "open";
  const status = (): TaskWorkStatus => ({
    availability: "available",
    observedAt: new Date().toISOString(),
    pullRequests: {
      availability: "available",
      items: [
        {
          details: "unavailable",
          detailsReason: "integration_absent",
          number: 1,
          state: prState,
          threadIds: ["thr_test"],
          title: "Fix",
          updatedAt: new Date().toISOString(),
          url: "https://github.com/test/repo/pull/1",
        },
      ],
      unavailableThreadIds: [],
    },
    threads: [
      {
        archive: "unarchived",
        execution,
        presetName: "Test",
        threadId: "thr_test",
        title: "Worker",
      },
    ],
  });
  const props = { onRequestSelection: vi.fn(), projectId: project.id, selectedTaskKey: "TSK-1" };
  const slot = renderSlot({ component: List }, props, {
    rpc: {
      listLabels: () => ({ labels }),
      listProjects: () => ({ projects: [project] }),
      listTaskWorkStatus: () => ({ byTaskId: { t1: status(), t2: status() } }),
      listTasks: () => ({ nextCursor: null, tasks }),
    },
  });
  await slot.findByRole("button", { name: /Threads for TSK-1: 1 Running/u });
  expect(
    (
      slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
      missingValue("Expected a non-null value")
    ).dataset.agentState,
  ).toBe("running");
  slot.lifecycle.rerender(<List {...props} selectedTaskKey="TSK-2" />);
  execution = "failed";
  prState = "merged";
  tasks = [
    {
      ...(tasks[0] ?? missingValue("Expected tasks[0]")),
      dueDate: "2026-11-04",
      labelIds: ["bug"],
      title: "Edited",
    },
    tasks[1] ?? missingValue("Expected tasks[1]"),
  ];
  await slot.behavior.emitRealtime("tasks:changed", {});
  await slot.behavior.emitRealtime("threads:changed", { taskId: "t1" });
  await slot.findByRole("button", { name: "Open TSK-1: Edited" });
  await slot.findByRole("button", { name: /Threads for TSK-1: 1 Failed/u });
  expect(
    (
      slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
      missingValue("Expected a non-null value")
    ).dataset.agentState,
  ).toBeUndefined();
  expect(slot.getByRole("button", { name: /PR details for TSK-1:.*Merged/u })).toBeTruthy();
  labels = [{ ...(labels[0] ?? missingValue("Expected labels[0]")), name: "Regression" }];
  await slot.behavior.emitRealtime("projects:changed", {});
  const row =
    slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
    missingValue("Expected a non-null value");
  fireEvent.contextMenu(row);
  fireEvent.keyDown(await slot.findByRole("menuitem", { name: "Labels" }), { key: "ArrowRight" });
  const byRole = await slot.findByRole("menuitemcheckbox", { name: "Regression" });
  expect(byRole.getAttribute("aria-checked")).toBe("true");
});

it("uses the current context action for edits and reports pending writes as unsettled", async () => {
  const task = makeTask({ id: "t1", title: "Original" });
  let finish: ((result: { ok: true; task: Task }) => void) | undefined;
  const oldContext = vi.fn((commit: () => void) => commit());
  const currentContext = vi.fn((commit: () => void) => commit());
  const report = vi.fn();
  const props = {
    onRequestContextChange: oldContext,
    onVisibleOrderChange: report,
    projectId: null,
  };
  const slot = renderSlot({ component: List }, props, {
    rpc: {
      listProjects: () => ({ projects: [] }),
      listTaskWorkStatus: () => ({ byTaskId: {} }),
      listTasks: () => ({ nextCursor: null, tasks: [task] }),
      updateTask: () =>
        (() => {
          const { promise, resolve } = Promise.withResolvers<unknown>();
          finish = resolve;
          return promise;
        })(),
    },
  });
  await slot.findByRole("button", { name: "Open TSK-1: Original" });
  slot.lifecycle.rerender(<List {...props} onRequestContextChange={currentContext} />);
  const row =
    slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
    missingValue("Expected a non-null value");
  fireEvent.click(within(row).getByRole("button", { name: "Change status, currently Todo" }));
  fireEvent.click(await slot.findByRole("menuitem", { name: /Done/u }));
  await waitFor(() =>
    expect(slot.container.querySelector('[data-task-key="TSK-1"]')?.getAttribute("aria-busy")).toBe(
      "true",
    ),
  );
  expect(report.mock.calls.at(-1)?.[0]).toEqual({ keys: ["TSK-1"], settled: false });
  expect(currentContext).toHaveBeenCalledTimes(1);
  expect(oldContext).not.toHaveBeenCalled();
  await act(() => Promise.try(() => finish?.({ ok: true, task: { ...task, status: "done" } })));
  await waitFor(() =>
    expect(
      slot.container.querySelector('[data-task-key="TSK-1"]')?.getAttribute("aria-busy"),
    ).toBeNull(),
  );
  expect(report.mock.calls.at(-1)?.[0]).toEqual({ keys: ["TSK-1"], settled: true });
  expect(
    within(
      slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
        missingValue("Expected a non-null value"),
    ).getByRole("button", { name: "Change status, currently Done" }),
  ).toBeTruthy();
});
