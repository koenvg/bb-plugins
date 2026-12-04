// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createElement, useLayoutEffect } from "react";
import type { ComponentProps } from "react";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api/index.js";
import { TasksRefreshProvider, useTasksRefresh } from "../../shell/refresh.js";
import type { Task, TaskWorkStatus } from "../../shared/contract.js";
import { mockPrStatusRpc, rpcInput } from "../../test-fixtures.js";
import { useTaskListMeta } from "./data.js";
import { ListView } from "./index.js";
import { registerLifecycle } from "../../lifecycle/index.js";

import { ThreadSummary } from "./thread-summary.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

const disposers: (() => Promise<void>)[] = [];
window.matchMedia ??= (query: string) => ({
  addEventListener() {},
  addListener() {},
  dispatchEvent: () => false,
  matches: false,
  media: query,
  onchange: null,
  removeEventListener() {},
  removeListener() {},
});
window.ResizeObserver ??= NoopResizeObserver;
const List = (props: ComponentProps<typeof ListView>) => (
  <TasksRefreshProvider>
    <ListView {...props} />
  </TasksRefreshProvider>
);
afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
  vi.useRealTimers();
});

it("renders Idle to Running to Idle from background-only lifecycle publications and the real API reader", async () => {
  let activeBackgroundAgentCount = 0;
  const snapshot = () =>
    makeThreadResponse({ activeBackgroundAgentCount, id: "thr_background", status: "idle" });
  const get = vi.fn(() => Promise.try(() => snapshot()));
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks", sdk: { threads: { get } } });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({ color: "blue", name: "Background", prefix: "BKG" });
  const task = {
    ...store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: "Background badge",
    }),
    labelIds: [],
  };
  store.tasks.upsertTaskThread({
    liveStatus: "idle",
    presetName: "Worker",
    taskId: task.id,
    threadId: "thr_background",
    title: "Worker",
  });
  registerTasksApi(bb, store);
  await registerLifecycle(bb, store);
  const Probe = () => {
    const query = useTaskListMeta([task], "all");
    return <ThreadSummary taskKey={task.key} meta={query.data?.get(task.id)} />;
  };
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listTaskWorkStatus: (input) => harness.behavior.callRpc("listTaskWorkStatus", input),
      },
    },
  );
  const badge = (label: string) =>
    slot.findByRole("button", { name: new RegExp(`Threads for ${task.key}: ${label}`, "u") });
  const result = await badge("1 Idle");
  expect(result.textContent).toContain("1 Idle");
  let signalIndex = 0;
  await Array.fromAsync(
    [
      [1, "1 Running", "working"],
      [0, "1 Idle", "idle"],
    ] as const,
    async ([count, label, status]) => {
      activeBackgroundAgentCount = count;
      await harness.behavior.emitThreadEvent("experimental_thread.events", {
        sequence: 12,
        thread: snapshot(),
      });
      const signals = harness.realtimeSignals.slice(signalIndex);
      signalIndex = harness.realtimeSignals.length;
      expect(signals).toEqual([{ channel: "threads:changed", payload: { taskId: task.id } }]);
      await Array.fromAsync(signals, (signal) =>
        slot.behavior.emitRealtime(signal.channel, signal.payload),
      );
      const result2 = await badge(label);
      expect(result2.textContent).toContain(label);
      expect(store.tasks.listTaskThreads(task.id).map((thread) => thread.liveStatus)).toEqual([
        status,
      ]);
      expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
    },
  );
  expect(get).toHaveBeenCalledTimes(4);
  expect(harness.realtimeSignals).toEqual([
    { channel: "threads:changed", payload: { taskId: task.id } },
    { channel: "threads:changed", payload: { taskId: task.id } },
  ]);
});

