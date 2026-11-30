// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: false,
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
}

const app = await loadPluginApp(() => import("../../app"));
const taskRegistration =
  app.tabs.find(
    (tab): tab is Extract<typeof tab, { context: { kind: "thread" }; availability: "action" }> =>
      tab.id === "task" && tab.availability === "action" && tab.context.kind === "thread",
  ) ?? missingValue("Expected a non-null value");

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT1";

const task = makeTask({
  id: TASK_ID,
  key: "TSK-4",
  number: 4,
  position: 100,
  priority: "high",
  projectId: PROJECT_ID,
  status: "in_progress",
  title: "Ship task embeds",
});

const directiveProps = function directiveProps(attributes: Record<string, string>) {
  return {
    attributes,
    message: {
      id: "msg_1",
      projectId: null,
      threadId: "thr_1",
      turnId: "turn_1",
    },
    openWorkspaceFile: null,
    source: `::task{key="${attributes.key ?? ""}"}`,
  };
};

const taskDetailRpc = function taskDetailRpc(getTaskByKey: () => { task: typeof task }) {
  return {
    getTask: () => ({ task: null }),
    getTaskByKey,
    listAttachments: () => ({ attachments: [] }),
    listLabels: () => ({ labels: [] }),
    listPresets: () => ({ presets: [] }),
    listProjects: () => ({ projects: [] }),
    listTaskThreads: () => ({ taskThreads: [] }),
    listTasks: () => ({ tasks: [] }),
    searchThreads: () => ({ threads: [] }),
  };
};

describe("Tasks app slots", () => {
  it("registers the task directive card and thread panel action", () => {
    expect(app.messageDirectives).toHaveLength(1);
    expect(app.messageDirectives[0]?.id).toBe("task");
    expect(taskRegistration).toMatchObject({
      availability: "action",
      context: { kind: "thread" },
      id: "task",
      title: "Task",
    });
  });
});

describe("Task directive card", () => {
  it("renders live task data with a complete accessible name", async () => {
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );

    const main = await slot.findByRole("button", {
      name: "TSK-4 — Ship task embeds, in progress, high priority — open in side panel",
    });
    expect(main).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      input: { taskKey: "TSK-4" },
      method: "getTaskByKey",
    });
    expect(slot.getByText("TSK-4").closest("[aria-hidden]")).toBeTruthy();
  });

  it("omits the priority glyph and spoken priority when priority is none", async () => {
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task: { ...task, priority: "none" } }) },
      },
    );
    const main = await slot.findByRole("button", {
      name: "TSK-4 — Ship task embeds, in progress — open in side panel",
    });
    expect(main.querySelectorAll("svg")).toHaveLength(1);
  });

  it("opens the side panel on primary click and the Tasks app from the arrow", async () => {
    const openTab = vi.fn(() => true);
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        experimental_panel: { openTab },
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );

    fireEvent.click(await slot.findByText("Ship task embeds"));
    expect(openTab).toHaveBeenCalledWith({
      params: { taskKey: "TSK-4" },
      tab: { availability: "action", context: { kind: "thread" }, id: "task" },
      title: "TSK-4",
    });

    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: {
          params: { taskKey: "TSK-4" },
          tab: { availability: "action", context: { kind: "thread" }, id: "task" },
          title: "TSK-4",
        },
      },
    ]);
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-4 in Tasks" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
  });

  it("falls back to the Tasks app when no side panel is available", async () => {
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );
    fireEvent.click(await slot.findByText("Ship task embeds"));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
  });

  it("shows the title fallback while loading and keeps it when not found", async () => {
    const { promise: pending, resolve: resolveFetch } = Promise.withResolvers<{ task: null }>();
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-9", title: "Old embed work" }),
      { rpc: { getTaskByKey: () => pending } },
    );

    const loading = slot.getByRole("status", { name: "Loading task TSK-9" });
    expect(loading.textContent).toContain("Old embed work");

    (resolveFetch ?? missingValue("Expected resolveFetch"))({ task: null });
    await slot.findByText("Old embed work · not found");
    fireEvent.click(slot.getByRole("button", { name: "Open Tasks" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: {},
      path: "tasks",
    });
  });

  it("renders the generic not-found copy without a title fallback", async () => {
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-9" }),
      {
        rpc: { getTaskByKey: () => ({ task: null }) },
      },
    );
    await slot.findByText("Task not found — deleted, or its key changed");
  });

  it("rejects malformed keys without calling the backend", () => {
    const malformed: Record<string, string>[] = [{}, { key: "  " }, { key: "not a key" }];
    for (const attributes of malformed) {
      const slot = renderSlot(
        app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
        directiveProps(attributes),
        {
          rpc: {},
        },
      );
      slot.getByText("Invalid task link. Expected a task key like TSK-4.");
      expect(slot.rpcCalls).toHaveLength(0);
      cleanup();
    }
  });

  it("offers a retry that refetches after a transport error", async () => {
    let fail = true;
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: {
          getTaskByKey: () => {
            if (fail) {
              throw new Error("boom");
            }
            return { task };
          },
        },
      },
    );
    const retry = await slot.findByRole("button", { name: "Retry" });
    fail = false;
    fireEvent.click(retry);
    await slot.findByText("Ship task embeds");
  });

  it("refetches on matching realtime payloads and ignores unrelated ones", async () => {
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );
    await slot.findByText("Ship task embeds");
    const calls = () => slot.rpcCalls.filter((call) => call.method === "getTaskByKey").length;
    const baseline = calls();

    await slot.emitRealtime("tasks:changed", {
      projectId: PROJECT_ID,
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT9",
    });
    await slot.emitRealtime("projects:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP9",
    });
    expect(calls()).toBe(baseline);

    await slot.emitRealtime("tasks:changed", {
      projectId: PROJECT_ID,
      taskId: TASK_ID,
    });
    await waitFor(() => expect(calls()).toBe(baseline + 1));

    await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
    await waitFor(() => expect(calls()).toBe(baseline + 2));
  });

  it("refetches an unresolved card on any tasks event so new tasks appear", async () => {
    let created = false;
    const slot = renderSlot(
      app.messageDirectives[0] ?? missingValue("Expected app.messageDirectives[0]"),
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task: created ? task : null }) },
      },
    );
    await slot.findByText("Task not found — deleted, or its key changed");
    created = true;
    await slot.emitRealtime("tasks:changed", {
      projectId: PROJECT_ID,
      taskId: TASK_ID,
    });
    await slot.findByText("Ship task embeds");
  });
});

