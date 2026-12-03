import { fail as missingValue } from "node:assert/strict";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { registerAttachments } from "../attachments";
import { attachmentDownloadUrl } from "../shared/attachments";
import { tasksRpcContract } from "../shared/contract";
import { createStore, registerTasksApi } from ".";
import { mockPrStatusRpc } from "../test-fixtures.js";

const { dirname, join } = path;

const makePullRequest = function makePullRequest(
  overrides: Partial<{
    number: number;
    title: string;
    state: "open" | "draft" | "merged" | "closed";
    url: string;
    updatedAt: string;
  }> = {},
) {
  return {
    attention: "none" as const,
    baseRefName: "main",
    checks: {
      failedCount: 0,
      passedCount: 1,
      pendingCount: 0,
      state: "passing" as const,
      totalCount: 1,
    },
    headRefName: "bb/fix-the-pill",
    mergeability: {
      mergeStateStatus: null,
      mergeable: null,
      state: "mergeable" as const,
    },
    number: 12,
    review: { reviewRequestCount: 0, state: "none" as const },
    state: "open" as const,
    title: "Fix the pill",
    updatedAt: "2026-07-15T10:00:00.000Z",
    url: "https://github.com/acme/bb/pull/12",
    ...overrides,
  };
};

const thread = (
  id: string,
  title: string | null,
  titleFallback: string | null,
  updatedAt: number,
  status: string,
) => ({ id, status, title, titleFallback, updatedAt });

