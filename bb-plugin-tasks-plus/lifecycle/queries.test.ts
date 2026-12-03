import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createStore } from "../api";
import { registerLifecycle } from ".";

interface ExecutedStatement {
  sql: string;
}

const recordStatements = function recordStatements(
  db: Database.Database,
  executed: ExecutedStatement[],
): void {
  const prepare = db.prepare.bind(db);
  Object.defineProperty(db, "prepare", {
    configurable: true,
    value(source: string): Database.Statement {
      const statement = prepare(source);
      const sql = source.replaceAll(/\s+/gu, " ").trim();
      const all = statement.all.bind(statement);
      const get = statement.get.bind(statement);
      const run = statement.run.bind(statement);
      statement.all = (...params: unknown[]) => {
        executed.push({ sql });
        return all(...params);
      };
      statement.get = (...params: unknown[]) => {
        executed.push({ sql });
        return get(...params);
      };
      statement.run = (...params: unknown[]) => {
        executed.push({ sql });
        return run(...params);
      };
      return statement;
    },
    writable: true,
  });
};

const fixture = function fixture(taskCount: number, mappingCount: number) {
  const queries: ExecutedStatement[] = [];
  const host = createFakePluginHost({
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
  const { bb } = host;
  const db = bb.storage.database();
  db.pragma("synchronous = OFF");
  recordStatements(db, queries);
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Query counts",
    prefix: "QUERY",
  });
  const tasks = Array.from({ length: taskCount }, (_, index) =>
    store.tasks.createTask({ projectId: project.id, title: `Task ${index}` }),
  );
  const mappings = tasks.slice(0, mappingCount).map((task, index) =>
    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Default",
      taskId: task.id,
      threadId: `thr_worker_${index}`,
      title: `Worker ${index}`,
    }),
  );
  return {
    ...host,
    bb,
    db,
    async dispose() {
      await host.harness.dispose();
    },
    mappings,
    queries,
    store,
    tasks,
  };
};

const emitAllEvents = async function emitAllEvents(
  f: ReturnType<typeof fixture>,
  threadId: string,
) {
  const thread = makeThreadResponse({ id: threadId, status: "active" });
  await f.harness.emitThreadEvent("thread.created", { thread });
  await f.harness.emitThreadEvent("thread.active", { thread });
  await f.harness.emitThreadEvent("thread.idle", {
    lastAssistantText: null,
    thread,
  });
  await f.harness.emitThreadEvent("thread.failed", { error: "failed", thread });
  await f.harness.emitThreadEvent("thread.deleted", { thread });
  await f.harness.emitThreadEvent("experimental_thread.events", {
    sequence: 1,
    thread: makeThreadResponse({ activeBackgroundAgentCount: 1, id: threadId, status: "idle" }),
  });
};