it("shares thread reads across sequential visible chunks, retains every association and reads fresh execution on the next refresh", async () => {
  let status: "active" | "idle" = "active";
  let unreadable = true;
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(({ threadId }: { threadId: string }) => {
      if (threadId === "thr_unreadable" && unreadable) {
        throw new Error("offline");
      }
      return makeThreadResponse({ id: threadId, status });
    }, input),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Work",
    prefix: "WRK",
  });
  const tasks = Array.from({ length: 501 }, (_, i) => ({
    ...store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: `Task ${i}`,
    }),
    labelIds: [],
  }));
  for (const task of tasks) {
    for (const threadId of ["thr_shared", "thr_unreadable"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "completed",
        presetName: "Worker",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }
  }
  registerTasksApi(bb, store);
  let latest: Map<string, TaskWorkStatus> | undefined;
  const Probe = ({ rows }: { rows: Task[] }) => {
    const { data } = useTaskListMeta(rows, "all");
    useLayoutEffect(() => {
      latest = data;
    }, [data]);
    const refresh = useTasksRefresh();
    const handleRefresh = refresh.refresh;
    return (
      <button type="button" onClick={handleRefresh}>
        Refresh
      </button>
    );
  };
  const Root = (props: { rows: Task[] }) => (
    <TasksRefreshProvider>{createElement(Probe, props)}</TasksRefreshProvider>
  );
  const slot = renderSlot(
    { component: Root },
    { rows: tasks },
    {
      rpc: {
        listTaskWorkStatus: (input) => harness.behavior.callRpc("listTaskWorkStatus", input),
      },
    },
  );
  await waitFor(() => expect(latest?.size).toBe(501));
  expect(get).toHaveBeenCalledTimes(2);
  for (const id of ["thr_shared", "thr_unreadable"]) {
    expect(get.mock.calls.filter(([input]) => input.threadId === id)).toHaveLength(1);
  }
  for (const task of tasks) {
    expect(
      (
        (latest ?? missingValue("Expected latest")).get(task.id) ??
        missingValue("Expected a non-null value")
      ).threads,
    ).toHaveLength(2);
    expect((latest ?? missingValue("Expected latest")).get(task.id)).toMatchObject({
      availability: "available",
      threads: expect.arrayContaining([
        {
          archive: "unarchived",
          execution: "working",
          presetName: "Worker",
          threadId: "thr_shared",
          title: expect.any(String),
        },
        {
          archive: "unknown",
          execution: "unavailable",
          presetName: "Worker",
          threadId: "thr_unreadable",
          title: expect.any(String),
        },
      ]),
    });
  }
  status = "idle";
  unreadable = false;
  fireEvent.click(slot.getByText("Refresh"));
  await waitFor(() =>
    expect(
      (
        (
          (latest ?? missingValue("Expected latest")).get(
            (tasks[500] ?? missingValue("Expected tasks[500]")).id,
          ) ?? missingValue("Expected a non-null value")
        ).threads[0] ?? missingValue("Expected a non-null value")
      ).execution,
    ).toBe("idle"),
  );
  expect(get).toHaveBeenCalledTimes(4);
  for (const id of ["thr_shared", "thr_unreadable"]) {
    expect(get.mock.calls.filter(([input]) => input.threadId === id)).toHaveLength(2);
  }
  for (const task of tasks) {
    expect(
      (
        (latest ?? missingValue("Expected latest")).get(task.id) ??
        missingValue("Expected a non-null value")
      ).threads,
    ).toHaveLength(2);
    expect(
      (
        (latest ?? missingValue("Expected latest")).get(task.id) ??
        missingValue("Expected a non-null value")
      ).threads,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ execution: "idle", threadId: "thr_shared" }),
        expect.objectContaining({
          execution: "idle",
          threadId: "thr_unreadable",
        }),
      ]),
    );
  }
  expect(
    harness.inspection.sdk.calls.every((call) =>
      ["threads.get", "plugins.list"].includes(call.path),
    ),
  ).toBe(true);
  expect(harness.realtimeSignals).toEqual([]);
});

