import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "../api";
import type { TaskThreadLiveStatus } from "../db";
import {
  registerLifecycle,
  THREAD_STATUS_IDLE_INTERVAL_MS,
  THREAD_STATUS_RECONCILE_INTERVAL_MS,
} from ".";

interface TrackedThreadFixture {
  bb: ReturnType<typeof createFakePluginHost>["bb"];
  harness: ReturnType<typeof createFakePluginHost>["harness"];
  store: ReturnType<typeof createStore>;
  taskId: string;
  taskThreadId: string;
}

const trackedThreadFixture = function trackedThreadFixture(
  liveStatus: TaskThreadLiveStatus,
  sdkStatus: "idle" | "starting" | "active" | "stopping" | "error",
): TrackedThreadFixture {
  const host = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: () =>
          Promise.try(() =>
            makeThreadResponse({
              id: "thr_worker",
              status: sdkStatus,
              title: "Lifecycle worker",
            }),
          ),
      },
    },
  });
  const store = createStore(host.bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Tasks plugin",
    prefix: "TASK",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Track lifecycle",
  });
  const taskThread = store.tasks.upsertTaskThread({
    liveStatus,
    presetName: "GPT-5.6 · high",
    taskId: task.id,
    threadId: "thr_worker",
    title: "Lifecycle worker",
  });

  return {
    ...host,
    store,
    taskId: task.id,
    taskThreadId: taskThread.id,
  };
};