describe("Tasks RPC domain API", () => {
  it("correlates each successful update reply with its event and does not publish failures", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Correlation",
      prefix: "COR",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      status: "todo",
      title: "Correlated",
    });
    const ids = new Set<string>();
    await Array.fromAsync(["in_progress", "done"] as const, async (status) => {
      const result = tasksRpcContract.updateTask.output.parse(
        await harness.callRpc("updateTask", { status, taskId: task.id }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error("Update failed");
      }
      expect(result.changeId).toEqual(expect.any(String));
      ids.add(result.changeId ?? missingValue("Expected result.changeId"));
      expect(harness.realtimeSignals.at(-1)).toEqual({
        channel: "tasks:changed",
        payload: { changeId: result.changeId, projectId: project.id, taskId: task.id },
      });
    });
    expect(ids.size).toBe(2);
    const signals = harness.realtimeSignals.length;
    await expect(
      harness.callRpc("updateTask", { parentTaskId: task.id, taskId: task.id }),
    ).resolves.toMatchObject({ ok: false });
    expect(harness.realtimeSignals).toHaveLength(signals);
    await harness.lifecycle.dispose();
  });

  it("counts unfinished top-level tasks once across projects", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const mixed = store.tasks.createProject({
      color: "blue",
      name: "Mixed",
      prefix: "MIX",
    });
    const other = store.tasks.createProject({
      color: "blue",
      name: "Other",
      prefix: "OTH",
    });
    const empty = store.tasks.createProject({
      color: "blue",
      name: "Empty",
      prefix: "EMP",
    });
    for (const status of [
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ] as const) {
      const task = store.tasks.createTask({
        projectId: mixed.id,
        status,
        title: status,
      });
      const subtask = store.tasks.createTask({
        parentTaskId: task.id,
        projectId: mixed.id,
        status: "todo",
        title: `Unfinished subtask of ${status}`,
      });
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: subtask.id,
        threadId: `thr_subtask_${status}`,
        title: "Subtask worker",
      });
      if (status === "todo" || status === "done" || status === "canceled") {
        store.tasks.upsertTaskThread({
          liveStatus: "working",
          presetName: "Default",
          taskId: task.id,
          threadId: `thr_${status}`,
          title: "Worker",
        });
      }
      if (status === "todo") {
        store.tasks.upsertTaskThread({
          liveStatus: "starting",
          presetName: "Default",
          taskId: task.id,
          threadId: "thr_second_todo_worker",
          title: "Second worker",
        });
      }
    }
    store.tasks.createTask({
      projectId: other.id,
      status: "todo",
      title: "Other project's unfinished task",
    });

    await expect(harness.behavior.callRpc("sidebarSummary", null)).resolves.toEqual({
      projects: [
        { activeAgentCount: 0, projectId: empty.id, taskCount: 0 },
        { activeAgentCount: 4, projectId: mixed.id, taskCount: 4 },
        { activeAgentCount: 0, projectId: other.id, taskCount: 1 },
      ],
    });
    await harness.lifecycle.dispose();
  });

  it.each(["done", "canceled"] as const)(
    "keeps a zero count and agent activity for a project with only %s tasks",
    async (status) => {
      const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
      const store = createStore(bb);
      registerTasksApi(bb, store);
      const project = store.tasks.createProject({
        color: "blue",
        name: "Finished",
        prefix: "FIN",
      });
      const task = store.tasks.createTask({
        projectId: project.id,
        status,
        title: "Finished parent",
      });
      store.tasks.createTask({
        parentTaskId: task.id,
        projectId: project.id,
        status: "todo",
        title: "Unfinished subtask",
      });
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId: "thr_working",
        title: "Still working",
      });

      await expect(harness.behavior.callRpc("sidebarSummary", null)).resolves.toEqual({
        projects: [{ activeAgentCount: 1, projectId: project.id, taskCount: 0 }],
      });
      await harness.lifecycle.dispose();
    },
  );

  it.each(["updateTask", "boardMove"] as const)(
    "refreshes summary counts after completing, canceling, and reopening through %s",
    async (method) => {
      const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
      harness.sdk.stub("threads.get", (input) =>
        Promise.try(
          ({ threadId }) => makeThreadResponse({ environmentId: null, id: threadId }),
          input,
        ),
      );
      const store = createStore(bb);
      registerTasksApi(bb, store);
      const project = store.tasks.createProject({
        color: "blue",
        name: "Transitions",
        prefix: "TRN",
      });
      const task = store.tasks.createTask({
        projectId: project.id,
        status: "todo",
        title: "Changing status",
      });
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId: "thr_working",
        title: "Still working",
      });

      await expect(harness.behavior.callRpc("sidebarSummary", null)).resolves.toEqual({
        projects: [{ activeAgentCount: 1, projectId: project.id, taskCount: 1 }],
      });
      await Array.fromAsync(
        [
          ["done", 0],
          ["todo", 1],
          ["canceled", 0],
          ["in_review", 1],
        ] as const,
        async ([status, taskCount]) => {
          const signalsBefore = harness.inspection.realtimeSignals.length;
          await expect(
            harness.behavior.callRpc(method, { status, taskId: task.id }),
          ).resolves.toMatchObject({ ok: true, task: { status } });
          await expect(harness.behavior.callRpc("sidebarSummary", null)).resolves.toEqual({
            projects: [{ activeAgentCount: 1, projectId: project.id, taskCount }],
          });
          await expect(
            harness.behavior.callRpc("listTasks", { projectId: project.id }),
          ).resolves.toMatchObject({ tasks: [{ id: task.id, status }] });
          expect(harness.inspection.realtimeSignals.slice(signalsBefore)).toContainEqual({
            channel: "tasks:changed",
            payload: {
              projectId: project.id,
              taskId: task.id,
              ...(method === "updateTask" ? { changeId: expect.any(String) } : {}),
            },
          });
        },
      );
      await harness.lifecycle.dispose();
    },
  );

  it("deletes through the typed RPC policy and rejects saved-description references", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerAttachments(bb, store.tasks);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Attachments",
      prefix: "ATT",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Referenced image",
    });
    const uploaded = await harness.fetchHttp(
      "POST",
      `/attachments/upload?taskId=${task.id}&fileName=diagram.png&mime=image%2Fpng`,
      { body: "image", headers: { "content-type": "image/png" } },
    );
    const { attachmentId } = (await uploaded.json()) as {
      attachmentId: string;
    };
    store.tasks.updateTask(task.id, {
      description: `![diagram](${attachmentDownloadUrl(attachmentId)})`,
    });
    const signalsBeforeConflict = harness.realtimeSignals.length;

    const conflict = tasksRpcContract.deleteAttachment.output.parse(
      await harness.callRpc("deleteAttachment", { attachmentId }),
    );
    expect(conflict).toEqual({
      error: {
        code: "attachment_referenced",
        message:
          'Attachment "diagram.png" is used in the task description. Remove it from the description before deleting the attachment.',
      },
      ok: false,
    });
    expect(store.tasks.getAttachment(attachmentId)).toBeDefined();
    expect(harness.realtimeSignals).toHaveLength(signalsBeforeConflict);

    const deleted = tasksRpcContract.deleteAttachment.output.parse(
      await harness.callRpc("deleteAttachment", {
        attachmentId,
        removeDescriptionReferences: true,
      }),
    );
    expect(deleted).toMatchObject({
      attachment: { id: attachmentId },
      deleted: true,
      ok: true,
    });
    expect(store.tasks.getAttachment(attachmentId)).toBeUndefined();
    expect(store.tasks.getTask(task.id)?.description).toBe("");
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "tasks:changed",
      payload: { projectId: project.id, resource: "attachments", taskId: task.id },
    });

    await expect(harness.callRpc("deleteAttachment", { attachmentId })).resolves.toEqual({
      attachment: null,
      deleted: false,
      ok: true,
    });
    await harness.dispose();
  });

  it("lists bb workspace projects as id/name options", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        projects: {
          list: () =>
            Promise.resolve([
              { extra: "dropped", id: "proj_personal", name: "Personal" },
              { id: "proj_bb", name: "bb" },
            ]),
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    const result = tasksRpcContract.listBbProjects.output.parse(
      await harness.callRpc("listBbProjects", null),
    );
    expect(result.bbProjects).toEqual([
      { id: "proj_personal", name: "Personal" },
      { id: "proj_bb", name: "bb" },
    ]);
    expect(harness.sdk.callsTo("projects.list")).toEqual([[{ includePersonal: true }]]);
    await harness.dispose();
  });

  it("lists machines as id/name options from the BB SDK", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        hosts: {
          list: () =>
            Promise.resolve([
              {
                id: "host_primary",
                name: "Sawyer Air",
                status: "connected",
              },
              {
                id: "host_remote",
                name: "Build box",
                status: "disconnected",
              },
            ]),
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    await expect(harness.callRpc("listMachines", {})).resolves.toEqual({
      machines: [
        { id: "host_primary", name: "Sawyer Air" },
        { id: "host_remote", name: "Build box" },
      ],
    });
    expect(harness.sdk.callsTo("hosts.list")).toEqual([[]]);

    await harness.dispose();
  });

  it("searches threads and returns recent threads in updated order", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          list: () =>
            Promise.try(() => [
              thread("thr_recent_old", "Recent old", null, 40, "idle"),
              thread("thr_recent_new", null, "Recent new", 50, "starting"),
            ]),
          search: () =>
            Promise.try(() => ({
              active: {
                results: [
                  {
                    thread: thread("thr_old", "Old match", null, 10, "idle"),
                  },
                  {
                    thread: thread("thr_new", null, "New fallback", 30, "active"),
                  },
                ],
              },
              archived: {
                results: [
                  {
                    thread: thread("thr_middle", "Middle match", null, 20, "error"),
                  },
                ],
              },
            })),
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    await expect(harness.callRpc("searchThreads", { limit: 2, query: "match" })).resolves.toEqual({
      threads: [
        { id: "thr_new", status: "active", title: "New fallback" },
        { id: "thr_middle", status: "error", title: "Middle match" },
      ],
    });
    await expect(harness.callRpc("searchThreads", { query: "" })).resolves.toEqual({
      threads: [
        { id: "thr_recent_new", status: "starting", title: "Recent new" },
        { id: "thr_recent_old", status: "idle", title: "Recent old" },
      ],
    });
    expect(harness.sdk.callsTo("threads.search")).toEqual([
      [{ limitPerGroup: "10", query: "match" }],
    ]);
    expect(harness.sdk.callsTo("threads.list")).toEqual([[{ limit: 10 }]]);
    await harness.dispose();
  });

  it("removes task and comment attachment blobs when deleting a task", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttachments(bb, store.tasks);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Cleanup",
      prefix: "CLN",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Delete blobs",
    });

    try {
      const taskUpload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&fileName=task.txt&mime=text%2Fplain`,
        { body: "task blob", headers: { "content-type": "text/plain" } },
      );
      const commentUpload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&fileName=comment.txt&mime=text%2Fplain`,
        { body: "comment blob", headers: { "content-type": "text/plain" } },
      );
      const taskAttachmentId = ((await taskUpload.json()) as { attachmentId: string }).attachmentId;
      const retainedAttachmentId = ((await commentUpload.json()) as { attachmentId: string })
        .attachmentId;
      const taskAttachment = store.tasks.getAttachment(taskAttachmentId);
      const retainedAttachment = store.tasks.getAttachment(retainedAttachmentId);
      if (!taskAttachment || !retainedAttachment) {
        throw new Error("attachment rows were not created");
      }
      const database = bb.storage
        .database()
        .prepare<[], { name: string; file: string }>("PRAGMA database_list")
        .all()
        .find((entry) => entry.name === "main");
      if (!database) {
        throw new Error("test database path is missing");
      }
      const blobDirectories = [taskAttachment, retainedAttachment].map((attachment) =>
        dirname(join(dirname(database.file), attachment.blobPath)),
      );

      await expect(harness.callRpc("deleteTask", { taskId: task.id })).resolves.toEqual({
        deleted: true,
      });
      await Array.fromAsync(blobDirectories, async (blobDirectory) => {
        await expect(stat(blobDirectory)).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
    } finally {
      await harness.dispose();
    }
  });

  it("removes attachment blobs when force-deleting a project", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttachments(bb, store.tasks);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Project cleanup",
      prefix: "PRJ",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Delete project blobs",
    });

    try {
      const upload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&fileName=project.txt&mime=text%2Fplain`,
        { body: "project blob", headers: { "content-type": "text/plain" } },
      );
      const { attachmentId } = (await upload.json()) as { attachmentId: string };
      const attachment = store.tasks.getAttachment(attachmentId);
      if (!attachment) {
        throw new Error("attachment row was not created");
      }
      const database = bb.storage
        .database()
        .prepare<[], { name: string; file: string }>("PRAGMA database_list")
        .all()
        .find((entry) => entry.name === "main");
      if (!database) {
        throw new Error("test database path is missing");
      }
      const blobDirectory = dirname(join(dirname(database.file), attachment.blobPath));

      await expect(
        harness.callRpc("deleteProject", {
          force: true,
          projectId: project.id,
        }),
      ).resolves.toEqual({ deleted: true, ok: true });
      await expect(stat(blobDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("runs the project and task flow with comments, filtering, summary SQL, and invalidations", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);

    const projectResult = tasksRpcContract.createProject.output.parse(
      await harness.callRpc("createProject", {
        color: "blue",
        name: "Plugin",
        prefix: "PLUG",
      }),
    );
    const { project } = projectResult;
    const labelResult = tasksRpcContract.createLabel.output.parse(
      await harness.callRpc("createLabel", {
        color: "green",
        name: "Backend",
        projectId: project.id,
      }),
    );

    const createResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        projectId: project.id,
        title: "Ship domain API",
      }),
    );
    expect(createResult.ok).toBe(true);
    if (!createResult.ok) {
      throw new Error(createResult.error.message);
    }

    const updateResult = tasksRpcContract.updateTask.output.parse(
      await harness.callRpc("updateTask", {
        dueDate: "2026-07-20",
        labelIds: [labelResult.label.id],
        priority: "high",
        status: "in_review",
        taskId: createResult.task.id,
      }),
    );
    expect(updateResult).toMatchObject({
      ok: true,
      task: { status: "in_review" },
    });
    expect(
      bb.storage.database().prepare("SELECT name FROM sqlite_master WHERE name = 'comments'").all(),
    ).toEqual([]);

    const moveResult = tasksRpcContract.boardMove.output.parse(
      await harness.callRpc("boardMove", {
        status: "done",
        taskId: createResult.task.id,
      }),
    );
    expect(moveResult).toMatchObject({ ok: true, task: { status: "done" } });

    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Default",
      taskId: createResult.task.id,
      threadId: "thr_worker",
      title: "Implement API",
    });

    const listResult = tasksRpcContract.listTasks.output.parse(
      await harness.callRpc("listTasks", {
        projectId: project.id,
        statuses: ["done"],
      }),
    );
    expect(listResult.tasks).toEqual([
      expect.objectContaining({
        id: createResult.task.id,
        key: "PLUG-1",
        labelIds: [labelResult.label.id],
        status: "done",
      }),
    ]);

    const subtask = store.tasks.createTask({
      parentTaskId: createResult.task.id,
      projectId: project.id,
      title: "Nested implementation detail",
    });
    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Default",
      taskId: subtask.id,
      threadId: "thr_subtask_worker",
      title: "Implement nested detail",
    });
    store.tasks.createTask({
      projectId: project.id,
      status: "todo",
      title: "Open top-level follow-up",
    });
    store.tasks.createTask({
      projectId: project.id,
      status: "canceled",
      title: "Canceled top-level follow-up",
    });

    const openCount = tasksRpcContract.sidebarOpenTaskCount.output.parse(
      await harness.callRpc("sidebarOpenTaskCount", null),
    );
    expect(openCount).toEqual({ openTaskCount: 2 });

    const summary = tasksRpcContract.sidebarSummary.output.parse(
      await harness.callRpc("sidebarSummary", null),
    );
    expect(summary).toEqual({
      projects: [
        {
          activeAgentCount: 1,
          projectId: project.id,
          taskCount: 1,
        },
      ],
    });
    await expect(harness.callRpc("deleteProject", { projectId: project.id })).resolves.toEqual({
      error: {
        code: "project_not_empty",
        message:
          "A project must be empty before it can be deleted; pass force: true to delete its tasks",
      },
      ok: false,
    });
    expect(harness.realtimeSignals).toEqual(
      expect.arrayContaining([
        {
          channel: "projects:changed",
          payload: { projectId: project.id },
        },
        {
          channel: "tasks:changed",
          payload: { projectId: project.id, taskId: createResult.task.id },
        },
      ]),
    );

    await expect(
      harness.callRpc("updateProject", {
        prefix: "NEW",
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await harness.dispose();
  });

  it("resolves task keys case-insensitively and degrades bad keys to null", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Plugin",
      prefix: "PLUG",
    });
    const label = store.tasks.createLabel({
      color: "green",
      name: "Backend",
      projectId: project.id,
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship task embeds",
    });
    store.tasks.addTaskLabel(task.id, label.id);

    const found = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: task.key }),
    );
    expect(found.task).toMatchObject({
      id: task.id,
      key: task.key,
      labelIds: [label.id],
    });

    const caseInsensitive = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", {
        taskKey: task.key.toLowerCase(),
      }),
    );
    expect(caseInsensitive.task?.id).toBe(task.id);

    await Array.fromAsync(["PLUG-999", "NOPE-1", "not a key", "PLUG-"], async (taskKey) => {
      const missing = tasksRpcContract.getTaskByKey.output.parse(
        await harness.callRpc("getTaskByKey", { taskKey }),
      );
      expect(missing.task).toBeNull();
    });
  });

  it("returns the API tasks linked to a thread and an empty list for an unlinked thread", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Header",
      prefix: "HDR",
    });
    const label = store.tasks.createLabel({
      color: "green",
      name: "UI",
      projectId: project.id,
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: "Show the task chip",
    });
    store.tasks.addTaskLabel(task.id, label.id);
    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Default",
      taskId: task.id,
      threadId: "thr_header",
      title: "Header work",
    });

    const linked = tasksRpcContract.getTasksForThread.output.parse(
      await harness.callRpc("getTasksForThread", { threadId: "thr_header" }),
    );
    expect(linked.tasks).toEqual([
      expect.objectContaining({
        id: task.id,
        key: task.key,
        labelIds: [label.id],
        status: "in_review",
      }),
    ]);

    const unlinked = tasksRpcContract.getTasksForThread.output.parse(
      await harness.callRpc("getTasksForThread", { threadId: "thr_none" }),
    );
    expect(unlinked.tasks).toEqual([]);
  });

  it("returns a typed error when a task would exceed one sub-task level", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    registerTasksApi(bb, createStore(bb));

    const projectResult = tasksRpcContract.createProject.output.parse(
      await harness.callRpc("createProject", {
        color: "purple",
        name: "Depth",
        prefix: "DEP",
      }),
    );
    const parentResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        projectId: projectResult.project.id,
        title: "Parent",
      }),
    );
    if (!parentResult.ok) {
      throw new Error(parentResult.error.message);
    }
    const childResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        parentTaskId: parentResult.task.id,
        projectId: projectResult.project.id,
        title: "Child",
      }),
    );
    if (!childResult.ok) {
      throw new Error(childResult.error.message);
    }

    await expect(
      harness.callRpc("createTask", {
        parentTaskId: childResult.task.id,
        projectId: projectResult.project.id,
        title: "Grandchild",
      }),
    ).resolves.toEqual({
      error: {
        code: "subtask_depth_exceeded",
        message: "Tasks support at most one level of sub-tasks",
      },
      ok: false,
    });

    await harness.dispose();
  });

  it("allows legacy built-in rows to be renamed and deleted", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const preset = store.tasks.createPreset({
      baseBranch: null,
      builtin: true,
      environmentKind: "project-default",
      instructions: "",
      machineId: null,
      modelId: "claude-sonnet-5",
      name: "Sonnet · high",
      permissionMode: "full",
      providerId: "claude-code",
      reasoningLevel: "high",
      serviceTier: null,
    });

    const updated = await harness.callRpc("updatePreset", {
      modelId: "claude-sonnet-6",
      name: "Renamed",
      permissionMode: "accept-edits",
      presetId: preset.id,
    });
    expect(updated).toMatchObject({
      preset: {
        builtin: true,
        modelId: "claude-sonnet-6",
        name: "Renamed",
        permissionMode: "accept-edits",
      },
    });
    await expect(harness.callRpc("deletePreset", { presetId: preset.id })).resolves.toEqual({
      deleted: true,
    });
    expect(store.tasks.getPreset(preset.id)).toBeUndefined();

    await harness.dispose();
  });

  it("resolves task pull requests from environment metadata, deduped by URL", async () => {
    const pullRequestsByEnvironment: Record<string, PullRequestLookup> = {
      env_merged: {
        outcome: "available",
        pullRequest: makePullRequest({
          number: 9,
          state: "merged",
          title: "Older merged work",
          updatedAt: "2026-07-16T09:00:00.000Z",
          url: "https://github.com/acme/bb/pull/9",
        }),
      },
      env_no_pr: { outcome: "absent" },
      env_shared: {
        outcome: "available",
        pullRequest: makePullRequest({
          number: 12,
          state: "open",
          updatedAt: "2026-07-15T10:00:00.000Z",
          url: "https://github.com/acme/bb/pull/12",
        }),
      },
    };
    const environmentByThread: Record<string, string | null> = {
      thr_merger000: "env_merged",
      thr_no_env000: null,
      thr_no_pr0000: "env_no_pr",
      thr_reviewer0: "env_shared",
      thr_writer00: "env_shared",
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc((input) =>
            Promise.try(
              ({ environmentId }) =>
                pullRequestsByEnvironment[environmentId] ??
                missingValue("Expected a non-null value"),
              input,
            ),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(({ threadId }: { threadId: string }) => {
              if (threadId === "thr_deleted00") {
                throw new Error("thread_not_found");
              }
              return makeThreadResponse({
                environmentId: environmentByThread[threadId] ?? null,
                id: threadId,
              });
            }, input),
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "PRs",
      prefix: "PR",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship it",
    });
    for (const threadId of [...Object.keys(environmentByThread), "thr_deleted00"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );

    expect(
      result.pullRequests.map((pullRequest) => ({
        ...pullRequest,
        threadIds: [...pullRequest.threadIds].toSorted(),
      })),
    ).toEqual([
      {
        number: 9,
        state: "merged",
        threadIds: ["thr_merger000"],
        title: "Older merged work",
        updatedAt: "2026-07-16T09:00:00.000Z",
        url: "https://github.com/acme/bb/pull/9",
      },
      {
        number: 12,
        state: "open",
        threadIds: ["thr_reviewer0", "thr_writer00"],
        title: "Fix the pill",
        updatedAt: "2026-07-15T10:00:00.000Z",
        url: "https://github.com/acme/bb/pull/12",
      },
    ]);
    expect(result.unavailableThreadIds).toEqual(["thr_deleted00"]);
    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);
    expect(
      harness.sdk
        .callsTo("plugins.callRpc")
        .flatMap(([args]) => (args as { input: { keys: string[] } }).input.keys)
        .toSorted(),
    ).toEqual(["env_merged", "env_no_pr", "env_shared"]);

    await harness.dispose();
  });

  it("separates unavailable lookups (auth failure, crash) from genuine absence", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc((input: { environmentId: string }): Promise<PullRequestLookup> =>
            Promise.try(({ environmentId }: { environmentId: string }) => {
              if (environmentId === "env_absent") {
                return { outcome: "absent" };
              }
              if (environmentId === "env_crash") {
                throw new Error("host offline");
              }
              return {
                message: "gh pr view failed: authentication required",
                outcome: "unavailable",
              };
            }, input),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) =>
                makeThreadResponse({
                  environmentId:
                    (
                      { thr_absent000: "env_absent", thr_crash0000: "env_crash" } as Record<
                        string,
                        string | undefined
                      >
                    )[threadId] ?? "env_no_auth",
                  id: threadId,
                }),
              input,
            ),
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "PRs",
      prefix: "PR",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship it",
    });
    for (const threadId of ["thr_no_auth00", "thr_no_auth01", "thr_absent000", "thr_crash0000"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );
    expect(result.pullRequests).toEqual([]);
    expect([...result.unavailableThreadIds].toSorted()).toEqual([
      "thr_crash0000",
      "thr_no_auth00",
      "thr_no_auth01",
    ]);

    await harness.dispose();
  });

  it("overlaps distinct environment lookups while deduplicating shared ones", async () => {
    const resolvers = new Map<string, (lookup: PullRequestLookup) => void>();
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc(({ environmentId }) =>
            (() => {
              const { promise, resolve, reject } = Promise.withResolvers<PullRequestLookup>();
              try {
                resolvers.set(environmentId, resolve);
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            })(),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) =>
                makeThreadResponse({
                  environmentId: threadId === "thr_beta00000" ? "env_b" : "env_a",
                  id: threadId,
                }),
              input,
            ),
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "PRs",
      prefix: "PR",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship it",
    });
    for (const threadId of ["thr_alpha0000", "thr_alpha0001", "thr_beta00000"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }

    const resultPromise = harness.callRpc("listTaskPullRequests", {
      taskId: task.id,
    });
    await vi.waitFor(() => {
      expect([...resolvers.keys()].toSorted()).toEqual(["env_a", "env_b"]);
    });
    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);

    (resolvers.get("env_a") ?? missingValue('Expected resolvers.get("env_a")'))({
      outcome: "available",
      pullRequest: makePullRequest({
        number: 21,
        url: "https://github.com/acme/bb/pull/21",
      }),
    });
    (resolvers.get("env_b") ?? missingValue('Expected resolvers.get("env_b")'))({
      outcome: "absent",
    });

    const result = tasksRpcContract.listTaskPullRequests.output.parse(await resultPromise);
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0]).toMatchObject({ number: 21 });
    expect(
      [
        ...(result.pullRequests[0] ?? missingValue("Expected result.pullRequests[0]")).threadIds,
      ].toSorted(),
    ).toEqual(["thr_alpha0000", "thr_alpha0001"]);
    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);

    await harness.dispose();
  });

  it("keeps the freshest payload when two environments share a PR URL", async () => {
    const lookupByEnvironment: Record<string, PullRequestLookup> = {
      env_fresh: {
        outcome: "available",
        pullRequest: makePullRequest({
          number: 30,
          state: "merged",
          title: "After merge",
          updatedAt: "2026-07-16T12:00:00.000Z",
          url: "https://github.com/acme/bb/pull/30",
        }),
      },
      env_stale: {
        outcome: "available",
        pullRequest: makePullRequest({
          number: 30,
          state: "open",
          title: "Before merge",
          updatedAt: "2026-07-15T08:00:00.000Z",
          url: "https://github.com/acme/bb/pull/30",
        }),
      },
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc((input) =>
            Promise.try(
              ({ environmentId }) =>
                lookupByEnvironment[environmentId] ?? missingValue("Expected a non-null value"),
              input,
            ),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) =>
                makeThreadResponse({
                  environmentId: threadId === "thr_stale0000" ? "env_stale" : "env_fresh",
                  id: threadId,
                }),
              input,
            ),
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      color: "blue",
      name: "PRs",
      prefix: "PR",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship it",
    });
    for (const threadId of ["thr_stale0000", "thr_fresh0000"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "working",
        presetName: "Default",
        taskId: task.id,
        threadId,
        title: threadId,
      });
    }

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );
    expect(
      result.pullRequests.map((pullRequest) => ({
        ...pullRequest,
        threadIds: [...pullRequest.threadIds].toSorted(),
      })),
    ).toEqual([
      {
        number: 30,
        state: "merged",
        threadIds: ["thr_fresh0000", "thr_stale0000"],
        title: "After merge",
        updatedAt: "2026-07-16T12:00:00.000Z",
        url: "https://github.com/acme/bb/pull/30",
      },
    ]);

    await harness.dispose();
  });
});

type PullRequestLookup =
  | { outcome: "available"; pullRequest: ReturnType<typeof makePullRequest> }
  | { outcome: "absent" }
  | { outcome: "unavailable"; message: string };