it("updates archived failure, unarchive and confirmed deletion through the mounted 60-second refresh without lifecycle writes", async () => {
  vi.useFakeTimers();
  let archivedAt: number | null = 1;
  let deletedAt: number | null = null;
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          archivedAt,
          deletedAt,
          id: threadId,
          status: "error",
        }),
      input,
    ),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Work",
    prefix: "WRK",
  });
  const task = {
    ...store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: "Archive work",
    }),
    labelIds: [],
  };
  store.tasks.upsertTaskThread({
    liveStatus: "completed",
    presetName: "Worker",
    taskId: task.id,
    threadId: "thr_worker",
    title: "Worker",
  });
  const before = store.tasks.listTaskThreads(task.id);
  registerTasksApi(bb, store);
  const Probe = () => {
    const query = useTaskListMeta([task], "all");
    return <ThreadSummary taskKey={task.key} meta={query.data?.get(task.id)} />;
  };
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listTaskWorkStatus: (input) => harness.behavior.callRpc("listTaskWorkStatus", input),
      },
    },
  );
  await act(async () => {});
  const control = () =>
    slot.getByRole("button", { name: new RegExp(`Threads for ${task.key}`, "u") });
  expect(control().textContent).toContain("1 Failed");
  expect(control().textContent).toContain("All archived");
  archivedAt = null;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(control().textContent).toContain("1 Failed");
  expect(control().textContent).not.toContain("archived");
  archivedAt = 2;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(control().textContent).toContain("All archived");
  deletedAt = 3;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(control().textContent).toContain("1 Removed");
  expect(control().textContent).not.toContain("archived");
  expect(get).toHaveBeenCalledTimes(4);
  expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
  expect(
    (store.tasks.getTask(task.id) ?? missingValue("Expected store.tasks.getTask(task.id)")).status,
  ).toBe("in_review");
  expect(
    harness.inspection.sdk.calls.every((call) =>
      ["threads.get", "plugins.list"].includes(call.path),
    ),
  ).toBe(true);
  expect(harness.realtimeSignals).toEqual([]);
  slot.lifecycle.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("shares settled environment successes, absence and failures across 501 sequential rows, then reads fresh PR lifecycle and recovery on the next refresh", async () => {
  let phase = 0;
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          environmentId:
            threadId === "thr_a" || threadId === "thr_b" ? "env_shared" : `env_${threadId}`,
          id: threadId,
          status: "idle",
        }),
      input,
    ),
  );
  const pullRequest = vi.fn((input: { environmentId: string }) =>
    Promise.try(({ environmentId }: { environmentId: string }) => {
      if (environmentId === "env_thr_none") {
        return { outcome: "absent" as const };
      }
      if (environmentId === "env_thr_bad" && phase === 0) {
        throw new Error("offline");
      }
      return {
        outcome: "available" as const,
        pullRequest: {
          number: 42,
          state: phase === 0 ? ("open" as const) : ("merged" as const),
          title: "Work",
          updatedAt: "2026-10-02T00:00:00Z",
          url: `https://github.com/koenvg/${environmentId === "env_shared" ? "bb-plugins" : "other"}/pull/42`,
        },
      };
    }, input),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { plugins: { callRpc: mockPrStatusRpc(pullRequest) }, threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "PR work",
    prefix: "PRW",
  });
  const tasks = Array.from({ length: 501 }, (_, i) => ({
    ...store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: `Task ${i}`,
    }),
    labelIds: [],
  }));
  for (const task of tasks) {
    for (const threadId of ["thr_a", "thr_b", "thr_bad", "thr_none"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "completed",
        presetName: "Worker",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }
  }
  const before = store.tasks.listTaskThreads((tasks[0] ?? missingValue("Expected tasks[0]")).id);
  registerTasksApi(bb, store);
  let latest: Map<string, TaskWorkStatus> | undefined;
  const Probe = () => {
    const { data } = useTaskListMeta(tasks, "all");
    useLayoutEffect(() => {
      latest = data;
    }, [data]);
    const handleRefresh = useTasksRefresh().refresh;
    return (
      <button type="button" onClick={handleRefresh}>
        Refresh PRs
      </button>
    );
  };
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listTaskWorkStatus: (input) => harness.behavior.callRpc("listTaskWorkStatus", input),
      },
    },
  );
  await waitFor(() => expect(latest?.size).toBe(501));
  expect(pullRequest).toHaveBeenCalledTimes(3);
  expect(get).toHaveBeenCalledTimes(4);
  for (const task of tasks) {
    expect((latest ?? missingValue("Expected latest")).get(task.id)).toMatchObject({
      pullRequests: {
        availability: "partial",
        items: [
          {
            details: "unavailable",
            state: "open",
            threadIds: expect.arrayContaining(["thr_a", "thr_b"]),
            url: "https://github.com/koenvg/bb-plugins/pull/42",
          },
        ],
        unavailableThreadIds: ["thr_bad"],
      },
    });
  }
  phase = 1;
  fireEvent.click(slot.getByText("Refresh PRs"));
  await waitFor(() => expect(pullRequest).toHaveBeenCalledTimes(6));
  await waitFor(() =>
    expect(
      (latest ?? missingValue("Expected latest")).get(
        (tasks[500] ?? missingValue("Expected tasks[500]")).id,
      ),
    ).toMatchObject({
      pullRequests: {
        availability: "available",
        items: expect.arrayContaining([
          expect.objectContaining({
            state: "merged",
            threadIds: expect.arrayContaining(["thr_a", "thr_b"]),
          }),
          expect.objectContaining({
            state: "merged",
            threadIds: ["thr_bad"],
            url: "https://github.com/koenvg/other/pull/42",
          }),
        ]),
        unavailableThreadIds: [],
      },
    }),
  );
  for (const task of tasks) {
    expect(
      (
        (latest ?? missingValue("Expected latest")).get(task.id) ??
        missingValue("Expected a non-null value")
      ).pullRequests.items,
    ).toHaveLength(2);
  }
  expect(get).toHaveBeenCalledTimes(8);
  expect(store.tasks.listTaskThreads((tasks[0] ?? missingValue("Expected tasks[0]")).id)).toEqual(
    before,
  );
  expect(
    (
      store.tasks.getTask((tasks[0] ?? missingValue("Expected tasks[0]")).id) ??
      missingValue("Expected a non-null value")
    ).status,
  ).toBe("in_review");
  expect(
    harness.inspection.sdk.calls.every((call) =>
      ["threads.get", "plugins.callRpc", "plugins.list"].includes(call.path),
    ),
  ).toBe(true);
  expect(harness.realtimeSignals).toEqual([]);
});