describe("Task embed panel", () => {
  it("renders the task detail for the panel params and links to the app", async () => {
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
      {
        rpc: taskDetailRpc(() => ({ task })),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-4 in Tasks" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
  });

  it("keeps the thread header, open link and detail on A after a rejected switch, then retries to B", async () => {
    const Panel = taskRegistration.component;
    const other = makeTask({
      id: "01HZZZZZZZZZZZZZZZZZZZZZT2",
      key: "TSK-5",
      title: "Other ticket",
    });
    let finishSave!: (result: unknown) => void;
    const updateTask = vi
      .fn()
      .mockImplementationOnce(() =>
        (() => {
          const { promise, resolve } = Promise.withResolvers<unknown>();
          finishSave = resolve;
          return promise;
        })(),
      )
      .mockResolvedValue({ ok: true, task: { ...task, title: "Edited A" } });
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTaskByKey: (raw) => ({
            task: rpcInput(raw).taskKey === "TSK-4" ? task : other,
          }),
          updateTask,
        },
      },
    );
    const title = await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-4 in Tasks" }));
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
    fireEvent.change(title, { target: { value: "Edited A" } });
    slot.lifecycle.rerender(
      <Panel threadId="thr_1" environment={null} params={{ taskKey: "TSK-5" }} />,
    );
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce());
    expect(slot.queryByText("TSK-5")).toBeNull();
    expect(slot.getByText("TSK-4")).toBeTruthy();
    await act(() =>
      Promise.try(() => finishSave({ error: { message: "Save rejected" }, ok: false })),
    );
    const byRole = await slot.findByRole("alert");
    expect(byRole.textContent).toContain("Save rejected");
    expect(slot.getByRole("button", { name: "Open TSK-4 in Tasks" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Open TSK-5 in Tasks" })).toBeNull();
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Edited A");
    fireEvent.click(slot.getByRole("button", { name: "Retry save" }));
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
        "value",
        "Other ticket",
      ),
    );
    expect(slot.getByText("TSK-5")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-5 in Tasks" }));
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-5" },
      path: "tasks",
    });
  });
  it("waits for thread-side edits before opening the ticket in Tasks", async () => {
    let finishSave!: (result: unknown) => void;
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          updateTask: () =>
            (() => {
              const { promise, resolve } = Promise.withResolvers<unknown>();
              finishSave = resolve;
              return promise;
            })(),
        },
      },
    );
    const title = await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.change(title, { target: { value: "Edited before opening" } });
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-4 in Tasks" }));
    expect(slot.inspection.navigateCalls).toEqual([]);
    await act(() =>
      Promise.try(() =>
        finishSave({
          ok: true,
          task: { ...task, title: "Edited before opening" },
        }),
      ),
    );
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
  });
  it("resyncs the embedded task detail after reconnect", async () => {
    let title = "Stale embedded detail";
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
      {
        realtimeConnectionState: "connected",
        rpc: taskDetailRpc(() => ({ task: { ...task, title } })),
      },
    );
    await slot.findByText("Stale embedded detail");

    title = "Recovered embedded detail";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.queryByText("Recovered embedded detail")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered embedded detail");
  });

  it("opens the first linked task when the launcher supplies no key", async () => {
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: null, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTasksForThread: () => ({ tasks: [task] }),
        },
      },
    );
    const byRole = await slot.findByRole("textbox", { name: "Task title" });
    expect(byRole).toHaveProperty("value", "Ship task embeds");
    fireEvent.click(slot.getByRole("button", { name: "Open TSK-4 in Tasks" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-4" },
      path: "tasks",
    });
  });
  it.each(["in_review", "done"] as const)(
    "opens the first of several linked tasks with status %s, including after restore",
    async (status) => {
      const linkedTask = { ...task, status };
      const other = makeTask({ key: "TSK-5", title: "Later linked task" });
      const restore = () =>
        renderSlot(
          taskRegistration,
          { environment: null, params: null, threadId: "thr_1" },
          {
            rpc: {
              ...taskDetailRpc(() => ({ task: linkedTask })),
              getTasksForThread: () => ({ tasks: [linkedTask, other] }),
            },
          },
        );
      const initial = restore();
      await initial.findByRole("button", { name: "Open TSK-4 in Tasks" });
      cleanup();
      const restored = restore();
      const byRole = await restored.findByRole("textbox", { name: "Task title" });
      expect(byRole).toHaveProperty("value", "Ship task embeds");
      expect(restored.queryByText("Later linked task")).toBeNull();
    },
  );

  it.each(["TSK-5", "invalid", "TSK-99"])(
    "keeps the explicit target %s without a linked-task lookup",
    async (taskKey) => {
      const other = makeTask({ key: "TSK-5", title: "Explicit task" });
      const slot = renderSlot(
        taskRegistration,
        { environment: null, params: { taskKey }, threadId: "thr_1" },
        {
          rpc: {
            ...taskDetailRpc(() => ({ task })),
            getTaskByKey: () => ({ task: taskKey === "TSK-5" ? other : null }),
            getTasksForThread: () => ({ tasks: [task] }),
          },
        },
      );
      if (taskKey === "TSK-5") {
        await slot.findByText("Explicit task");
      } else if (taskKey === "invalid") {
        slot.getByText("Open a task card from a message to view it here.");
      } else {
        await slot.findByText("Task TSK-99 was not found.");
      }
      expect(slot.rpcCalls.some(({ method }) => method === "getTasksForThread")).toBe(false);
    },
  );

  it("shows loading while the linked-task lookup is pending", async () => {
    let resolve!: (result: { tasks: (typeof task)[] }) => void;
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: null, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTasksForThread: () =>
            (() => {
              const { promise, resolve: done } = Promise.withResolvers<unknown>();
              resolve = done;
              return promise;
            })(),
        },
      },
    );
    slot.getByRole("status", { name: "Loading linked task" });
    expect(slot.queryByText("No task is linked to this thread.")).toBeNull();
    await act(() => Promise.try(() => resolve({ tasks: [task] })));
    await slot.findByRole("textbox", { name: "Task title" });
  });

  it("distinguishes lookup failure from no linked tasks and supports manual retry", async () => {
    let fail = true;
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: null, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTasksForThread: () => {
            if (fail) {
              throw new Error("Offline");
            }
            return { tasks: [] };
          },
        },
      },
    );
    const byRole = await slot.findByRole("alert");
    expect(byRole.textContent).toContain("Couldn't load the linked task.");
    expect(slot.queryByText("No task is linked to this thread.")).toBeNull();
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await slot.findByText("No task is linked to this thread.");
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("refreshes linked selection on updates and reconnect, retaining details on lookup failure", async () => {
    let tasks: (typeof task)[] = [];
    let fail = false;
    const other = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT2", key: "TSK-5", title: "Next task" });
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: null, threadId: "thr_1" },
      {
        realtimeConnectionState: "connected",
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTaskByKey: (raw) => ({ task: rpcInput(raw).taskKey === "TSK-4" ? task : other }),
          getTasksForThread: () => {
            if (fail) {
              throw new Error("Offline");
            }
            return { tasks };
          },
        },
      },
    );
    await slot.findByText("No task is linked to this thread.");
    tasks = [task];
    await slot.behavior.emitRealtime("threads:changed", { taskId: task.id });
    await slot.findByText("Ship task embeds");
    tasks = [other];
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    const title = await slot.findByText("Next task");
    fail = true;
    await slot.behavior.emitRealtime("tasks:changed", { taskId: other.id });
    await slot.findByRole("alert");
    expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
    expect(slot.getByRole("button", { name: "Open TSK-5 in Tasks" })).toBeTruthy();
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
    expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
  });

  it.each([true, false])("saves before changing linked tasks, with save success %s", async (ok) => {
    let tasks = [task];
    const other = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT2", key: "TSK-5", title: "Next task" });
    let finishSave!: (result: unknown) => void;
    const updateTask = vi.fn(() =>
      (() => {
        const { promise, resolve } = Promise.withResolvers<unknown>();
        finishSave = resolve;
        return promise;
      })(),
    );
    const slot = renderSlot(
      taskRegistration,
      { environment: null, params: null, threadId: "thr_1" },
      {
        rpc: {
          ...taskDetailRpc(() => ({ task })),
          getTaskByKey: (raw) => ({ task: rpcInput(raw).taskKey === "TSK-4" ? task : other }),
          getTasksForThread: () => ({ tasks }),
          updateTask,
        },
      },
    );
    const title = await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.change(title, { target: { value: "Edited linked task" } });
    tasks = [other];
    await slot.behavior.emitRealtime("threads:changed", { taskId: other.id });
    await waitFor(() => expect(updateTask).toHaveBeenCalledOnce());
    expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
    expect(slot.getByRole("button", { name: "Open TSK-4 in Tasks" })).toBeTruthy();
    await act(() =>
      Promise.try(() =>
        finishSave(
          ok
            ? { ok: true, task: { ...task, title: "Edited linked task" } }
            : { error: { message: "Save rejected" }, ok: false },
        ),
      ),
    );
    if (ok) {
      await slot.findByText("Next task");
      slot.getByRole("button", { name: "Open TSK-5 in Tasks" });
    } else {
      const byRole = await slot.findByRole("alert");
      expect(byRole.textContent).toContain("Save rejected");
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
        "value",
        "Edited linked task",
      );
      slot.getByRole("button", { name: "Open TSK-4 in Tasks" });
      expect(slot.queryByRole("button", { name: "Open TSK-5 in Tasks" })).toBeNull();
    }
  });

  it.each(["same task", "lookup failure", "no linked task"])(
    "retains the explicit editor while default lookup is delayed, then returns %s",
    async (outcome) => {
      const Panel = taskRegistration.component;
      let finishLookup!: (result: { tasks: (typeof task)[] }) => void;
      let failLookup!: (error: Error) => void;
      const updateTask = vi.fn().mockResolvedValue({ ok: true, task });
      const slot = renderSlot(
        taskRegistration,
        { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
        {
          rpc: {
            ...taskDetailRpc(() => ({ task })),
            getTasksForThread: () =>
              (() => {
                const { promise, resolve, reject } = Promise.withResolvers<unknown>();
                try {
                  finishLookup = resolve;
                  failLookup = reject;
                } catch (setupError) {
                  reject(setupError);
                }
                return promise;
              })(),
            updateTask,
          },
        },
      );
      const title = await slot.findByRole("textbox", { name: "Task title" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.change(title, { target: { value: "Unsaved explicit edit" } });
        await act(() =>
          Promise.try(() =>
            slot.lifecycle.rerender(<Panel threadId="thr_1" environment={null} params={null} />),
          ),
        );
        slot.getByRole("status", { name: "Loading linked task" });
        expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
        expect(title).toHaveProperty("value", "Unsaved explicit edit");
        slot.getByRole("button", { name: "Open TSK-4 in Tasks" });
        if (outcome === "same task") {
          await act(() => Promise.try(() => finishLookup({ tasks: [task] })));
        } else if (outcome === "no linked task") {
          await act(() => Promise.try(() => finishLookup({ tasks: [] })));
          slot.getByText("No task is linked to this thread.");
          expect(slot.queryByRole("textbox", { name: "Task title" })).toBeNull();
          expect(updateTask).toHaveBeenCalledOnce();
          return;
        } else {
          await act(() => Promise.try(() => failLookup(new Error("Offline"))));
          slot.getByRole("alert");
          slot.getByRole("button", { name: "Retry" });
        }
        expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
        expect(title).toHaveProperty("value", "Unsaved explicit edit");
        expect(updateTask).not.toHaveBeenCalled();
      } finally {
        try {
          cleanup();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  it.each(["same task", "lookup failure", "no linked task"])(
    "autosaves the retained editor while default lookup is delayed, then returns %s",
    async (outcome) => {
      const Panel = taskRegistration.component;
      let savedTask = task;
      let finishLookup!: (result: { tasks: (typeof task)[] }) => void;
      let failLookup!: (error: Error) => void;
      const updateTask = vi.fn((raw: unknown) => {
        savedTask = { ...savedTask, title: rpcInput(raw).title as string };
        return { ok: true, task: savedTask };
      });
      const slot = renderSlot(
        taskRegistration,
        { environment: null, params: { taskKey: "TSK-4" }, threadId: "thr_1" },
        {
          rpc: {
            ...taskDetailRpc(() => ({ task: savedTask })),
            getTasksForThread: () =>
              (() => {
                const { promise, resolve, reject } = Promise.withResolvers<unknown>();
                try {
                  finishLookup = resolve;
                  failLookup = reject;
                } catch (setupError) {
                  reject(setupError);
                }
                return promise;
              })(),
            updateTask,
          },
        },
      );
      const title = await slot.findByRole("textbox", { name: "Task title" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.change(title, { target: { value: "Autosaved explicit edit" } });
        await act(() =>
          Promise.try(() =>
            slot.lifecycle.rerender(<Panel threadId="thr_1" environment={null} params={null} />),
          ),
        );
        slot.getByRole("status", { name: "Loading linked task" });
        expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
        expect(title).toHaveProperty("value", "Autosaved explicit edit");
        expect(updateTask).not.toHaveBeenCalled();

        await act(() => Promise.try(() => vi.advanceTimersByTimeAsync(799)));
        expect(updateTask).not.toHaveBeenCalled();
        await act(() => Promise.try(() => vi.advanceTimersByTimeAsync(1)));
        expect(updateTask).toHaveBeenCalledOnce();
        expect(slot.rpcCalls.filter(({ method }) => method === "updateTask")).toEqual([
          {
            input: { taskId: TASK_ID, title: "Autosaved explicit edit" },
            method: "updateTask",
          },
        ]);
        slot.getByRole("status", { name: "Loading linked task" });
        expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
        expect(title).toHaveProperty("value", "Autosaved explicit edit");
        slot.getByRole("button", { name: "Open TSK-4 in Tasks" });

        if (outcome === "same task") {
          await act(() => Promise.try(() => finishLookup({ tasks: [savedTask] })));
        } else if (outcome === "no linked task") {
          await act(() => Promise.try(() => finishLookup({ tasks: [] })));
          slot.getByText("No task is linked to this thread.");
          expect(slot.queryByRole("textbox", { name: "Task title" })).toBeNull();
          expect(slot.queryByRole("button", { name: "Open TSK-4 in Tasks" })).toBeNull();
        } else {
          await act(() => Promise.try(() => failLookup(new Error("Offline"))));
          expect(slot.getByRole("alert").textContent).toContain("Couldn't load the linked task.");
          slot.getByRole("button", { name: "Retry" });
        }
        expect(slot.queryByRole("status", { name: "Loading linked task" })).toBeNull();
        if (outcome !== "no linked task") {
          expect(slot.getByRole("textbox", { name: "Task title" })).toBe(title);
          expect(title).toHaveProperty("value", "Autosaved explicit edit");
          slot.getByRole("button", { name: "Open TSK-4 in Tasks" });
          expect(slot.queryByText("No task is linked to this thread.")).toBeNull();
        }
        await act(() => Promise.try(() => vi.advanceTimersByTimeAsync(800)));
        expect(updateTask).toHaveBeenCalledOnce();
      } finally {
        try {
          cleanup();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );
});
