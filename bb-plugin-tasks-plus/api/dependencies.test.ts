import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { TaskStatus } from "../db";
import type { TasksRpcContract } from "../shared/contract";
import { createStore, registerTasksApi } from ".";

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  {
    const runStep = async () => {
      await disposers.pop()?.();
    };
    for await (const _ of (async function* disposeSteps() {
      while (disposers.length > 0) {
        yield runStep();
      }
    })()) {
      continue;
    }
  }
});

const setup = function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: (input) =>
          Promise.try(
            ({ threadId }) => makeThreadResponse({ id: threadId, status: "active" }),
            input,
          ),
      },
    },
  });
  disposers.push(() => harness.dispose());
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({
    color: "blue",
    name: "ABC project",
    prefix: "ABC",
  });
  const task = (title: string, status: TaskStatus = "todo") =>
    store.tasks.createTask({ projectId: project.id, status, title });
  const rpc = <K extends keyof TasksRpcContract>(
    name: K,
    input: z.input<TasksRpcContract[K]["input"]>,
  ) => harness.callRpc(name, input) as Promise<z.output<TasksRpcContract[K]["output"]>>;
  return { harness, project, rpc, store, task };
};

describe("task dependency API", () => {
  it("returns blocker and blocked fields on getTask", async () => {
    const { rpc, task } = setup();
    const [abc1, abc2] = [task("Blocker"), task("Blocked")];
    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    const blocked = await rpc("getTask", { taskId: abc2.id });
    const blocker = await rpc("getTask", { taskId: abc1.id });

    expect(blocked.task).toMatchObject({
      blocked: true,
      blockedBy: [{ id: abc1.id, key: "ABC-1", status: "todo", title: "Blocker" }],
      blocks: [],
      openBlockedCount: 0,
      openBlockerCount: 1,
    });
    expect(blocker.task).toMatchObject({
      blocked: false,
      blockedBy: [],
      blocks: [{ id: abc2.id, key: "ABC-2" }],
      openBlockedCount: 1,
      openBlockerCount: 0,
    });
  });

  it("returns empty dependency fields for a task with no links", async () => {
    const { rpc, task } = setup();
    const only = task("Only");

    const result = await rpc("getTask", { taskId: only.id });

    expect(result.task).toMatchObject({
      blocked: false,
      blockedBy: [],
      blocks: [],
      openBlockedCount: 0,
      openBlockerCount: 0,
    });
  });

  it("filters listTasks by ready and blocked", async () => {
    const { rpc, project, task } = setup();
    const [abc1, abc2] = [task("Blocker"), task("Blocked")];
    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    const blocked = await rpc("listTasks", {
      dependency: "blocked",
      projectId: project.id,
    });
    const ready = await rpc("listTasks", {
      dependency: "ready",
      projectId: project.id,
    });

    expect(blocked.tasks.map((t) => t.key)).toEqual(["ABC-2"]);
    expect(blocked.tasks[0]?.blocked).toBe(true);
    expect(ready.tasks.map((t) => t.key)).toEqual(["ABC-1"]);
  });

  it("returns a cycle error and saves nothing", async () => {
    const { rpc, store, task } = setup();
    const [abc1, abc2] = [task("One"), task("Two")];
    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    const result = await rpc("addTaskDependency", {
      blockedTaskId: abc1.id,
      blockerTaskId: abc2.id,
    });

    expect(result).toMatchObject({
      error: { code: "dependency_cycle" },
      ok: false,
    });
    expect(result.ok ? "" : result.error.message).toContain("ABC-1 blocks ABC-2 blocks ABC-1");
    expect(store.tasks.listBlockers(abc1.id)).toEqual([]);
  });

  it("returns a self-link error", async () => {
    const { rpc, task } = setup();
    const only = task("Only");

    const result = await rpc("addTaskDependency", {
      blockedTaskId: only.id,
      blockerTaskId: only.id,
    });

    expect(result).toMatchObject({
      error: { code: "dependency_self" },
      ok: false,
    });
  });

  it("publishes tasks:changed for both tasks on add and remove", async () => {
    const { harness, rpc, project, task } = setup();
    const [abc1, abc2] = [task("Blocker"), task("Blocked")];

    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });
    const removed = await rpc("removeTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    expect(removed).toEqual({ removed: true });
    const changed = harness.realtimeSignals
      .filter((signal) => signal.channel === "tasks:changed")
      .map((signal) => signal.payload);
    const both = [
      { projectId: project.id, taskId: abc1.id },
      { projectId: project.id, taskId: abc2.id },
    ];
    expect(changed).toEqual([...both, ...both]);
  });

  it("warns when a blocked task moves to in_progress", async () => {
    const { rpc, task } = setup();
    const [abc1, abc2] = [task("Blocker"), task("Blocked")];
    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    const result = await rpc("updateTask", {
      status: "in_progress",
      taskId: abc2.id,
    });

    expect(result).toMatchObject({
      ok: true,
      task: { status: "in_progress" },
      warnings: ["ABC-2 is blocked by ABC-1 (todo)"],
    });
  });

  it("does not warn when a ready task moves to in_progress", async () => {
    const { rpc, task } = setup();
    const [abc1, abc2] = [task("Blocker", "done"), task("Blocked")];
    await rpc("addTaskDependency", {
      blockedTaskId: abc2.id,
      blockerTaskId: abc1.id,
    });

    const result = await rpc("updateTask", {
      status: "in_progress",
      taskId: abc2.id,
    });

    expect(result).not.toHaveProperty("warnings");
  });
});