it("keeps work metadata stable after a status edit and refreshes it for a thread event", async () => {
  window.localStorage.clear();
  let threadStatus: "active" | "idle" = "active";
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, status: threadStatus }),
      input,
    ),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Status reload",
    prefix: "SRL",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Status reload",
  });
  store.tasks.upsertTaskThread({
    liveStatus: "completed",
    presetName: "Worker",
    taskId: task.id,
    threadId: "thr_status_reload",
    title: "Worker",
  });
  registerTasksApi(bb, store);
  const workStatusInputs: string[][] = [];
  const listTasksInputs: unknown[] = [];
  const slot = renderSlot(
    { component: List },
    { onRequestSelection: vi.fn(), projectId: project.id },
    {
      rpc: {
        listLabels: (input) => harness.behavior.callRpc("listLabels", input),
        listProjects: (input) => harness.behavior.callRpc("listProjects", input),
        listTaskWorkStatus: (input) => {
          const parsed = rpcInput(input) as { taskIds: string[] };
          workStatusInputs.push(parsed.taskIds);
          return harness.behavior.callRpc("listTaskWorkStatus", input);
        },
        listTasks: (input) => {
          listTasksInputs.push(rpcInput(input));
          return harness.behavior.callRpc("listTasks", input);
        },
        updateTask: (input) => harness.behavior.callRpc("updateTask", input),
      },
    },
  );
  const row = () =>
    slot.container.querySelector<HTMLElement>(`[data-task-key="${task.key}"]`) ??
    missingValue("Expected a non-null value");
  const statusControl = (label: string) =>
    within(row()).getByRole("button", { name: `Change status, currently ${label}` });
  let signalIndex = 0;
  const replaySignals = async () => {
    await waitFor(() => expect(harness.realtimeSignals.length).toBeGreaterThan(signalIndex));
    const signals = harness.realtimeSignals.slice(signalIndex);
    signalIndex = harness.realtimeSignals.length;
    await Array.fromAsync(signals, (signal) =>
      slot.behavior.emitRealtime(signal.channel, signal.payload),
    );
    return signals;
  };

  await slot.findByRole("button", { name: `Open ${task.key}: Status reload` });
  expect(statusControl("Todo")).toBeTruthy();
  await slot.findByRole("button", { name: new RegExp(`Threads for ${task.key}: 1 Running`, "u") });
  await waitFor(() => expect(workStatusInputs).toEqual([[task.id]]));
  const readsAfterInitialLoad = workStatusInputs.length;
  const threadReadsAfterInitialLoad = get.mock.calls.length;
  const listReadsAfterInitialLoad = listTasksInputs.length;

  fireEvent.pointerDown(statusControl("Todo"), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: /Done/u }));
  await waitFor(() => expect(statusControl("Done")).toBeTruthy());
  const statusSignals = await replaySignals();
  expect(statusSignals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        channel: "tasks:changed",
        payload: { changeId: expect.any(String), projectId: project.id, taskId: task.id },
      }),
    ]),
  );
  await waitFor(() => expect(listTasksInputs.length).toBeGreaterThan(listReadsAfterInitialLoad));
  expect(statusControl("Done")).toBeTruthy();
  expect(
    slot.getByRole("button", { name: new RegExp(`Threads for ${task.key}: 1 Running`, "u") }),
  ).toBeTruthy();
  expect(workStatusInputs).toHaveLength(readsAfterInitialLoad);
  expect(workStatusInputs.at(-1)).toEqual([task.id]);
  expect(get).toHaveBeenCalledTimes(threadReadsAfterInitialLoad + 1);

  threadStatus = "idle";
  await slot.behavior.emitRealtime("threads:changed", { taskId: task.id });
  await waitFor(() => expect(workStatusInputs).toHaveLength(readsAfterInitialLoad + 1));
  expect(workStatusInputs.at(-1)).toEqual([task.id]);
  await slot.findByRole("button", { name: new RegExp(`Threads for ${task.key}: 1 Idle`, "u") });
});

