import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { tasksRpcContract } from "../shared/contract";
import type { Project, Task } from "../db";
import { displayWidth } from "../shared/text-measure";
import { registerLifecycle } from "../lifecycle";
import { delegationRpcContract } from "./contract";
import { buildSeedPrompt, registerDelegation } from ".";
import { expectReportingRules, expectTaskLinkRules } from "../reporting-test-support";

import {
  createAgentContextFixture,
  measureContext,
  reportPolicy,
  wordCount,
} from "../agent-context-test-support";

const createTestPreset = function createTestPreset(
  store: ReturnType<typeof createStore>,
  overrides: Partial<{
    environmentKind: "project-default" | "new-worktree";
    serviceTier: string;
    baseBranch: string | null;
    machineId: string | null;
  }> = {},
) {
  return store.tasks.createPreset({
    baseBranch: overrides.baseBranch ?? null,
    builtin: false,
    environmentKind: overrides.environmentKind ?? "project-default",
    instructions: "",
    machineId: overrides.machineId ?? null,
    modelId: "claude-sonnet-5",
    name: "Test worker",
    permissionMode: "full",
    providerId: "claude-code",
    reasoningLevel: "high",
    serviceTier: overrides.serviceTier ?? "fast",
  });
};

describe("task delegation", () => {
  it("reports invalid delegate fields in schema order", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    try {
      registerDelegation(bb, createStore(bb));
      await expect(
        harness.behavior.callRpc("delegate", { extraInstructions: 3, presetId: 10, taskId: 42 }),
      ).rejects.toMatchObject({
        code: "invalid_input",
        issues: [{ path: ["taskId"] }, { path: ["presetId"] }, { path: ["extraInstructions"] }],
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each(["working", "completed", "replacement"] as const)(
    "preserves %s observed during post-delegate initialization",
    async (outcome) => {
      let release!: (thread: ReturnType<typeof makeThreadResponse>) => void;
      const { promise: readStarted, resolve: started } = Promise.withResolvers<undefined>();
      const pending = (() => {
        const { promise, resolve } = Promise.withResolvers<ReturnType<typeof makeThreadResponse>>();
        release = resolve;
        return promise;
      })();
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: {
          threads: {
            get: () =>
              Promise.try(() => {
                started(undefined);
                return pending;
              }),
            spawn: () => Promise.resolve({ id: "thr_worker" }),
          },
        },
      });
      try {
        const store = createStore(bb);
        const project = store.tasks.createProject({
          color: "blue",
          linkedBbProjectId: "proj_bb",
          name: "Initialization",
          prefix: "INI",
        });
        const task = store.tasks.createTask({
          projectId: project.id,
          status: "in_review",
          title: "Preserve newer work",
        });
        registerDelegation(bb, store);
        registerTasksApi(bb, store);
        await registerLifecycle(bb, store);
        const preset = createTestPreset(store);
        const delegation = harness.behavior.callRpc("delegate", {
          presetId: preset.id,
          taskId: task.id,
        });
        await readStarted;
        if (outcome === "replacement") {
          await harness.behavior.callRpc("taskThreadsDetach", {
            taskId: task.id,
            threadId: "thr_worker",
          });
          store.tasks.upsertTaskThread({
            liveStatus: "starting",
            presetName: "Attached",
            taskId: task.id,
            threadId: "thr_worker",
            title: "Replacement",
          });
        } else if (outcome === "completed") {
          await harness.behavior.emitThreadEvent("thread.deleted", {
            thread: makeThreadResponse({ deletedAt: 1, id: "thr_worker" }),
          });
        } else {
          await harness.behavior.emitThreadEvent("thread.active", {
            thread: makeThreadResponse({ id: "thr_worker", status: "active" }),
          });
        }
        release(makeThreadResponse({ id: "thr_worker", status: "idle" }));
        expect(await delegation).toEqual({ threadId: "thr_worker" });
        const result = tasksRpcContract.listTaskThreads.output.parse(
          await harness.behavior.callRpc("listTaskThreads", { taskId: task.id }),
        );
        expect(result.taskThreads).toEqual([
          expect.objectContaining({
            liveStatus: outcome === "replacement" ? "starting" : outcome,
            threadId: "thr_worker",
          }),
        ]);
        expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
      } finally {
        await harness.lifecycle.dispose();
      }
    },
  );
  it("keeps assigned requirements and old comment attachments without automatic history", async () => {
    const fixture = createAgentContextFixture();
    const {
      harness,
      store,
      task,
      preset,
      project,
      subtask,
      blocker,
      taskAttachment,
      retainedAttachment,
      presetInstructions,
      extraInstructions,
    } = fixture;
    try {
      await harness.callRpc("delegate", {
        extraInstructions,
        presetId: preset.id,
        taskId: task.id,
      });
      const args = harness.sdk.callsTo("threads.spawn")[0]?.[0] as { prompt: string };
      const policy = reportPolicy(args.prompt);
      const authoredPolicy = policy.replaceAll(task.key, "").replaceAll(task.id, "");
      measureContext("delegation", args.prompt, authoredPolicy);
      expect(args.prompt).toContain(task.description);
      expect(args.prompt).toContain(project.name);
      expect(args.prompt).toContain(project.linkedBbProjectId);
      expect(args.prompt).toContain(`${blocker.key} · ${blocker.title} (${blocker.status})`);
      expect(args.prompt).toContain(`${subtask.key} · ${subtask.title} (${subtask.status})`);
      expect(args.prompt).toContain(presetInstructions);
      expect(args.prompt).toContain(extraInstructions);
      for (const attachment of [taskAttachment, retainedAttachment]) {
        expect(args.prompt).toContain(`${attachment.fileName} · ${attachment.id}`);
        expect(args.prompt).toContain(`bb tasks attachment get ${attachment.id}`);
      }
      expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
      expect(
        store.tasks
          .listTaskThreads(task.id)
          .map((link) => link.threadId)
          .toSorted(),
      ).toEqual(["thr_context", "thr_prior_sentinel"]);
      expect(policy).not.toBe("");
      expect.soft(wordCount(authoredPolicy), "authored policy budget").toBeLessThanOrEqual(120);
      expect.soft(args.prompt.includes("## Recent comments"), "no history section").toBe(false);
      for (const excluded of [
        "meaningful milestones",
        "40-80 words",
        "parent refreshes",
        "tasks_report",
        "report/comment IDs",
      ]) {
        expect.soft(policy.includes(excluded), `no ${excluded} instruction`).toBe(false);
      }
    } finally {
      await harness.dispose();
    }
  });

  it.each(["dispatch", "attach"])("keeps a %s link after a public update to Done", async (mode) => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () => Promise.try(() => makeThreadResponse({ id: "thr_completed", status: "idle" })),
          spawn: () => Promise.resolve({ id: "thr_completed" }),
        },
      },
    });
    try {
      const store = createStore(bb);
      const project = store.tasks.createProject({
        color: "blue",
        linkedBbProjectId: "proj_bb",
        name: "Completed links",
        prefix: "KEEP",
      });
      const task = store.tasks.createTask({
        projectId: project.id,
        status: "todo",
        title: "Retain link",
      });
      registerDelegation(bb, store);
      registerTasksApi(bb, store);
      if (mode === "dispatch") {
        const preset = createTestPreset(store);
        await harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id });
      } else {
        await harness.behavior.callRpc("taskThreadsAttach", {
          taskId: task.id,
          threadId: "thr_completed",
        });
      }
      const before = tasksRpcContract.listTaskThreads.output.parse(
        await harness.behavior.callRpc("listTaskThreads", { taskId: task.id }),
      );
      expect(before.taskThreads).toEqual([
        expect.objectContaining({ taskId: task.id, threadId: "thr_completed" }),
      ]);
      const updated = await harness.behavior.callRpc("updateTask", {
        status: "done",
        taskId: task.id,
      });
      expect(updated).toMatchObject({ ok: true, task: { id: task.id, status: "done" } });
      expect(await harness.behavior.callRpc("listTaskThreads", { taskId: task.id })).toEqual(
        before,
      );
      const linked = tasksRpcContract.getTasksForThread.output.parse(
        await harness.behavior.callRpc("getTasksForThread", { threadId: "thr_completed" }),
      );
      expect(linked.tasks).toEqual([
        expect.objectContaining({ id: task.id, key: task.key, status: "done" }),
      ]);
      expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
        mode === "dispatch" ? 1 : 0,
      );
      expect(harness.inspection.sdk.calls.map((call) => call.path)).toEqual(
        mode === "dispatch"
          ? ["threads.spawn", "threads.get", "threads.get"]
          : ["threads.get", "threads.get"],
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each(["fast", "priority"])(
    "dispatches tier %s from a preset and updates the task",
    async (serviceTier) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: {
          threads: {
            get: () =>
              Promise.try(() => makeThreadResponse({ id: "thr_delegated", status: "starting" })),
            spawn: () => Promise.resolve({ id: "thr_delegated" }),
          },
        },
      });
      const store = createStore(bb);
      const project = store.tasks.createProject({
        color: "blue",
        linkedBbProjectId: "proj_bb",
        name: "Tasks plugin",
        prefix: "TASK",
      });
      const task = store.tasks.createTask({
        description: "Build the core agent loop.",
        projectId: project.id,
        status: "todo",
        title: "Implement delegation",
      });
      registerDelegation(bb, store);
      const preset = createTestPreset(store, { serviceTier });

      const result = delegationRpcContract.delegate.output.parse(
        await harness.callRpc("delegate", {
          extraInstructions: "Run the focused tests before reporting back.",
          presetId: preset.id,
          taskId: task.id,
        }),
      );

      expect(result).toEqual({ threadId: "thr_delegated" });
      expect(harness.sdk.callsTo("threads.spawn")).toEqual([
        [
          expect.objectContaining({
            environment: { type: "project-default" },
            model: "claude-sonnet-5",
            origin: "plugin",
            originPluginId: "tasks",
            permissionMode: "full",
            projectId: "proj_bb",
            prompt: expect.stringContaining("Run the focused tests before reporting back."),
            providerId: "claude-code",
            reasoningLevel: "high",
            serviceTier,
            title: "TASK-1 · Implement delegation",
          }),
        ],
      ]);
      expect(harness.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({
        prompt: expect.stringContaining(
          "Report useful outcomes in the linked work thread: review readiness",
        ),
      });
      expect(store.tasks.listTaskThreads(task.id)).toEqual([
        expect.objectContaining({
          liveStatus: "starting",
          presetName: "Test worker",
          taskId: task.id,
          threadId: "thr_delegated",
          title: "TASK-1 · Implement delegation",
        }),
      ]);
      expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
      expect(
        bb.storage
          .database()
          .prepare("SELECT name FROM sqlite_master WHERE name = 'comments'")
          .all(),
      ).toEqual([]);
      expect(harness.realtimeSignals).toEqual([
        { channel: "threads:changed", payload: { taskId: task.id } },
        {
          channel: "tasks:changed",
          payload: { projectId: project.id, taskId: task.id },
        },
      ]);

      await harness.dispose();
    },
  );

  it("corrects the attached row when a delegated thread becomes active immediately", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () => Promise.try(() => makeThreadResponse({ id: "thr_fast", status: "active" })),
          spawn: () => Promise.resolve({ id: "thr_fast" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      linkedBbProjectId: "proj_bb",
      name: "Fast delegation",
      prefix: "FAST",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Transition during spawn",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      presetId: preset.id,
      taskId: task.id,
    });

    expect(harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_fast" }]]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        liveStatus: "working",
        threadId: "thr_fast",
      }),
    ]);

    await harness.dispose();
  });

  it("bounds delegated thread titles by display width", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.try(() => makeThreadResponse({ id: "thr_wide_title", status: "starting" })),
          spawn: () => Promise.resolve({ id: "thr_wide_title" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      linkedBbProjectId: "proj_bb",
      name: "Tasks plugin",
      prefix: "TASK",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "调".repeat(100),
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      presetId: preset.id,
      taskId: task.id,
    });

    const title = `TASK-1 · ${"调".repeat(55)}`;
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([[expect.objectContaining({ title })]]);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);

    await harness.dispose();
  });

  it("spawns a new worktree from the configured branch on the configured machine", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.try(() => makeThreadResponse({ id: "thr_worktree", status: "starting" })),
          spawn: () => Promise.resolve({ id: "thr_worktree" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      linkedBbProjectId: "proj_demo",
      name: "Worktree delegation",
      prefix: "WT",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use a fresh checkout",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      baseBranch: "release/next",
      environmentKind: "new-worktree",
      machineId: "host_remote",
    });

    await harness.callRpc("delegate", {
      presetId: preset.id,
      taskId: task.id,
    });

    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            hostId: "host_remote",
            type: "host",
            workspace: {
              baseBranch: { kind: "named", name: "release/next" },
              type: "managed-worktree",
            },
          },
        }),
      ],
    ]);
    expect(harness.sdk.callsTo("system.config")).toEqual([]);

    await harness.dispose();
  });

  it("resolves the default machine and default branch for a worktree preset", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        system: {
          config: () => Promise.resolve({ primaryHostId: "host_primary" }),
        },
        threads: {
          get: () =>
            Promise.try(() =>
              makeThreadResponse({
                id: "thr_default_worktree",
                status: "starting",
              }),
            ),
          spawn: () => Promise.resolve({ id: "thr_default_worktree" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      linkedBbProjectId: "proj_demo",
      name: "Default worktree target",
      prefix: "DWT",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use default worktree target",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
    });

    await harness.callRpc("delegate", {
      presetId: preset.id,
      taskId: task.id,
    });

    expect(harness.sdk.callsTo("system.config")).toEqual([[]]);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            hostId: "host_primary",
            type: "host",
            workspace: {
              baseBranch: { kind: "default" },
              type: "managed-worktree",
            },
          },
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("maps a rejected worktree target to a friendly typed delegation error", async () => {
    const spawnError = Object.assign(new Error("HTTP 404: Host not found"), {
      code: "host_not_found",
      status: 404,
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          spawn: () =>
            Promise.try(() => {
              throw spawnError;
            }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      linkedBbProjectId: "proj_demo",
      name: "Invalid target",
      prefix: "BAD",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Reject bad machine",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      baseBranch: "missing-branch",
      environmentKind: "new-worktree",
      machineId: "host_missing",
    });

    await expect(
      harness.callRpc("delegate", {
        presetId: preset.id,
        taskId: task.id,
      }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message: "Could not create a worktree on host_missing from missing-branch: Host not found",
    });

    await harness.dispose();
  });

  it("fails before spawning when the task project is not linked to bb", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { threads: { spawn: () => Promise.resolve({ id: "thr_never" }) } },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Unlinked",
      prefix: "UNL",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Cannot delegate yet",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await expect(
      harness.callRpc("delegate", { presetId: preset.id, taskId: task.id }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message: 'Task project "Unlinked" is not linked to a bb project',
    });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);

    await harness.dispose();
  });

  it("self-attaches an existing thread through taskThreadsAttach", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.try(() => ({
              id: "thr_existing",
              status: "active",
              title: "𠮷".repeat(100),
              titleFallback: null,
            })),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Manual",
      prefix: "MAN",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach current worker",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttach", {
        taskId: task.id,
        threadId: "thr_existing",
      }),
    ).resolves.toEqual({ threadId: "thr_existing" });
    expect(harness.sdk.callsTo("threads.get")).toEqual([[{ threadId: "thr_existing" }]]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        liveStatus: "working",
        presetName: "Attached",
        threadId: "thr_existing",
        title: "𠮷".repeat(60),
      }),
    ]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { projectId: project.id, taskId: task.id },
      },
    ]);

    await harness.dispose();
  });
});

