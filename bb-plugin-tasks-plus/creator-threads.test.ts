import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "./api";
import plugin from "./server";
import { tasksRpcContract } from "./shared/contract";
import type { Task } from "./shared/contract";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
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

const fixture = async function fixture() {
  const get = vi.fn(() =>
    Promise.try(() => makeThreadResponse({ id: "thr_creator", status: "idle" })),
  );
  const host = createFakePluginHost({ pluginId: "tasks", sdk: { threads: { get } } });
  disposers.push(() => host.harness.dispose());
  await plugin(host.bb);
  const store = createStore(host.bb);
  const project = store.tasks.createProject({ color: "blue", name: "Creator", prefix: "CRT" });
  const cli = (args: string[], inside = false) =>
    host.harness.runCli(args, inside ? { threadId: "thr_creator" } : {});
  const create = async (inside: boolean) => {
    const result = await cli(
      ["create", "--project", "CRT", "--title", "Follow-up", "--json"],
      inside,
    );
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    return (
      tasksRpcContract.getTask.output.parse({
        task: JSON.parse(result.stdout ?? missingValue("Expected result.stdout")).task,
      }).task ?? missingValue("Expected a non-null value")
    );
  };
  const list = async (filter: "--blocked" | "--ready") => {
    const result = await cli(["list", "--project", "CRT", filter, "--json"]);
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    return (
      JSON.parse(result.stdout ?? missingValue("Expected result.stdout")) as { tasks: Task[] }
    ).tasks;
  };
  return { ...host, cli, create, get, list, project, store };
};