it("keeps remaining work metadata without rereads when a status filter removes an edited task", async () => {
  window.localStorage.clear();
  const threadStatus = new Map([
    ["thr_removed", "active" as const],
    ["thr_remaining", "idle" as const],
  ]);
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, status: threadStatus.get(threadId) ?? "idle" }),
      input,
    ),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Status filter",
    prefix: "SFL",
  });
  const removed = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Move out",
  });
  const remaining = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Stay visible",
  });
  for (const [task, threadId] of [
    [removed, "thr_removed"],
    [remaining, "thr_remaining"],
  ] as const) {
    store.tasks.upsertTaskThread({
      liveStatus: "completed",
      presetName: "Worker",
      taskId: task.id,
      threadId,
      title: "Worker",
    });
  }
  registerTasksApi(bb, store);
  const workStatusInputs: string[][] = [];
  const slot = renderSlot(
    { component: List },
    { onRequestSelection: vi.fn(), projectId: project.id },
    {
      rpc: {
        listLabels: (input) => harness.behavior.callRpc("listLabels", input),
        listProjects: (input) => harness.behavior.callRpc("listProjects", input),
        listTaskWorkStatus: (input) => {
          const parsed = rpcInput(input) as { taskIds: string[] };
          workStatusInputs.push(parsed.taskIds);
          return harness.behavior.callRpc("listTaskWorkStatus", input);
        },
        listTasks: (input) => harness.behavior.callRpc("listTasks", input),
        updateTask: (input) => harness.behavior.callRpc("updateTask", input),
      },
    },
  );
  let signalIndex = 0;
  const replaySignals = async () => {
    await waitFor(() => expect(harness.realtimeSignals.length).toBeGreaterThan(signalIndex));
    const signals = harness.realtimeSignals.slice(signalIndex);
    signalIndex = harness.realtimeSignals.length;
    await Array.fromAsync(signals, (signal) =>
      slot.behavior.emitRealtime(signal.channel, signal.payload),
    );
  };

  await slot.findByRole("button", { name: `Open ${removed.key}: Move out` });
  await slot.findByRole("button", {
    name: new RegExp(`Threads for ${remaining.key}: 1 Idle`, "u"),
  });
  fireEvent.pointerDown(slot.getByRole("button", { name: "Status" }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Todo/u }));
  await waitFor(() =>
    expect(workStatusInputs.at(-1)).toEqual([removed.id, remaining.id].toSorted()),
  );

  const metadataReadsBeforeEdit = workStatusInputs.length;
  const threadReadsBeforeEdit = get.mock.calls.length;
  const removedRow = () =>
    slot.container.querySelector<HTMLElement>(`[data-task-key="${removed.key}"]`) ??
    missingValue("Expected a non-null value");
  const removedStatus =
    removedRow().querySelector<HTMLButtonElement>('[aria-label="Change status, currently Todo"]') ??
    missingValue("Expected a non-null value");
  fireEvent.pointerDown(removedStatus, { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: /Done/u }));
  await waitFor(() =>
    expect(slot.queryByRole("button", { name: `Open ${removed.key}: Move out` })).toBeNull(),
  );
  await replaySignals();
  expect(workStatusInputs).toHaveLength(metadataReadsBeforeEdit);
  expect(get).toHaveBeenCalledTimes(threadReadsBeforeEdit + 1);
  expect(slot.queryByText("Threads loading")).toBeNull();
  expect(slot.getByRole("button", { name: `Open ${remaining.key}: Stay visible` })).toBeTruthy();
  expect(
    slot.getByRole("button", { name: new RegExp(`Threads for ${remaining.key}: 1 Idle`, "u") }),
  ).toBeTruthy();
});
