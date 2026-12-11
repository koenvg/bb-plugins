import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../api";
import { registerLifecycle } from ".";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Array.fromAsync(disposers.splice(0).toReversed(), (dispose) => dispose());
});

const setup = async function setup(
  options: {
    eventsByThread?: Record<string, unknown[]>;
    metadataByThread?: Record<string, Record<string, unknown>>;
  } = {},
) {
  const host = createFakePluginHost({
    pluginId: "tasks-plus",
    sdk: {
      threads: {
        events: {
          list: ({ threadId }: { threadId: string }) =>
            Promise.resolve((options.eventsByThread?.[threadId] ?? []) as never),
        },
        get: ({ threadId }: { threadId: string }) =>
          Promise.resolve(makeThreadResponse({ id: threadId, status: "idle" })),
        getPluginMetadata: ({ threadId }: { threadId: string }) =>
          Promise.resolve(options.metadataByThread?.[threadId] ?? {}),
      },
    },
  });
  disposers.push(() => host.harness.dispose());
  const store = createStore(host.bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Handoff",
    prefix: "HND",
  });
  const taskOne = store.tasks.createTask({
    projectId: project.id,
    title: "First task",
  });
  const taskTwo = store.tasks.createTask({
    projectId: project.id,
    title: "Second task",
  });
  store.tasks.upsertTaskThread({
    liveStatus: "idle",
    presetName: "Default",
    taskId: taskOne.id,
    threadId: "thr_source",
    title: "Original work",
  });
  store.tasks.upsertTaskThread({
    liveStatus: "idle",
    presetName: "Default",
    taskId: taskTwo.id,
    threadId: "thr_source",
    title: "Original work",
  });
  await registerLifecycle(host.bb, store);
  host.harness.realtimeSignals.length = 0;
  return { ...host, project, store, taskOne, taskTwo };
};

const makeUserTurnEvent = function makeUserTurnEvent(
  threadId: string,
  text: string,
  mentions: {
    end: number;
    resource: { kind: "thread"; label: string; threadId: string };
    start: number;
  }[] = [],
) {
  return {
    createdAt: Date.now(),
    data: {
      initiator: "user",
      input: [{ mentions, text, type: "text" }],
      request: { method: "thread/start", params: {} },
      requestId: "req_1",
      senderThreadId: null,
      source: "spawn",
      target: { kind: "thread-start" },
    },
    id: "evt_1",
    scope: "root",
    seq: 1,
    threadId,
    type: "client/turn/requested",
  };
};

