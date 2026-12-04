import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from ".";
import type { TaskStatus, TaskStatusTransition } from "../db";
import plugin from "../server";
import { mockPrStatusRpc } from "../test-fixtures";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  {
    const runStep = async () => {
      await (disposers.pop() ?? missingValue("Expected disposers.pop()"))();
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

const setup = async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      threads: {
        get: (input) =>
          Promise.try(
            ({ threadId }) => makeThreadResponse({ id: threadId, status: "idle" }),
            input,
          ),
        spawn: () => Promise.resolve({ id: "thr_worker" }),
      },
    },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  const db = bb.storage.database();
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    linkedBbProjectId: "proj_fixture",
    name: "Transitions",
    prefix: "TRN",
  });
  const task = (status: TaskStatus = "backlog", createdByThreadId?: string) =>
    store.tasks.createTask({ createdByThreadId, projectId: project.id, status, title: "Original" });
  const rows = () =>
    db
      .prepare<[], TaskStatusTransition>(`SELECT id, task_id AS taskId,
    from_status AS fromStatus, to_status AS toStatus, changed_at AS changedAt
    FROM task_status_transitions ORDER BY id`)
      .all();
  const preset = () =>
    store.tasks.createPreset({
      baseBranch: null,
      environmentKind: "project-default",
      instructions: "",
      machineId: null,
      modelId: "claude-sonnet-5",
      name: "Fixture worker",
      permissionMode: "full",
      providerId: "claude-code",
      reasoningLevel: "high",
      serviceTier: null,
    });
  return { bb, db, harness, preset, project, rows, store, task };
};

