// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api/index.js";
import { TasksRefreshProvider } from "./refresh.js";
import { TaskDataProvider, useTaskPreview } from "./task-data.js";

const app = await loadPluginApp(() => import("../app.js"));
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  {
    const runStep = async () => {
      await disposers.pop()?.();
    };
    for await (const _ of (async function* disposeSteps() {
      while (disposers.length) {
        yield runStep();
      }
    })()) {
      continue;
    }
  }
});
const Preview = ({ taskKey }: { taskKey: string }) => {
  const preview = useTaskPreview(taskKey);
  return <output aria-label={taskKey}>{JSON.stringify(preview)}</output>;
};

const setup = function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks-plus" });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Preview invalidation",
    prefix: "PIN",
  });
  const blocker = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Blocker",
  });
  const blocked = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Blocked",
  });
  const unrelated = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Unrelated",
  });
  store.tasks.addTaskDependency(blocker.id, blocked.id);
  const tasks = [blocker, blocked, unrelated];
  const component = () => (
    <TasksRefreshProvider>
      <TaskDataProvider>
        {tasks.map((task) => (
          <Preview key={task.key} taskKey={task.key} />
        ))}
      </TaskDataProvider>
    </TasksRefreshProvider>
  );
  const slot = renderSlot(
    { ...(app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")), component },
    { subPath: "" },
    {
      rpc: { getTaskByKey: (input) => harness.behavior.callRpc("getTaskByKey", input) },
    },
  );
  const read = (key: string) =>
    JSON.parse(slot.getByLabelText(key).textContent ?? missingValue("Expected a non-null value"));
  const calls = (key: string) =>
    slot.inspection.rpcCalls.filter(
      (call) =>
        call.method === "getTaskByKey" && (call.input as { taskKey: string }).taskKey === key,
    ).length;
  let signalIndex = 0;
  const change = async function change(method: string, input: unknown) {
    const result = await harness.behavior.callRpc(method, input);
    if (method === "deleteTask") {
      expect(result).toEqual({ deleted: true });
    } else {
      expect(result).toMatchObject({ ok: true });
    }
    const signals = harness.realtimeSignals.slice(signalIndex);
    signalIndex = harness.realtimeSignals.length;
    expect(signals.some((signal) => signal.channel === "tasks:changed")).toBe(true);
    await Array.fromAsync(signals, (signal) =>
      slot.behavior.emitRealtime(signal.channel, signal.payload),
    );
  };
  return { blocked, blocker, calls, change, read, unrelated };
};

describe("API changes invalidate linked session previews", () => {
  it("refreshes blocker titles, completion, reopening, board moves and deletion without rereading unrelated tasks", async () => {
    const { blocker, blocked, unrelated, read, calls, change } = setup();
    await waitFor(() =>
      expect(read(blocked.key)).toMatchObject({
        current: true,
        data: { blocked: true, openBlockerCount: 1 },
      }),
    );
    await waitFor(() => expect(read(unrelated.key).current).toBe(true));
    const untouched = calls(unrelated.key);
    await change("updateTask", { status: "done", taskId: blocker.id, title: "Renamed blocker" });
    await waitFor(() =>
      expect(read(blocked.key)).toMatchObject({
        current: true,
        data: {
          blocked: false,
          blockedBy: [{ id: blocker.id, status: "done", title: "Renamed blocker" }],
          openBlockerCount: 0,
        },
      }),
    );
    await change("updateTask", { status: "todo", taskId: blocker.id });
    await waitFor(() =>
      expect(read(blocked.key)).toMatchObject({
        current: true,
        data: { blocked: true, blockedBy: [{ status: "todo" }], openBlockerCount: 1 },
      }),
    );
    await change("boardMove", { status: "canceled", taskId: blocker.id });
    await waitFor(() =>
      expect(read(blocked.key)).toMatchObject({
        current: true,
        data: { blocked: false, blockedBy: [{ status: "canceled" }] },
      }),
    );
    await change("deleteTask", { taskId: blocker.id });
    await waitFor(() =>
      expect(read(blocked.key)).toMatchObject({
        current: true,
        data: { blocked: false, blockedBy: [], openBlockerCount: 0 },
      }),
    );
    expect(read(unrelated.key).current).toBe(true);
    expect(calls(unrelated.key)).toBe(untouched);
  });

  it("refreshes the reverse dependency reference and counts when the blocked task changes or is deleted", async () => {
    const { blocker, blocked, unrelated, read, calls, change } = setup();
    await waitFor(() =>
      expect(read(blocker.key)).toMatchObject({
        current: true,
        data: { blocks: [{ id: blocked.id }], openBlockedCount: 1 },
      }),
    );
    await waitFor(() => expect(read(unrelated.key).current).toBe(true));
    const untouched = calls(unrelated.key);
    await change("updateTask", {
      status: "done",
      taskId: blocked.id,
      title: "Renamed blocked task",
    });
    await waitFor(() =>
      expect(read(blocker.key)).toMatchObject({
        current: true,
        data: { blocks: [{ status: "done", title: "Renamed blocked task" }], openBlockedCount: 0 },
      }),
    );
    await change("deleteTask", { taskId: blocked.id });
    await waitFor(() =>
      expect(read(blocker.key)).toMatchObject({
        current: true,
        data: { blocks: [], openBlockedCount: 0 },
      }),
    );
    expect(read(unrelated.key).current).toBe(true);
    expect(calls(unrelated.key)).toBe(untouched);
  });
});