describe("task thread detach", () => {
  it("removes a completed task link on explicit request without changing status or stopping threads", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) => ({
                id: threadId,
                status: threadId === "thr_dead" ? "error" : "idle",
                title: `Worker ${threadId}`,
                titleFallback: null,
              }),
              input,
            ),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Manual",
      prefix: "MAN",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Respawned work",
    });
    const otherTask = store.tasks.createTask({
      projectId: project.id,
      title: "Other work",
    });
    registerDelegation(bb, store);
    registerTasksApi(bb, store);

    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_dead",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_live",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: otherTask.id,
      threadId: "thr_dead",
    });
    expect(
      await harness.behavior.callRpc("updateTask", {
        status: "done",
        taskId: task.id,
      }),
    ).toMatchObject({ ok: true, task: { status: "done" } });
    const completedTask = store.tasks.getTask(task.id);
    const sdkCallsBeforeDetach = [...harness.inspection.sdk.calls];
    harness.realtimeSignals.length = 0;

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).resolves.toEqual({ threadId: "thr_dead" });

    expect(store.tasks.getTask(task.id)).toEqual(completedTask);
    expect(store.tasks.getTask(task.id)?.status).toBe("done");
    expect(harness.inspection.sdk.calls).toEqual(sdkCallsBeforeDetach);
    const linked = tasksRpcContract.getTasksForThread.output.parse(
      await harness.behavior.callRpc("getTasksForThread", { threadId: "thr_dead" }),
    );
    expect(linked.tasks.map((candidateTask) => candidateTask.id)).toEqual([otherTask.id]);

    expect(store.tasks.listTaskThreads(task.id).map((thread) => thread.threadId)).toEqual([
      "thr_live",
    ]);
    expect(store.tasks.listTaskThreads(otherTask.id).map((thread) => thread.threadId)).toEqual([
      "thr_dead",
    ]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { projectId: project.id, taskId: task.id },
      },
    ]);

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).rejects.toThrow(`Thread thr_dead is not attached to ${task.key}`);

    await harness.dispose();
  });
});