type Fixture = Awaited<ReturnType<typeof setup>>;
const expectRows = function expectRows(f: Fixture, expected: [string, TaskStatus, TaskStatus][]) {
  const rows = f.rows();
  expect(rows).toEqual(
    expected.map(([taskId, fromStatus, toStatus], index) => ({
      changedAt: rows[index]?.changedAt,
      fromStatus,
      id: index + 1,
      taskId,
      toStatus,
    })),
  );
  for (const row of rows) {
    expect(row.changedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
  }
};

describe("status history through public RPC and SDK CLI fixtures", () => {
  for (const method of ["updateTask", "boardMove"] as const) {
    it(`${method} persists transitions and excludes same-status retries`, async () => {
      const f = await setup();
      const task = f.task("todo");
      await Array.fromAsync(
        ["in_progress", "in_review", "done", "done", "todo"] as const,
        async (status) => {
          expect(
            await f.harness.behavior.callRpc(method, { status, taskId: task.id }),
          ).toMatchObject({
            ok: true,
            task: { id: task.id, status },
          });
        },
      );
      expectRows(f, [
        [task.id, "todo", "in_progress"],
        [task.id, "in_progress", "in_review"],
        [task.id, "in_review", "done"],
        [task.id, "done", "todo"],
      ]);
    });

    it(`${method} records todo immediately and excludes same-status writes and creator events`, async () => {
      const f = await setup();
      const task = f.task("backlog", "thr_creator");
      await Array.fromAsync(
        Array.from({ length: 2 }, (_, index) => index),
        async () => {
          expect(
            await f.harness.behavior.callRpc(method, { status: "todo", taskId: task.id }),
          ).toMatchObject({
            ok: true,
            task: { createdByThreadId: "thr_creator", status: "todo" },
          });
        },
      );
      await Array.fromAsync(
        ["thread.archived", "thread.unarchived", "thread.deleted"] as const,
        async (event) => {
          await f.harness.behavior.emitThreadEvent(event, {
            thread: makeThreadResponse({ id: "thr_creator" }),
          });
        },
      );
      expectRows(f, [[task.id, "backlog", "todo"]]);
    });

    it(`${method} excludes rejected completion and records only the successful retry`, async () => {
      const f = await setup();
      const task = f.task("in_review");
      f.store.tasks.upsertTaskThread({
        liveStatus: "completed",
        presetName: "Fixture",
        taskId: task.id,
        threadId: "thr_worker",
        title: "Worker",
      });
      f.harness.sdk.stub("threads.get", (input) =>
        Promise.try(
          ({ threadId }) => makeThreadResponse({ environmentId: "env_work", id: threadId }),
          input,
        ),
      );
      f.harness.sdk.stub(
        "plugins.callRpc",
        mockPrStatusRpc(() =>
          Promise.resolve({
            outcome: "available",
            pullRequest: {
              attention: "none",
              autoMerge: false,
              baseRefName: "main",
              checks: {
                failedCount: 0,
                passedCount: 1,
                pendingCount: 0,
                state: "passing",
                totalCount: 1,
              },
              headRefName: "work",
              inMergeQueue: false,
              mergeability: { mergeStateStatus: null, mergeable: null, state: "mergeable" },
              number: 347,
              review: { reviewRequestCount: 0, state: "none" },
              state: "open",
              title: "Work",
              updatedAt: "2026-01-01T00:00:00.000Z",
              url: "https://github.com/acme/tasks/pull/347",
            },
          }),
        ),
      );
      const before = f.store.tasks.getTask(task.id);
      expect(
        await f.harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
      ).toMatchObject({
        error: { code: "task_pr_open" },
        ok: false,
      });
      expect(f.store.tasks.getTask(task.id)).toEqual(before);
      expectRows(f, []);
      f.harness.sdk.stub(
        "plugins.callRpc",
        mockPrStatusRpc(() => Promise.resolve({ outcome: "absent" })),
      );
      expect(
        await f.harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expectRows(f, [[task.id, "in_review", "done"]]);
    });
  }

  it("rolls status and history back if a subsequent API label insert or blocker operation fails", async () => {
    const f = await setup();
    const task = f.task("todo");
    const label = f.store.tasks.createLabel({
      color: "blue",
      name: "Label",
      projectId: f.project.id,
    });
    f.store.tasks.updateTask(task.id, { status: "in_progress" });
    const before = f.store.tasks.getTask(task.id);
    const history = f.rows();
    f.db.exec(`CREATE TRIGGER test_abort_label BEFORE INSERT ON task_labels
      BEGIN SELECT RAISE(ABORT, 'forced label failure'); END;`);
    await expect(
      f.harness.behavior.callRpc("updateTask", {
        labelIds: [label.id],
        status: "in_review",
        taskId: task.id,
        title: "Must roll back",
      }),
    ).rejects.toThrow("forced label failure");
    expect(f.store.tasks.getTask(task.id)).toEqual(before);
    expect(f.rows()).toEqual(history);
    expect(f.store.taskLabelIds([task.id]).get(task.id)).toEqual([]);
    f.db.exec("DROP TRIGGER test_abort_label");
    expect(
      await f.harness.behavior.callRpc("updateTask", {
        addBlockerTaskIds: [task.id],
        labelIds: [label.id],
        status: "in_review",
        taskId: task.id,
        title: "Must roll back",
      }),
    ).toMatchObject({ error: { code: "dependency_self" }, ok: false });
    expect(f.store.tasks.getTask(task.id)).toEqual(before);
    expect(f.rows()).toEqual(history);
    expect(f.store.taskLabelIds([task.id]).get(task.id)).toEqual([]);
    expect(f.store.tasks.listBlockers(task.id)).toEqual([]);
    expect(
      await f.harness.behavior.callRpc("updateTask", {
        labelIds: [label.id],
        status: "in_review",
        taskId: task.id,
      }),
    ).toMatchObject({ ok: true, task: { status: "in_review" } });
    expectRows(f, [
      [task.id, "todo", "in_progress"],
      [task.id, "in_progress", "in_review"],
    ]);
  });

  it("SDK CLI --status and --state persist exact rows, with no retry or rejected-update rows", async () => {
    const f = await setup();
    const created = await f.harness.behavior.runCli(
      ["create", "--project", "TRN", "--title", "CLI task", "--json"],
      { threadId: "thr_creator" },
    );
    expect(created).toMatchObject({ exitCode: 0, stderr: "" });
    const { task } = JSON.parse(created.stdout);
    expect(task).toMatchObject({
      createdByThreadId: "thr_creator",
      key: "TRN-1",
      status: "backlog",
    });
    expectRows(f, []);
    expect(
      await f.harness.behavior.runCli(["update", task.key, "--status", "invalid", "--json"]),
    ).toMatchObject({ exitCode: 1 });
    expectRows(f, []);
    await Array.fromAsync(
      [
        ["--status", "todo"],
        ["--status", "todo"],
        ["--state", "in_progress"],
        ["--state", "in_progress"],
      ],
      async ([option, status]) => {
        const result = await f.harness.behavior.runCli([
          "update",
          task.key,
          option ?? missingValue("Expected option"),
          status ?? missingValue("Expected status"),
          "--json",
        ]);
        expect(result, result.stderr).toMatchObject({ exitCode: 0 });
        expect(JSON.parse(result.stdout).task).toMatchObject({ id: task.id, status });
      },
    );
    expectRows(f, [
      [task.id, "backlog", "todo"],
      [task.id, "todo", "in_progress"],
    ]);
    const before = f.rows();
    const snapshot = f.store.tasks.getTask(task.id);
    const rejected = await f.harness.behavior.runCli([
      "update",
      task.key,
      "--status",
      "done",
      "--blocked-by",
      task.key,
      "--json",
    ]);
    expect(rejected).toMatchObject({ exitCode: 1 });
    expect(f.store.tasks.getTask(task.id)).toEqual(snapshot);
    expect(f.rows()).toEqual(before);
  });
});

describe("status history through fixture-only delegation", () => {
  it.each(["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const)(
    "delegation from %s records only a promotion",
    async (status) => {
      const f = await setup();
      const task = f.task(status);
      const preset = f.preset();
      expect(
        await f.harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id }),
      ).toEqual({ threadId: "thr_worker" });
      const promoted = status === "backlog" || status === "todo";
      expect(f.store.tasks.getTask(task.id)?.status).toBe(promoted ? "in_progress" : status);
      expect(f.store.tasks.listTaskThreads(task.id)).toMatchObject([
        { liveStatus: "idle", threadId: "thr_worker" },
      ]);
      expectRows(f, promoted ? [[task.id, status, "in_progress"]] : []);
    },
  );

  it("leaves no attachment or history after spawn or promotion persistence failure", async () => {
    const f = await setup();
    const task = f.task("todo");
    const preset = f.preset();
    const before = f.store.tasks.getTask(task.id);
    f.harness.sdk.stub("threads.spawn", () =>
      Promise.try(() => {
        throw new Error("fixture spawn refused");
      }),
    );
    await expect(
      f.harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id }),
    ).rejects.toThrow("fixture spawn refused");
    expect(f.store.tasks.getTask(task.id)).toEqual(before);
    expect(f.store.tasks.listTaskThreads(task.id)).toEqual([]);
    expectRows(f, []);
    f.harness.sdk.stub("threads.spawn", () => Promise.resolve({ id: "thr_worker" }));
    f.db.exec(`CREATE TRIGGER test_abort_history BEFORE INSERT ON task_status_transitions
      BEGIN SELECT RAISE(ABORT, 'forced promotion failure'); END;`);
    await expect(
      f.harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id }),
    ).rejects.toThrow("forced promotion failure");
    expect(f.store.tasks.getTask(task.id)).toEqual(before);
    expect(f.store.tasks.listTaskThreads(task.id)).toEqual([]);
    expectRows(f, []);
    f.db.exec("DROP TRIGGER test_abort_history");
    expect(
      await f.harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id }),
    ).toEqual({ threadId: "thr_worker" });
    expectRows(f, [[task.id, "todo", "in_progress"]]);
  });
});
