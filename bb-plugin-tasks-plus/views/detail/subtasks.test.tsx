// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../../api";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Task, TaskDependencyRef } from "../../shared/contract.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

window.matchMedia ??= (query: string) => ({
  addEventListener: () => {},
  addListener: () => {},
  dispatchEvent: () => false,
  matches: false,
  media: query,
  onchange: null,
  removeEventListener: () => {},
  removeListener: () => {},
});
window.ResizeObserver ??= NoopResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

const task = function task(number: number, overrides: Partial<Task> = {}): Task {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `ABC-${number}`,
    number,
    position: number,
    projectId: PROJECT_ID,
    title: `Task ${number}`,
    ...overrides,
  });
};

const ref = function ref(number: number, status: Task["status"]): TaskDependencyRef {
  return {
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `ABC-${number}`,
    status,
    title: `Task ${number}`,
  };
};

const renderParent = function renderParent(
  subtasks: () => Task[],
  parent = task(1),
  createTask?: (raw: unknown) => Promise<unknown>,
) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "task/ABC-1" },
    {
      rpc: {
        ...(createTask ? { createTask } : {}),
        getTaskByKey: () => ({ task: parent }),
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({
          projects: [
            {
              color: "blue",
              createdAt: "2026-07-15T00:00:00.000Z",
              folderId: null,
              id: PROJECT_ID,
              linkedBbProjectId: null,
              name: "ABC project",
              nextTaskNumber: 10,
              prefix: "ABC",
            },
          ],
        }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) =>
          rpcInput(raw).parentTaskId
            ? { nextCursor: null, tasks: subtasks() }
            : { nextCursor: null, tasks: [parent] },
        sidebarSummary: () => ({ projects: [] }),
      },
      sdk: {
        threads: {
          get: (input) =>
            Promise.try(
              ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
              input,
            ),
        },
      },
    },
  );
};

const subtaskRow = async function subtaskRow(slot: ReturnType<typeof renderParent>, key: string) {
  const byText = await slot.findByText(key);
  const row = byText.closest("button");
  return within(row ?? missingValue("Expected row"));
};

const blockedSubtask = task(2, {
  blocked: true,
  blockedBy: [ref(7, "todo")],
  openBlockerCount: 1,
  parentTaskId: task(1).id,
});
const blockingSubtask = task(3, {
  blocks: [ref(8, "todo"), ref(9, "in_progress")],
  openBlockedCount: 2,
  parentTaskId: task(1).id,
});
const plainSubtask = task(4, { parentTaskId: task(1).id });

describe("sub-task rows in the parent detail view", () => {
  it("creates todo from an attributed parent without inheriting its creator", async () => {
    const host = createFakePluginHost({ pluginId: "subtask-attribution" });
    try {
      const store = createStore(host.bb);
      store.tasks.createProject({
        color: "blue",
        id: PROJECT_ID,
        name: "ABC project",
        prefix: "ABC",
      });
      const parent = store.tasks.createTask({
        createdByThreadId: "thr_open_creator",
        projectId: PROJECT_ID,
        title: "Attributed parent",
      });
      registerTasksApi(host.bb, store);
      const calls: Record<string, unknown>[] = [];
      const slot = renderParent(
        () => store.tasks.listSubtasks(parent.id).map((entry) => makeTask(entry)),
        makeTask(parent),
        (raw) =>
          Promise.try(() => {
            calls.push(rpcInput(raw));
            return host.harness.callRpc("createTask", rpcInput(raw));
          }),
      );
      const byText = await slot.findByText("Not archived");
      expect(byText.textContent).toBe("Not archived");
      fireEvent.click(await slot.findByRole("button", { name: "Add sub-task" }));
      const input = slot.getByPlaceholderText("Sub-task of ABC-1…");
      fireEvent.change(input, { target: { value: "Independent child" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await slot.findByText("Independent child");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.createdByThreadId ?? null).toBeNull();
      expect(store.tasks.listSubtasks(parent.id)).toMatchObject([
        {
          createdByThreadId: null,
          parentTaskId: parent.id,
          status: "todo",
          title: "Independent child",
        },
      ]);
      expect(store.tasks.getTask(parent.id)?.createdByThreadId).toBe("thr_open_creator");
      expect(host.harness.sdk.callsTo("threads.get")).toEqual([]);
    } finally {
      await host.harness.dispose();
    }
  });
  it("shares task-only blocker labels and keeps subtask host navigation", async () => {
    const slot = renderParent(() => [
      {
        ...blockedSubtask,
        blocks: [ref(8, "todo")],
        createdByThreadId: "thr_creator",
        openBlockedCount: 1,
        openBlockerCount: 1,
      },
    ]);
    const row = await subtaskRow(slot, "ABC-2");
    expect(row.getByText("Blocked by 1 task").textContent).toBe("Blocked by 1 task");
    expect(row.getByText("Blocks 1 task").textContent).toBe("Blocks 1 task");
    expect(row.getByText("Task 2").textContent).toBe("Task 2");
    expect(slot.getByText("ABC-2").closest("button")?.getAttribute("title")).toBe("Todo");
    fireEvent.click(row.getByText("Task 2"));
    await waitFor(() =>
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        options: { subPath: "task/ABC-2" },
        path: "tasks",
      }),
    );
    expect(slot.inspection.sdkCalls.filter((call) => call.method === "threads.get")).toEqual([]);
  });
  it("show dependency badges per sub-task", async () => {
    const slot = renderParent(() => [blockedSubtask, blockingSubtask, plainSubtask]);

    const result = await subtaskRow(slot, "ABC-2");
    expect(result.getByText("Blocked by 1 task")).toBeTruthy();
    const result2 = await subtaskRow(slot, "ABC-3");
    expect(result2.getByText("Blocks 2 tasks")).toBeTruthy();
    const plain = await subtaskRow(slot, "ABC-4");
    expect(plain.queryByText(/Blocked by|Blocks/u)).toBeNull();
  });

  it("drop the blocked badge when the blocker is done", async () => {
    let current = blockedSubtask;
    const slot = renderParent(() => [current]);
    const result = await subtaskRow(slot, "ABC-2");
    expect(result.getByText("Blocked by 1 task")).toBeTruthy();

    current = {
      ...blockedSubtask,
      blocked: false,
      blockedBy: [ref(7, "done")],
      openBlockerCount: 0,
    };
    await slot.emitRealtime("tasks:changed", {
      projectId: PROJECT_ID,
      taskId: ref(7, "done").id,
    });

    await waitFor(async () => {
      const updated = await subtaskRow(slot, "ABC-2");
      return expect(updated.queryByText("Blocked by 1 task")).toBeNull();
    });
  });
});