describe("delegation seed prompt", () => {
  it("keeps links in the ordinary attached-worker prompt", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    try {
      const { tasks } = createStore(bb);
      const project = tasks.createProject({ color: "blue", name: "Links", prefix: "LINK" });
      const task = tasks.createTask({ projectId: project.id, title: "Keep worker link" });
      const prompt = buildSeedPrompt({
        attachments: [],
        blockers: [],
        presetInstructions: "",
        project,
        subtasks: [],
        task,
      });
      const report = prompt.split("## Report-back contract\n\n")[1]?.split("\n\n## ")[0] ?? "";
      expectTaskLinkRules(report);
      expect(report).toContain("Your thread is already attached");
      expect(prompt).not.toContain("tasks_report");
      expect(prompt).not.toContain("Local attachment can still be pending");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each([false, true])("includes the reporting rules with subtasks=%s", async (withSubtasks) => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    try {
      const { tasks } = createStore(bb);
      const project = tasks.createProject({ color: "blue", name: "Reports", prefix: "RPT" });
      const task = tasks.createTask({ projectId: project.id, title: "Report work" });
      const subtasks = withSubtasks
        ? [tasks.createTask({ parentTaskId: task.id, projectId: project.id, title: "Child" })]
        : [];
      const prompt = buildSeedPrompt({
        attachments: [],
        blockers: [],
        extraInstructions: "Keep the request.",
        presetInstructions: "Keep the preset.",
        project,
        subtasks,
        task,
      });
      const report = prompt.split("## Report-back contract\n\n")[1]?.split("\n\n## ")[0] ?? "";
      expectReportingRules(report);
      expect(report).toContain(`bb tasks show ${task.key} --json`);
      expect(report).toContain("linked work thread");
      expect(report).toContain("already attached");
      expect(prompt).toContain("## Preset instructions\n\nKeep the preset.");
      expect(prompt).toContain("## Additional instructions\n\nKeep the request.");
    } finally {
      await harness.dispose();
    }
  });

  it("captures task context and the short report-back contract", () => {
    const project: Project = {
      color: "blue",
      createdAt: "2026-07-15T17:00:00.000Z",
      folderId: null,
      id: "01J00000000000000000000001",
      linkedBbProjectId: "proj_tasks",
      name: "Tasks plugin",
      nextTaskNumber: 4,
      prefix: "TASK",
    };
    const task: Task = {
      createdAt: "2026-07-15T17:01:00.000Z",
      createdByThreadId: null,
      description: "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
      dueDate: null,
      id: "01J00000000000000000000002",
      key: "TASK-1",
      number: 1,
      parentTaskId: null,
      position: 1024,
      priority: "high",
      projectId: project.id,
      status: "todo",
      title: "Delegate work",
      updatedAt: "2026-07-15T17:01:00.000Z",
    };
    const subtask: Task = {
      ...task,
      id: "01J00000000000000000000003",
      key: "TASK-2",
      number: 2,
      parentTaskId: task.id,
      status: "in_progress",
      title: "Add focused tests",
    };

    expect(
      buildSeedPrompt({
        attachments: [
          {
            fileName: "delegation-notes.md",
            id: "01J00000000000000000000006",
          },
        ],
        blockers: [
          { ...subtask, key: "TASK-3", status: "todo", title: "Design schema" },
          { ...subtask, key: "TASK-4", status: "done", title: "Pick library" },
        ],
        extraInstructions: "Run the backend gates.",
        presetInstructions: "Prefer focused changes.",
        project,
        subtasks: [subtask],
        task,
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - Linked bb project: proj_tasks

      ## Blocked by

      - TASK-3 · Design schema (todo)
      - TASK-4 · Pick library (done)

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb tasks attachment get 01J00000000000000000000006 --out <path>

      ## Report-back contract

      Work on TASK-1 within scope, acceptance criteria and project instructions. Your thread is already attached.
      Read current requirements/blockers: bb tasks show TASK-1 --json. Report read failures, not assumed state. Fetch relevant attachments. Wait for explicit approval if blockers are not done/canceled.
      Report useful outcomes in the linked work thread: review readiness, completion, failure, blockers or user decisions. State result, relevant checks including unrun/blocked checks, material limits and evidence links; distinguish reported/verified checks.
      Use in_review while review remains; done only after all gates. Keep task-to-thread links through all work changes. Detach only on explicit user request. Detaching does not stop the thread or change status. Links grant no ownership or reporting authority.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });
});
