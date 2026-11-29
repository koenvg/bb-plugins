import { fail as missingValue } from "node:assert/strict";
import type { PullRequestResult as Lookup } from "./pr-status.js";
import type { ZodType } from "zod";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from ".";
import plugin from "../server";
import { mockPrStatusRpc } from "../test-fixtures.js";

function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  {
    const runStep = async () => {
      await (disposers.pop() ?? missingValue("Expected disposers.pop()"))();
    };
    for await (const _ of (async function* () {
      while (disposers.length) {
        yield runStep();
      }
    })()) {
      continue;
    }
  }
});

function pullRequest(state: "open" | "draft" | "merged" | "closed") {
  return {
    outcome: "available",
    pullRequest: {
      attention: "none",
      autoMerge: false,
      baseRefName: "main",
      checks: { failedCount: 0, passedCount: 1, pendingCount: 0, state: "passing", totalCount: 1 },
      headRefName: "fix/completion",
      inMergeQueue: false,
      mergeability: { mergeStateStatus: null, mergeable: null, state: "mergeable" },
      number: 321,
      review: { reviewRequestCount: 0, state: "none" },
      state,
      title: "Completion guard",
      updatedAt: "2026-10-19T10:00:00.000Z",
      url: "https://github.com/acme/bb/pull/321",
    },
  } satisfies Lookup;
}

async function setup(lookup: Lookup = pullRequest("open")) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      plugins: { callRpc: mockPrStatusRpc(() => Promise.try(() => lookup)) },
      threads: {
        get: (input) =>
          Promise.try(
            ({ threadId }) =>
              makeThreadResponse({ archivedAt: 1, environmentId: "env_work", id: threadId }),
            input,
          ),
      },
    },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  const store = createStore(bb);
  const project = store.tasks.createProject({ color: "blue", name: "Completion", prefix: "CMP" });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Original",
  });
  const attach = (threadId: string) =>
    store.tasks.upsertTaskThread({
      liveStatus: "completed",
      presetName: "Attached",
      taskId: task.id,
      threadId,
      title: "Worker",
    });
  attach("thr_work");
  return { attach, harness, project, store, task };
}

const openError = {
  code: "task_pr_open",
  message:
    "CMP-1 has an open or draft pull request: https://github.com/acme/bb/pull/321. Use in_review until it is merged or closed.",
};