describe("lifecycle SQL scope", () => {
  it.each([
    [0, 0],
    [1, 0],
    [1, 1],
    [200, 0],
    [200, 200],
    [501, 501],
  ])(
    "runs zero SQL lookups per unrelated event with %i tasks and %i mappings",
    async (tasks, mappings) => {
      const f = fixture(tasks, mappings);
      try {
        await registerLifecycle(f.bb, f.store);
        f.queries.length = 0;
        const readsBefore = f.harness.sdk.callsTo("threads.get").length;
        await emitAllEvents(f, "thr_unrelated");
        console.log(
          JSON.stringify({
            events: 6,
            mappings,
            sql: [...new Set(f.queries.map((q) => q.sql))],
            statements: f.queries.length,
            tasks,
          }),
        );
        expect(f.harness.realtimeSignals).toEqual([]);
        expect(f.queries).toHaveLength(0);
        expect(f.harness.sdk.callsTo("threads.get")).toHaveLength(readsBefore);
      } finally {
        await f.dispose();
      }
    },
  );

  it.each([1, 3, 200])(
    "preserves %i matching rows through recovery, comments, idempotence and completion",
    async (count) => {
      const f = fixture(count + 1, count + 1);
      try {
        for (const task of f.tasks.slice(0, count)) {
          f.store.tasks.upsertTaskThread({
            liveStatus: "working",
            presetName: "Default",
            taskId: task.id,
            threadId: "thr_shared",
            title: "Shared",
          });
        }
        await registerLifecycle(f.bb, f.store);
        const transition = async (
          status: "active" | "idle" | "error" | "deleted" | number,
          expected: string,
          statementsPerMapping: number,
        ) => {
          f.queries.length = 0;
          const signalsBefore = f.harness.realtimeSignals.length;
          const thread = makeThreadResponse({
            activeBackgroundAgentCount: typeof status === "number" ? status : 0,
            id: "thr_shared",
            status: typeof status === "number" || status === "deleted" ? "idle" : status,
          });
          if (typeof status === "number") {
            await f.harness.emitThreadEvent("experimental_thread.events", { sequence: 1, thread });
          } else if (status === "active") {
            await f.harness.emitThreadEvent("thread.active", { thread });
          } else if (status === "idle") {
            await f.harness.emitThreadEvent("thread.idle", {
              lastAssistantText: null,
              thread,
            });
          } else if (status === "error") {
            await f.harness.emitThreadEvent("thread.failed", {
              error: "failed",
              thread,
            });
          } else {
            await f.harness.emitThreadEvent("thread.deleted", { thread });
          }
          console.log(
            JSON.stringify({
              expected,
              statements: f.queries.length,
              statementsPerMapping,
              status,
            }),
          );
          expect(f.queries).toHaveLength(
            statementsPerMapping === 0 ? 0 : 1 + count * statementsPerMapping,
          );
          expect(f.harness.realtimeSignals.length - signalsBefore).toBe(
            statementsPerMapping === 0 ? 0 : count,
          );
          if (statementsPerMapping > 0) {
            expect(f.harness.realtimeSignals.slice(signalsBefore)).toEqual(
              expect.arrayContaining(
                f.tasks
                  .slice(0, count)
                  .flatMap((task) => [
                    { channel: "threads:changed", payload: { taskId: task.id } },
                  ]),
              ),
            );
          }
          for (const task of f.tasks.slice(0, count)) {
            expect(f.store.tasks.getTaskThreadByThreadId(task.id, "thr_shared")?.liveStatus).toBe(
              expected,
            );
            expect(
              (f.store.tasks.getTask(task.id) ?? missingValue("Expected a non-null value")).status,
            ).toBe("backlog");
          }
          expect(
            f.store.tasks.getTaskThread(
              (f.mappings[count] ?? missingValue("Expected f.mappings[count]")).id,
            )?.liveStatus,
          ).toBe("working");
        };
        await transition("active", "working", 0);
        await transition("idle", "idle", 3);
        await transition("error", "failed", 3);
        await transition("error", "failed", 0);
        await transition("active", "working", 3);
        await transition(0, "idle", 3);
        await transition(1, "working", 3);
        await transition(2, "working", 0);
        await transition(1, "working", 0);
        await transition(0, "idle", 3);
        await transition("deleted", "completed", 3);
        await transition("active", "completed", 0);
        await transition("deleted", "completed", 0);
      } finally {
        await f.dispose();
      }
    },
  );

  it.each([
    ["pending", null, "starting", 4],
    ["starting", null, "starting", 4],
    ["active", null, "working", 0],
    ["stopping", null, "working", 0],
    ["idle", null, "idle", 4],
    ["error", null, "failed", 4],
    ["idle", 1, "completed", 4],
    ["error", 1, "failed", 4],
  ] as const)(
    "maps created %s / deletedAt %s to %s",
    async (status, deletedAt, expected, statements) => {
      const f = fixture(1, 1);
      try {
        await registerLifecycle(f.bb, f.store);
        f.queries.length = 0;
        await f.harness.emitThreadEvent("thread.created", {
          thread: makeThreadResponse({ deletedAt, id: "thr_worker_0", status }),
        });
        expect(f.queries).toHaveLength(statements);
        expect(
          f.store.tasks.getTaskThread((f.mappings[0] ?? missingValue("Expected f.mappings[0]")).id)
            ?.liveStatus,
        ).toBe(expected);
      } finally {
        await f.dispose();
      }
    },
  );

  it("tracks workers across task status changes without changing task status", async () => {
    const f = fixture(1, 1);
    try {
      await registerLifecycle(f.bb, f.store);
      await Array.fromAsync(
        ["todo", "in_progress", "in_review", "done", "canceled"] as const,
        async (status) => {
          f.store.tasks.updateTask((f.tasks[0] ?? missingValue("Expected f.tasks[0]")).id, {
            status,
          });
          f.queries.length = 0;
          await f.harness.emitThreadEvent("thread.idle", {
            lastAssistantText: null,
            thread: makeThreadResponse({ id: "thr_worker_0", status: "idle" }),
          });
          expect(f.queries).toHaveLength(status === "todo" ? 4 : 0);
          expect(
            f.store.tasks.getTaskThread(
              (f.mappings[0] ?? missingValue("Expected f.mappings[0]")).id,
            )?.liveStatus,
          ).toBe("idle");
          expect(
            f.store.tasks.getTask((f.tasks[0] ?? missingValue("Expected f.tasks[0]")).id)?.status,
          ).toBe(status);
        },
      );
    } finally {
      await f.dispose();
    }
  });

  it("uses the existing non-unique thread index and cascades deleted task mappings", async () => {
    const f = fixture(3, 3);
    try {
      expect(f.db.pragma("foreign_keys", { simple: true })).toBe(1);
      const plan = f.db
        .prepare<[], { detail: string }>(
          "EXPLAIN QUERY PLAN SELECT * FROM task_threads WHERE thread_id = 'thr_worker_0' ORDER BY task_id, id",
        )
        .all();
      console.log(
        JSON.stringify({
          indexes: f.db.pragma("index_list(task_threads)"),
          plan,
        }),
      );
      expect(
        plan.some((row) =>
          row.detail.includes("USING INDEX idx_task_threads_thread (thread_id=?)"),
        ),
      ).toBe(true);
      f.store.tasks.deleteTask((f.tasks[0] ?? missingValue("Expected f.tasks[0]")).id);
      expect(
        f.store.tasks.getTaskThread((f.mappings[0] ?? missingValue("Expected f.mappings[0]")).id),
      ).toBeUndefined();
      await registerLifecycle(f.bb, f.store);
      f.queries.length = 0;
      await emitAllEvents(f, "thr_worker_0");
      expect(f.queries).toHaveLength(0);
      expect(f.harness.realtimeSignals).toEqual([]);
    } finally {
      await f.dispose();
    }
  });

  it("refreshes the tracked-thread index across post-startup attaches, detaches, and rolled-back writes", async () => {
    const f = fixture(2, 0);
    try {
      await registerLifecycle(f.bb, f.store);
      const task = f.tasks[0] ?? missingValue("Expected f.tasks[0]");
      f.queries.length = 0;
      await f.harness.emitThreadEvent("experimental_thread.events", {
        sequence: 1,
        thread: makeThreadResponse({
          activeBackgroundAgentCount: 1,
          id: "thr_dynamic",
          status: "idle",
        }),
      });
      expect(f.queries).toHaveLength(0);

      const attached = f.store.tasks.upsertTaskThread({
        liveStatus: "idle",
        presetName: "Default",
        taskId: task.id,
        threadId: "thr_dynamic",
        title: "Dynamic",
      });
      f.queries.length = 0;
      await f.harness.emitThreadEvent("experimental_thread.events", {
        sequence: 2,
        thread: makeThreadResponse({
          activeBackgroundAgentCount: 1,
          id: "thr_dynamic",
          status: "idle",
        }),
      });
      expect(f.store.tasks.getTaskThread(attached.id)?.liveStatus).toBe("working");
      expect(f.queries.length).toBeGreaterThan(0);

      expect(() =>
        f.store.transaction(() => {
          f.store.tasks.updateTaskThreadStatus(attached.id, "idle");
          throw new Error("abort transaction");
        }),
      ).toThrow("abort transaction");
      expect(f.store.tasks.getTaskThread(attached.id)?.liveStatus).toBe("working");
      await f.harness.emitThreadEvent("experimental_thread.events", {
        sequence: 3,
        thread: makeThreadResponse({
          activeBackgroundAgentCount: 0,
          id: "thr_dynamic",
          status: "idle",
        }),
      });
      expect(f.store.tasks.getTaskThread(attached.id)?.liveStatus).toBe("idle");

      f.store.tasks.deleteTaskThread(attached.id);
      f.queries.length = 0;
      await f.harness.emitThreadEvent("experimental_thread.events", {
        sequence: 4,
        thread: makeThreadResponse({
          activeBackgroundAgentCount: 1,
          id: "thr_dynamic",
          status: "idle",
        }),
      });
      expect(f.queries).toHaveLength(0);
    } finally {
      await f.dispose();
    }
  });
});