describe("creator attribution without dependency policy", () => {
  it("captures open CLI context, retains full attribution and allows todo", async () => {
    const f = await fixture();
    const agent = await f.create(true);
    const human = await f.create(false);
    expect(agent).toMatchObject({
      blocked: false,
      createdByThreadId: "thr_creator",
      openBlockerCount: 0,
    });
    expect(agent).not.toHaveProperty("creatorThreadBlocked");
    expect(human.createdByThreadId).toBeNull();
    const update = await f.cli(["update", agent.key, "--status", "todo", "--json"], true);
    expect(update, update.stderr).toMatchObject({ exitCode: 0 });
    const show = await f.cli(["show", agent.key]);
    expect(show.stdout).toContain("thr_creator");
    expect(await f.list("--blocked")).toEqual([]);
    const result = await f.list("--ready");
    expect(result.map((task) => task.id).toSorted()).toEqual([agent.id, human.id].toSorted());
    expect(f.get).not.toHaveBeenCalled();
  });

  it("accepts registered RPC attribution and todo create, update, move and reorder without lookup", async () => {
    const f = await fixture();
    f.get.mockRejectedValue(new Error("Creator unavailable"));
    await Array.fromAsync([undefined, "thr_creator"], async (createdByThreadId) => {
      const result = tasksRpcContract.createTask.output.parse(
        await f.harness.callRpc("createTask", {
          createdByThreadId,
          projectId: f.project.id,
          status: "todo",
          title: "Ready",
        }),
      );
      expect(result).toMatchObject({
        ok: true,
        task: { blocked: false, createdByThreadId: createdByThreadId ?? null, status: "todo" },
      });
      if (!result.ok) {
        throw new Error("Creation failed");
      }
      expect(result.task).not.toHaveProperty("creatorThreadBlocked");
      const neighbor = f.store.tasks.createTask({
        projectId: f.project.id,
        status: "todo",
        title: "Neighbor",
      });
      await Array.fromAsync(["updateTask", "boardMove", "boardMove"] as const, async (method) => {
        const response = await f.harness.callRpc(method, {
          status: "todo",
          taskId: result.task.id,
          ...(method === "updateTask" ? { title: "Edited" } : { beforeTaskId: neighbor.id }),
        });
        expect(response).toMatchObject({
          ok: true,
          task: { createdByThreadId: createdByThreadId ?? null, status: "todo" },
        });
      });
    });
    expect(f.get).not.toHaveBeenCalled();
  });

  it("uses task edges alone for SQL filters and counts, including legacy blocked cache rows", async () => {
    const f = await fixture();
    const dependent = await f.create(true);
    const ready = await f.create(true);
    f.bb.storage
      .database()
      .prepare("INSERT OR REPLACE INTO task_creator_threads(thread_id, blocked) VALUES (?, ?)")
      .run("thr_creator", 1);
    const blocker = f.store.tasks.createTask({ projectId: f.project.id, title: "Actual blocker" });
    f.store.tasks.addTaskDependency(blocker.id, dependent.id);
    const blocked = await f.list("--blocked");
    expect(blocked).toMatchObject([
      { blocked: true, blockedBy: [{ id: blocker.id }], id: dependent.id, openBlockerCount: 1 },
    ]);
    const result = await f.list("--ready");
    expect(result.map((task) => task.id).toSorted()).toEqual([ready.id, blocker.id].toSorted());
    const source =
      tasksRpcContract.getTask.output.parse(
        await f.harness.callRpc("getTask", { taskId: blocker.id }),
      ).task ?? missingValue("Expected blocker task");
    expect(source).toMatchObject({
      blockedBy: [],
      blocks: [{ id: dependent.id }],
      openBlockedCount: 1,
    });
    await Array.fromAsync(["done", "canceled"] as const, async (status) => {
      f.store.tasks.updateTask(blocker.id, { status });
      expect(await f.list("--blocked")).toEqual([]);
      const result2 = await f.list("--ready");
      expect(result2.find((task) => task.id === dependent.id)).toMatchObject({
        blocked: false,
        blockedBy: [{ id: blocker.id, status }],
        openBlockerCount: 0,
      });
    });
    f.store.tasks.updateTask(ready.id, { status: "todo" });
    f.store.tasks.updatePosition(ready.id, { status: "todo" });
    expect(f.store.tasks.getTask(ready.id)).toMatchObject({
      createdByThreadId: "thr_creator",
      status: "todo",
    });
    expect(f.get).not.toHaveBeenCalled();
  });

  it("paginates blocked and ready tasks independently of blocked, clear and missing legacy cache rows", async () => {
    const f = await fixture();
    const create = (title: string, createdByThreadId: string) =>
      f.store.tasks.createTask({
        createdByThreadId,
        projectId: f.project.id,
        status: "todo",
        title,
      });
    const blockedCache = create("Blocked cache only", "thr_creator");
    const clearCache = create("Clear cache only", "thr_clear");
    const blocker = create("Actual prerequisite", "thr_uncached");
    const dependents = [
      create("Dependent one", "thr_creator"),
      create("Dependent two", "thr_clear"),
    ];
    const cache = f.bb.storage
      .database()
      .prepare("INSERT INTO task_creator_threads(thread_id, blocked) VALUES (?, ?)");
    cache.run("thr_creator", 1);
    cache.run("thr_clear", 0);
    for (const dependent of dependents) {
      f.store.tasks.addTaskDependency(blocker.id, dependent.id);
    }
    await Array.fromAsync(["ready", "blocked"] as const, async (dependency) => {
      const tasks: Task[] = [];
      let cursor: string | null = null;
      {
        const runStep = async () => {
          const page = tasksRpcContract.listTasks.output.parse(
            await f.harness.callRpc("listTasks", {
              dependency,
              limit: 1,
              projectId: f.project.id,
              ...(cursor ? { cursor } : {}),
            }),
          );
          tasks.push(...page.tasks);
          cursor = page.nextCursor;
        };
        for await (const _ of (async function* paginateTasks() {
          for (;;) {
            yield runStep();
            if (!cursor) {
              return;
            }
          }
        })()) {
          continue;
        }
      }
      expect(tasks.map((task) => task.id).toSorted()).toEqual(
        (dependency === "ready" ? [blockedCache, clearCache, blocker] : dependents)
          .map((task) => task.id)
          .toSorted(),
      );
      expect(tasks.map((task) => task.openBlockerCount)).toEqual(
        dependency === "ready" ? [0, 0, 0] : [1, 1],
      );
      expect(tasks.every((task) => task.blocked === (dependency === "blocked"))).toBe(true);
    });
    expect(f.get).not.toHaveBeenCalled();
  });

  it("does not change attribution or readiness on creator lifecycle events", async () => {
    const f = await fixture();
    const task = await f.create(true);
    const before = await f.harness.callRpc("getTask", { taskId: task.id });
    const signals = f.harness.realtimeSignals.length;
    await Array.fromAsync(
      ["thread.archived", "thread.unarchived", "thread.deleted"] as const,
      async (event) => {
        await f.harness.behavior.emitThreadEvent(event, {
          thread: makeThreadResponse({ id: "thr_creator" }),
        });
        expect(await f.harness.callRpc("getTask", { taskId: task.id })).toEqual(before);
      },
    );
    expect(f.harness.realtimeSignals).toHaveLength(signals);
    expect(f.get).not.toHaveBeenCalled();
  });

  it("keeps creator ID validation and rejects removed strict contract fields and errors", async () => {
    const f = await fixture();
    expect(() =>
      f.store.tasks.createTask({
        createdByThreadId: "bad id",
        projectId: f.project.id,
        title: "Invalid",
      }),
    ).toThrow();
    const task = await f.create(true);
    expect(
      tasksRpcContract.getTask.output.safeParse({ task: { ...task, creatorThreadBlocked: false } })
        .success,
    ).toBe(false);
    expect(
      tasksRpcContract.updateTask.output.safeParse({
        error: { code: "creator_thread_open", message: "Legacy" },
        ok: false,
      }).success,
    ).toBe(false);
  });
});