describe("task completion PR gate", () => {
  for (const method of ["updateTask", "boardMove"] as const) {
    it.each(["open", "draft"] as const)(
      `blocks %s PR completion through ${method} without writes`,
      async (state) => {
        const { harness, store, task, project } = await setup(pullRequest(state));
        const before = store.tasks.getTask(task.id);
        const signalsBefore = harness.inspection.realtimeSignals.length;
        const extra = method === "updateTask" ? { priority: "urgent", title: "Must not save" } : {};
        expect(
          await harness.behavior.callRpc(method, { status: "done", taskId: task.id, ...extra }),
        ).toEqual({
          error: openError,
          ok: false,
        });
        expect(store.tasks.getTask(task.id)).toEqual(before);
        expect(harness.inspection.realtimeSignals.slice(signalsBefore)).toEqual([]);
        expect(await harness.behavior.callRpc("sidebarSummary", null)).toEqual({
          projects: [{ activeAgentCount: 0, projectId: project.id, taskCount: 1 }],
        });
      },
    );

    it.each(["merged", "closed", "absent"] as const)(
      `allows %s PR completion through ${method}`,
      async (state) => {
        const { harness, store, task } = await setup(
          state === "absent" ? { outcome: "absent" } : pullRequest(state),
        );
        expect(
          await harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
        ).toMatchObject({
          ok: true,
          task: { id: task.id, status: "done" },
        });
        expect(store.tasks.getTask(task.id)?.status).toBe("done");
      },
    );

    it(`allows unavailable lookup through ${method} and permits in_review`, async () => {
      const { harness, store, task } = await setup({
        message: "GitHub offline",
        outcome: "unavailable",
      });
      expect(await harness.behavior.callRpc("listTaskPullRequests", { taskId: task.id })).toEqual({
        pullRequests: [],
        unavailableThreadIds: ["thr_work"],
      });
      expect(
        await harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
      ).toMatchObject({
        ok: true,
        task: { id: task.id, status: "done" },
      });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
      expect(
        await harness.behavior.callRpc(method, { status: "in_review", taskId: task.id }),
      ).toMatchObject({
        ok: true,
        task: { status: "in_review" },
      });
    });
  }

  describe("when the host cannot look up the PR", () => {
    it("completes an archived thread whose recorded PR is merged", async () => {
      const { harness, store, task } = await setup(environmentGone);
      recordPr(harness, { state: "merged" });
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expect(await harness.behavior.callRpc("listTaskPullRequests", { taskId: task.id })).toEqual({
        pullRequests: [
          {
            number: 321,
            state: "merged",
            threadIds: ["thr_work"],
            title: "",
            updatedAt: "2026-10-28T17:12:26.653Z",
            url: "https://github.com/acme/bb/pull/321",
          },
        ],
        unavailableThreadIds: [],
      });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    });

    it("completes an archived thread with a merged recorded PR when the lookup throws", async () => {
      const { harness, task } = await setup();
      recordPr(harness, { state: "merged" });
      harness.sdk.stub("plugins.callRpc", () =>
        Promise.try(() => {
          throw new Error("offline");
        }),
      );
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
    });

    it.each([
      ["open", { state: "open" }],
      ["closed", { state: "closed" }],
      ["merged but failed to refresh", { error: "GitHub offline", state: "merged" }],
      ["merged in an unknown packet version", { state: "merged", version: 2 }],
    ])("completes an archived thread whose recorded PR is %s", async (_name, packet) => {
      const { harness, store, task } = await setup(environmentGone);
      recordPr(harness, packet);
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    });

    it("completes an active thread even when its recorded PR is merged", async () => {
      const { harness, store, task } = await setup(environmentGone);
      recordPr(harness, { state: "merged" });
      harness.sdk.stub("threads.get", (input) =>
        Promise.try(
          ({ threadId }) =>
            makeThreadResponse({ archivedAt: null, environmentId: "env_work", id: threadId }),
          input,
        ),
      );
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    });

    it("completes an active thread that shares the environment of an archived one", async () => {
      const { harness, store, task, attach } = await setup(environmentGone);
      attach("thr_active");
      recordPr(harness, { state: "merged" });
      harness.sdk.stub("threads.get", (input) =>
        Promise.try(
          ({ threadId }) =>
            makeThreadResponse({
              archivedAt: threadId === "thr_active" ? null : 1,
              environmentId: "env_work",
              id: threadId,
            }),
          input,
        ),
      );
      expect(await harness.behavior.callRpc("listTaskPullRequests", { taskId: task.id })).toEqual({
        pullRequests: [expect.objectContaining({ state: "merged", threadIds: ["thr_work"] })],
        unavailableThreadIds: ["thr_active"],
      });
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    });

    it("completes an archived thread when its recorded PR cannot be read", async () => {
      const { harness, store, task } = await setup(environmentGone);
      harness.sdk.stub("threads.getPluginMetadata", () =>
        Promise.try(() => {
          throw new Error("offline");
        }),
      );
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({ ok: true, task: { status: "done" } });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    });

    const environmentGone = {
      message: "Environment is not ready",
      outcome: "unavailable",
    } as const;

    function recordPr(
      harness: Awaited<ReturnType<typeof setup>>["harness"],
      {
        state,
        error = null,
        version = 1,
      }: { state: string; error?: string | null; version?: number },
    ) {
      harness.sdk.stub("threads.getPluginMetadata", () =>
        Promise.try(() => ({
          prSummary: {
            blockers: [],
            checks: {
              cancelled: 0,
              failed: 0,
              failedNames: [],
              passed: 1,
              running: 0,
              skipped: 0,
              waiting: 0,
            },
            error,
            mergeQueue: null,
            pr: { number: 321, state, url: "https://github.com/acme/bb/pull/321" },
            reviewers: { approved: 1, changesRequested: 0, pending: 0, pendingNames: [] },
            updatedAt: "2026-10-28T17:12:26.653Z",
            version,
          },
        })),
      );
    }
  });

  it("rejects CLI done in text and JSON, without saving labels, blockers, or fields", async () => {
    const { harness, store, task, project } = await setup();
    const label = store.tasks.createLabel({ color: "blue", name: "Guard", projectId: project.id });
    const blocker = store.tasks.createTask({ projectId: project.id, title: "Blocker" });
    store.tasks.addTaskDependency(blocker.id, task.id);
    const before = store.tasks.getTask(task.id);
    await Array.fromAsync([false, true], async (json) => {
      const result = await harness.behavior.runCli([
        "update",
        task.key,
        "--status",
        "done",
        "--title",
        "Must not save",
        "--add-label",
        label.name,
        "--unblocked-by",
        blocker.key,
        ...(json ? ["--json"] : []),
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(openError.message);
      if (json) {
        expect(JSON.parse(result.stdout)).toEqual({ error: openError, ok: false });
      }
      expect(store.tasks.getTask(task.id)).toEqual(before);
      expect(store.tasks.listBlockers(task.id).map((t) => t.key)).toEqual([blocker.key]);
      expect(store.taskLabelIds([task.id]).get(task.id)).toEqual([]);
    });
    expect(
      await harness.behavior.runCli(["update", task.key, "--status", "in_review", "--json"]),
    ).toMatchObject({ exitCode: 0 });
  });

  it.each([false, true])(
    "allows CLI done with unavailable lookup and persists changes with JSON=%s",
    async (json) => {
      const { harness, store, task, project } = await setup({
        message: "GitHub offline",
        outcome: "unavailable",
      });
      const label = store.tasks.createLabel({
        color: "blue",
        name: "Guard",
        projectId: project.id,
      });
      const blocker = store.tasks.createTask({ projectId: project.id, title: "Blocker" });
      store.tasks.addTaskDependency(blocker.id, task.id);
      const result = await harness.behavior.runCli([
        "update",
        task.key,
        "--status",
        "done",
        "--title",
        "Saved",
        "--add-label",
        label.name,
        "--unblocked-by",
        blocker.key,
        ...(json ? ["--json"] : []),
      ]);
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      if (json) {
        expect(JSON.parse(result.stdout).task).toMatchObject({
          id: task.id,
          status: "done",
          title: "Saved",
        });
      } else {
        expect(result.stdout).toContain(task.key);
        expect(result.stdout).toContain("Saved");
      }
      expect(store.tasks.getTask(task.id)).toMatchObject({ status: "done", title: "Saved" });
      expect(store.tasks.listBlockers(task.id)).toEqual([]);
      expect(store.taskLabelIds([task.id]).get(task.id)).toEqual([label.id]);
    },
  );

  it("does not let a merged PR or failed second lookup hide another open PR", async () => {
    const { harness, task, attach } = await setup(pullRequest("merged"));
    attach("thr_open");
    attach("thr_failed");
    harness.sdk.stub("threads.get", (input) =>
      Promise.try(({ threadId }) => {
        if (threadId === "thr_failed") {
          throw new Error("offline");
        }
        return makeThreadResponse({
          environmentId: threadId === "thr_open" ? "env_open" : "env_work",
          id: threadId,
        });
      }, input),
    );
    harness.sdk.stub(
      "plugins.callRpc",
      mockPrStatusRpc((input) =>
        Promise.try(
          ({ environmentId }) =>
            environmentId === "env_open"
              ? {
                  ...pullRequest("open"),
                  pullRequest: {
                    ...pullRequest("open").pullRequest,
                    number: 322,
                    url: "https://github.com/acme/bb/pull/322",
                  },
                }
              : pullRequest("merged"),
          input,
        ),
      ),
    );
    expect(
      await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
    ).toMatchObject({
      error: { code: "task_pr_open", message: expect.stringContaining("/pull/322") },
      ok: false,
    });
  });

  it("rechecks after an open PR merges rather than using an earlier result", async () => {
    const { harness, store, task } = await setup();
    expect(
      await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
    ).toMatchObject({ ok: false });
    harness.sdk.stub(
      "plugins.callRpc",
      mockPrStatusRpc(() => Promise.try(() => pullRequest("merged"))),
    );
    expect(
      await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
    ).toMatchObject({
      ok: true,
      task: { status: "done" },
    });
    expect(store.tasks.getTask(task.id)?.status).toBe("done");
  });

  it.each(["thread", "environment", "missing thread"] as const)(
    "allows completion after a failed %s lookup",
    async (boundary) => {
      const { harness, store, task } = await setup();
      harness.sdk.stub(boundary === "environment" ? "plugins.callRpc" : "threads.get", () =>
        Promise.try(() => {
          throw new Error(boundary === "missing thread" ? "Thread not found: thr_work" : "offline");
        }),
      );
      expect(await harness.behavior.callRpc("listTaskPullRequests", { taskId: task.id })).toEqual({
        pullRequests: [],
        unavailableThreadIds: ["thr_work"],
      });
      expect(
        await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
      ).toMatchObject({
        ok: true,
        task: { id: task.id, status: "done" },
      });
      expect(store.tasks.getTask(task.id)?.status).toBe("done");
    },
  );

  it.each([
    ["missing environment key", {}],
    ["malformed PR", { env_work: { outcome: "available", pullRequest: { state: "unexpected" } } }],
  ])("allows completion for a %s in the PR status RPC", async (_name, response) => {
    const { harness, store, task } = await setup();
    harness.sdk.stub("plugins.callRpc", (input: { outputSchema: ZodType }) =>
      Promise.try(
        ({ outputSchema }: { outputSchema: ZodType }) => outputSchema.parse(response),
        input,
      ),
    );
    expect(
      await harness.behavior.callRpc("updateTask", { status: "done", taskId: task.id }),
    ).toMatchObject({ ok: true, task: { status: "done" } });
    expect(store.tasks.getTask(task.id)?.status).toBe("done");
  });

  it("allows unattached tasks and confirmed threads without environments", async () => {
    const { harness, store, task, project } = await setup();
    const unattached = store.tasks.createTask({ projectId: project.id, title: "Report only" });
    expect(
      await harness.behavior.callRpc("updateTask", { status: "done", taskId: unattached.id }),
    ).toMatchObject({
      ok: true,
      task: { status: "done" },
    });
    harness.sdk.stub("threads.get", (input) =>
      Promise.try(
        ({ threadId }) => makeThreadResponse({ environmentId: null, id: threadId }),
        input,
      ),
    );
    expect(
      await harness.behavior.callRpc("boardMove", { status: "done", taskId: task.id }),
    ).toMatchObject({
      ok: true,
      task: { status: "done" },
    });
  });

  it("does not query PRs for ordinary field edits or non-done status changes", async () => {
    const { harness, store, task } = await setup();
    const callsBefore = harness.sdk.calls.length;
    expect(
      await harness.behavior.callRpc("updateTask", {
        status: "in_progress",
        taskId: task.id,
        title: "Edited",
      }),
    ).toMatchObject({
      ok: true,
      task: { status: "in_progress", title: "Edited" },
    });
    expect(store.tasks.getTask(task.id)?.title).toBe("Edited");
    expect(harness.sdk.calls.slice(callsBefore)).toEqual([]);
  });

  for (const method of ["updateTask", "boardMove"] as const) {
    it.each(["attach", "detach"] as const)(
      `rejects a concurrent %s during ${method} completion`,
      async (change) => {
        const { harness, store, task } = await setup({ outcome: "absent" });
        const lookupStarted = deferred<undefined>();
        const lookup = deferred<Lookup>();
        harness.sdk.stub(
          "plugins.callRpc",
          mockPrStatusRpc((input) =>
            Promise.try(({ environmentId }) => {
              if (environmentId === "env_open") {
                return pullRequest("open");
              }
              lookupStarted.resolve(undefined);
              return lookup.promise;
            }, input),
          ),
        );
        harness.sdk.stub("threads.get", (input) =>
          Promise.try(
            ({ threadId }) =>
              makeThreadResponse({
                environmentId: threadId === "thr_new" ? "env_open" : "env_work",
                id: threadId,
              }),
            input,
          ),
        );
        const before = store.tasks.getTask(task.id);
        const pending = harness.behavior.callRpc(method, { status: "done", taskId: task.id });
        await lookupStarted.promise;
        if (change === "attach") {
          await harness.behavior.callRpc("taskThreadsAttach", {
            taskId: task.id,
            threadId: "thr_new",
          });
        } else {
          await harness.behavior.callRpc("taskThreadsDetach", {
            taskId: task.id,
            threadId: "thr_work",
          });
        }
        const signalsBeforeCommit = harness.inspection.realtimeSignals.length;
        lookup.resolve({ outcome: "absent" });
        expect(await pending).toEqual({
          error: {
            code: "task_pr_unavailable",
            message:
              "Attached threads changed while checking CMP-1. Retry completion or use in_review.",
          },
          ok: false,
        });
        expect(store.tasks.getTask(task.id)).toEqual(before);
        expect(harness.inspection.realtimeSignals.slice(signalsBeforeCommit)).toEqual([]);
        if (change === "attach") {
          expect(
            await harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
          ).toEqual({
            error: openError,
            ok: false,
          });
        } else {
          expect(
            await harness.behavior.callRpc(method, { status: "done", taskId: task.id }),
          ).toMatchObject({
            ok: true,
            task: { status: "done" },
          });
        }
      },
    );
  }
});