describe("task thread lifecycle", () => {
  it("reconciles each non-terminal task thread once during startup", async () => {
    const fixture = trackedThreadFixture("working", "active");

    await registerLifecycle(fixture.bb, fixture.store);

    expect(fixture.harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_worker" }]]);

    await fixture.harness.dispose();
  });

  it("moves a working thread to completed, comments, and publishes", async () => {
    const fixture = trackedThreadFixture("working", "active");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({
        deletedAt: Date.now(),
        id: "thr_worker",
        title: "Lifecycle worker",
      }),
    });

    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("completed");
    expect(fixture.store.tasks.getTask(fixture.taskId)?.status).not.toBe("done");
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.dispose();
  });

  it("recovers a failed thread without recording failure as terminal", async () => {
    const fixture = trackedThreadFixture("working", "active");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.failed", {
      error: "provider exited",
      thread: makeThreadResponse({
        id: "thr_worker",
        status: "error",
        title: "Lifecycle worker",
      }),
    });

    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("failed");
    expect(fixture.store.tasks.getTask(fixture.taskId)?.status).not.toBe("done");
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_worker",
        status: "active",
        title: "Lifecycle worker",
      }),
    });
    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("working");

    await fixture.harness.dispose();
  });

  it("reconciles a stale non-terminal row on load", async () => {
    const fixture = trackedThreadFixture("starting", "idle");

    await registerLifecycle(fixture.bb, fixture.store);

    expect(fixture.harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_worker" }]]);
    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("idle");
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.dispose();
  });

  it("registers all lifecycle listeners before startup reconciliation", async () => {
    let handlersAtFirstRead:
      | ReturnType<typeof createFakePluginHost>["harness"]["registrations"]["threadEventHandlers"]
      | undefined;
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.try(() => {
              handlersAtFirstRead = host.harness.registrations.threadEventHandlers;
              return makeThreadResponse({
                id: "thr_fast",
                status: "starting",
              });
            }),
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Fast lifecycle",
      prefix: "FAST",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Catch active",
    });
    const tracked = store.tasks.upsertTaskThread({
      liveStatus: "starting",
      presetName: "Default",
      taskId: task.id,
      threadId: "thr_fast",
      title: "Fast worker",
    });

    await registerLifecycle(host.bb, store);

    expect(handlersAtFirstRead).toMatchObject({
      "experimental_thread.events": 1,
      "interaction.pending": 0,
      "message.cancelled": 0,
      "message.dispatched": 0,
      "message.queued": 0,
      "thread.active": 1,
      "thread.archived": 0,
      "thread.created": 1,
      "thread.deleted": 1,
      "thread.failed": 1,
      "thread.idle": 1,
      "thread.unarchived": 0,
      "turn.failed": 0,
    });
    expect(host.harness.sdk.callsTo("threads.get")).toHaveLength(1);
    expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("starting");

    await host.harness.dispose();
  });

  it("moves a starting thread to working from thread.active without an SDK subscription", async () => {
    const fixture = trackedThreadFixture("starting", "starting");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_worker",
        status: "active",
        title: "Lifecycle worker",
      }),
    });

    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("working");
    expect(fixture.harness.sdk.callsTo("threads.get")).toHaveLength(1);
    expect(fixture.harness.sdk.callsTo("subscribe")).toEqual([]);

    await fixture.harness.dispose();
  });

  it("sweeps active threads every five minutes as a missed-event safety net", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.try(() => {
              reads += 1;
              return makeThreadResponse({
                id: "thr_safety_net",
                status: reads === 1 ? "starting" : "active",
              });
            }),
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Safety net lifecycle",
      prefix: "SAFE",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Recover a missed event",
    });
    const tracked = store.tasks.upsertTaskThread({
      liveStatus: "starting",
      presetName: "Default",
      taskId: task.id,
      threadId: "thr_safety_net",
      title: "Safety net worker",
    });

    try {
      await registerLifecycle(host.bb, store);
      const service = host.harness.runService("thread-status-reconcile");

      await vi.advanceTimersByTimeAsync(THREAD_STATUS_RECONCILE_INTERVAL_MS - 1);
      expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("starting");

      await vi.advanceTimersByTimeAsync(1);
      expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("working");
      expect(host.harness.sdk.callsTo("subscribe")).toEqual([]);
      service.controller.abort();
      await service.done;
    } finally {
      vi.useRealTimers();
      await host.harness.dispose();
    }
  });

  it("backs off reconciliation while no non-terminal task threads exist", async () => {
    vi.useFakeTimers();
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () => Promise.try(() => makeThreadResponse({ id: "thr_later", status: "active" })),
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Idle polling",
      prefix: "IDLE",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach later",
    });

    try {
      await registerLifecycle(host.bb, store);
      const service = host.harness.runService("thread-status-reconcile");
      const tracked = store.tasks.upsertTaskThread({
        liveStatus: "starting",
        presetName: "Default",
        taskId: task.id,
        threadId: "thr_later",
        title: "Later worker",
      });

      await vi.advanceTimersByTimeAsync(THREAD_STATUS_IDLE_INTERVAL_MS);
      expect(host.harness.sdk.callsTo("threads.get")).toEqual([]);

      await vi.advanceTimersByTimeAsync(THREAD_STATUS_RECONCILE_INTERVAL_MS - 1);
      expect(host.harness.sdk.callsTo("threads.get")).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(host.harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_later" }]]);
      expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("working");

      service.controller.abort();
      await service.done;
    } finally {
      vi.useRealTimers();
      await host.harness.dispose();
    }
  });

  it("ignores lifecycle events for non-tracked threads", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    await registerLifecycle(bb, store);

    await harness.emitThreadEvent("thread.failed", {
      error: "not ours",
      thread: makeThreadResponse({ id: "thr_untracked", status: "error" }),
    });

    expect(harness.realtimeSignals).toEqual([]);
    expect(store.tasks.listTasks()).toEqual([]);

    await harness.dispose();
  });

  it("looks up an unrelated lifecycle event without scanning tasks", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Lookup scope",
      prefix: "SCOPE",
    });
    for (let index = 0; index < 3; index += 1) {
      store.tasks.createTask({
        projectId: project.id,
        title: `Unrelated task ${index}`,
      });
    }
    await registerLifecycle(bb, store);
    const listTasks = vi.spyOn(store.tasks, "listTasks");
    const listTaskThreads = vi.spyOn(store.tasks, "listTaskThreads");

    await harness.emitThreadEvent("thread.idle", {
      lastAssistantText: null,
      thread: makeThreadResponse({ id: "thr_untracked", status: "idle" }),
    });

    expect({
      listTaskThreads: listTaskThreads.mock.calls.length,
      listTasks: listTasks.mock.calls.length,
    }).toEqual({ listTaskThreads: 0, listTasks: 0 });

    await harness.dispose();
  });
});