describe("continuation and handoff task inheritance", () => {
  it("inherits all tasks from sourceThreadId on thread.created and keeps source links intact", async () => {
    const f = await setup();

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_fork",
        originKind: "fork",
        sourceThreadId: "thr_source",
        status: "active",
        title: "Follow-up fork",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_fork").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
    expect(f.store.tasks.listTasksForThread("thr_source").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
    expect(f.store.tasks.getTaskThreadByThreadId(f.taskOne.id, "thr_fork")).toMatchObject({
      liveStatus: "working",
      presetName: "Inherited",
      title: "Follow-up fork",
    });
    expect(f.harness.realtimeSignals).toContainEqual({
      channel: "threads:changed",
      payload: { taskId: f.taskOne.id },
    });
    expect(f.harness.realtimeSignals).toContainEqual({
      channel: "tasks:changed",
      payload: { projectId: f.project.id, taskId: f.taskTwo.id },
    });
  });

  it("inherits tasks when titleFallback has Continue from @thread:<id>", async () => {
    const f = await setup();

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_continue",
        sourceThreadId: null,
        status: "pending",
        title: null,
        titleFallback: "Continue from @thread:thr_source",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_continue").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
    expect(f.store.tasks.listTasksForThread("thr_source").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
  });

  it("inherits tasks from structured thread mentions in the first user turn on thread.active", async () => {
    const f = await setup({
      eventsByThread: {
        thr_handoff: [
          makeUserTurnEvent("thr_handoff", "Continue from Original work", [
            {
              end: 27,
              resource: { kind: "thread", label: "Original work", threadId: "thr_source" },
              start: 14,
            },
          ]),
        ],
      },
    });

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_handoff",
        sourceThreadId: null,
        status: "pending",
        title: null,
        titleFallback: "Continue from Original work",
      }),
    });
    expect(f.store.tasks.listTasksForThread("thr_handoff")).toEqual([]);

    await f.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_handoff",
        sourceThreadId: null,
        status: "active",
        title: "Continued work",
        titleFallback: "Continue from Original work",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_handoff").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
  });

  it("ignores non-continuation thread mentions and hidden worker threads", async () => {
    const f = await setup({
      eventsByThread: {
        thr_casual: [
          makeUserTurnEvent(
            "thr_casual",
            "Look at how @thread:thr_source handled caching, then design a new feature.",
          ),
        ],
      },
    });

    await f.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_casual",
        sourceThreadId: null,
        status: "active",
        title: "Unrelated thread",
      }),
    });
    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_hidden",
        originKind: "fork",
        sourceThreadId: "thr_source",
        status: "active",
        visibility: "hidden",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_casual")).toEqual([]);
    expect(f.store.tasks.listTasksForThread("thr_hidden")).toEqual([]);
  });

  it("honors explicit metadata opt-out and does not attach tasks", async () => {
    const f = await setup({
      metadataByThread: {
        thr_optout: { inheritTaskLinks: false },
      },
    });

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_optout",
        originKind: "fork",
        sourceThreadId: "thr_source",
        status: "active",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_optout")).toEqual([]);
    expect(f.store.tasks.getThreadInheritance("thr_optout")).toMatchObject({
      outcome: "opted_out",
      sourceThreadId: "thr_source",
    });
  });

  it("never re-attaches a manually detached task on subsequent events or restart", async () => {
    const f = await setup();

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_cont",
        originKind: "fork",
        sourceThreadId: "thr_source",
        status: "active",
      }),
    });
    const link = f.store.tasks.getTaskThreadByThreadId(f.taskOne.id, "thr_cont");
    expect(link).toBeDefined();
    if (!link) {
      throw new Error("Expected inherited link");
    }
    f.store.tasks.deleteTaskThread(link.id);

    await f.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_cont",
        originKind: "fork",
        sourceThreadId: "thr_source",
        status: "active",
      }),
    });

    expect(f.store.tasks.getTaskThreadByThreadId(f.taskOne.id, "thr_cont")).toBeUndefined();
    expect(f.store.tasks.getTaskThreadByThreadId(f.taskTwo.id, "thr_cont")).toBeDefined();
  });

  it("supports transitive handoff chains without altering earlier thread links", async () => {
    const f = await setup();

    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_hop1",
        sourceThreadId: null,
        titleFallback: "Continue from @thread:thr_source",
      }),
    });
    await f.harness.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({
        id: "thr_hop2",
        sourceThreadId: null,
        titleFallback: "Handoff from bbthread://thr_hop1",
      }),
    });

    expect(f.store.tasks.listTasksForThread("thr_hop2").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
    expect(f.store.tasks.listTasksForThread("thr_hop1").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
    expect(f.store.tasks.listTasksForThread("thr_source").map((task) => task.id)).toEqual([
      f.taskOne.id,
      f.taskTwo.id,
    ]);
  });

  it("preserves idle status when thread.idle arrives while inheritance is still in flight", async () => {
    const deferredEvents = Promise.withResolvers<unknown[]>();
    const host = createFakePluginHost({
      pluginId: "tasks-plus",
      sdk: {
        threads: {
          events: {
            list: () => deferredEvents.promise as never,
          },
          get: ({ threadId }: { threadId: string }) =>
            Promise.resolve(makeThreadResponse({ id: threadId, status: "idle" })),
          getPluginMetadata: () => Promise.resolve({}),
        },
      },
    });
    disposers.push(() => host.harness.dispose());
    const store = createStore(host.bb);
    const project = store.tasks.createProject({ color: "blue", name: "Race", prefix: "RAC" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Race test" });
    store.tasks.upsertTaskThread({
      liveStatus: "idle",
      presetName: "Default",
      taskId: task.id,
      threadId: "thr_source",
      title: "Original",
    });
    await registerLifecycle(host.bb, store);

    const activePromise = host.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_fast",
        sourceThreadId: null,
        status: "active",
        title: "Fast continuation",
        titleFallback: "Continue from Original",
      }),
    });

    await host.harness.emitThreadEvent("thread.idle", {
      lastAssistantText: "done",
      thread: makeThreadResponse({
        id: "thr_fast",
        sourceThreadId: null,
        status: "idle",
        title: "Fast continuation",
        titleFallback: "Continue from Original",
      }),
    });

    deferredEvents.resolve([
      makeUserTurnEvent("thr_fast", "Continue from Original", [
        {
          end: 22,
          resource: { kind: "thread", label: "Original", threadId: "thr_source" },
          start: 14,
        },
      ]),
    ]);
    await activePromise;

    expect(store.tasks.getTaskThreadByThreadId(task.id, "thr_fast")).toMatchObject({
      liveStatus: "idle",
      presetName: "Inherited",
    });
  });

  it("does not bypass opt-out when getPluginMetadata fails transiently", async () => {
    let failRead = true;
    const host = createFakePluginHost({
      pluginId: "tasks-plus",
      sdk: {
        threads: {
          get: ({ threadId }: { threadId: string }) =>
            Promise.resolve(makeThreadResponse({ id: threadId, status: "idle" })),
          getPluginMetadata: () =>
            failRead
              ? Promise.reject(new Error("temporary read error"))
              : Promise.resolve({ inheritTaskLinks: false }),
        },
      },
    });
    disposers.push(() => host.harness.dispose());
    const store = createStore(host.bb);
    const project = store.tasks.createProject({ color: "blue", name: "OptOut", prefix: "OPT" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Opt out guard" });
    store.tasks.upsertTaskThread({
      liveStatus: "idle",
      presetName: "Default",
      taskId: task.id,
      threadId: "thr_source",
      title: "Original",
    });
    await registerLifecycle(host.bb, store);

    const thread = makeThreadResponse({
      id: "thr_guarded",
      originKind: "fork",
      sourceThreadId: "thr_source",
      status: "active",
    });
    await host.harness.emitThreadEvent("thread.created", { thread });
    expect(store.tasks.listTasksForThread("thr_guarded")).toEqual([]);
    expect(store.tasks.getThreadInheritance("thr_guarded")).toBeUndefined();

    failRead = false;
    await host.harness.emitThreadEvent("thread.active", { thread });
    expect(store.tasks.listTasksForThread("thr_guarded")).toEqual([]);
    expect(store.tasks.getThreadInheritance("thr_guarded")).toMatchObject({
      outcome: "opted_out",
    });
  });
});
