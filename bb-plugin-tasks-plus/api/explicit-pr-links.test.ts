import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createStore } from ".";
import plugin from "../server";
import { tasksRpcContract } from "../shared/contract";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Array.fromAsync(disposers.splice(0).toReversed(), (dispose) => dispose());
});

const makePrSummaryResponse = function makePrSummaryResponse({
  number = 2169,
  owner = "koen-the-company",
  repo = "classspotter",
  state = "open" as "open" | "draft" | "merged" | "closed",
  title = "Cross-branch fix",
  refreshedAt = Date.now(),
  runningChecks = 0,
  passedChecks = 1,
  blockers = [] as string[],
} = {}) {
  return {
    kind: "ok" as const,
    summary: {
      blockers,
      checks: {
        cancelled: 0,
        failed: 0,
        failedNames: [],
        passed: passedChecks,
        running: runningChecks,
        skipped: 0,
        waiting: 0,
      },
      error: null,
      mergeQueue: null,
      pr: {
        number,
        state,
        url: `https://github.com/${owner}/${repo}/pull/${number}`,
      },
      reviewers: {
        approved: 1,
        changesRequested: 0,
        pending: 0,
        pendingNames: [],
      },
      updatedAt: new Date(refreshedAt).toISOString(),
      version: 1,
    },
    title,
  };
};

const setup = async function setup(
  options: {
    envPullRequests?: Record<string, unknown>;
    prInsights?: Record<string, unknown>;
    insightUnavailable?: "plugin_not_found" | "plugin_not_running";
  } = {},
) {
  const insightCalls: { method: string; input: unknown }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks-plus",
    sdk: {
      plugins: {
        callRpc: ({ pluginId, method, input, outputSchema }) =>
          Promise.try(() => {
            if (pluginId === "bb--github-pr-status" && method === "pullRequests") {
              const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
              const entries = keys.map((key) => [
                key,
                options.envPullRequests?.[key] ?? { outcome: "absent" },
              ]);
              return outputSchema.parse(Object.fromEntries(entries));
            }
            if (pluginId === "github-insight") {
              insightCalls.push({ input, method });
              if (options.insightUnavailable) {
                throw Object.assign(new Error(options.insightUnavailable), {
                  code: options.insightUnavailable,
                });
              }
              if (method === "getPrSummary") {
                const ref = z
                  .object({
                    fresh: z.boolean().optional(),
                    number: z.number(),
                    owner: z.string(),
                    repo: z.string(),
                  })
                  .parse(input);
                const key = `${ref.owner}/${ref.repo}#${ref.number}`;
                const result = options.prInsights?.[key] ?? { kind: "no_pr" };
                return outputSchema.parse(result);
              }
              if (method === "refresh") {
                return outputSchema.parse({ kind: "no_pr" });
              }
            }
            throw new Error(`Unexpected RPC ${pluginId}.${method}`);
          }),
        list: () =>
          Promise.resolve({
            plugins: options.insightUnavailable
              ? []
              : [{ enabled: true, id: "github-insight", status: "running" }],
          } as never),
      },
      threads: {
        get: ({ threadId }: { threadId: string }) =>
          Promise.resolve(
            makeThreadResponse({
              environmentId: threadId === "thr_no_env" ? null : `env_${threadId}`,
              id: threadId,
              status: "idle",
            }),
          ),
        getPluginMetadata: () => Promise.resolve({}),
      },
    },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "ClassSpotter",
    prefix: "CSP",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Cross-branch PR work",
  });
  store.tasks.upsertTaskThread({
    liveStatus: "idle",
    presetName: "Default",
    taskId: task.id,
    threadId: "thr_main",
    title: "Main thread on CSP-284",
  });
  return { bb, harness, insightCalls, project, store, task };
};

describe("explicit cross-branch PR links", () => {
  it("links, lists, resolves live status, and unlinks via CLI even when the thread environment is on another branch", async () => {
    const prKey = "koen-the-company/classspotter#2169";
    const f = await setup({
      envPullRequests: {
        env_thr_main: {
          outcome: "available",
          pullRequest: {
            number: 2100,
            state: "merged",
            title: "Old CSP-284 PR",
            updatedAt: "2026-12-01T10:00:00.000Z",
            url: "https://github.com/koen-the-company/classspotter/pull/2100",
          },
        },
      },
      prInsights: {
        [prKey]: makePrSummaryResponse({
          blockers: ["checks_running"],
          number: 2169,
          passedChecks: 0,
          runningChecks: 1,
          state: "open",
          title: "CSP-325 cross-branch fix",
        }),
      },
    });

    const linked = await f.harness.behavior.runCli([
      "pr",
      "link",
      f.task.key,
      "https://github.com/Koen-The-Company/ClassSpotter/pull/2169/",
      "--thread",
      "thr_main",
      "--json",
    ]);
    expect(linked.exitCode).toBe(0);
    expect(JSON.parse(linked.stdout).pullRequestLink).toMatchObject({
      number: 2169,
      owner: "koen-the-company",
      repo: "classspotter",
      taskId: f.task.id,
      threadId: "thr_main",
      url: "https://github.com/koen-the-company/classspotter/pull/2169",
    });

    expect(
      f.insightCalls.some(
        (call) =>
          call.method === "refresh" &&
          (call.input as { threadId?: string }).threadId === "thr_main",
      ),
    ).toBe(true);

    const listed = await f.harness.behavior.runCli(["pr", "list", f.task.key, "--json"]);
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout).pullRequestLinks).toHaveLength(1);

    const shown = await f.harness.behavior.runCli(["show", f.task.key, "--json"]);
    expect(shown.exitCode).toBe(0);
    const showData = JSON.parse(shown.stdout);
    expect(showData.pullRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          number: 2169,
          state: "open",
          threadIds: ["thr_main"],
          title: "CSP-325 cross-branch fix",
          url: "https://github.com/koen-the-company/classspotter/pull/2169",
        }),
        expect.objectContaining({
          number: 2100,
          state: "merged",
          threadIds: ["thr_main"],
        }),
      ]),
    );

    const workStatus = tasksRpcContract.listTaskWorkStatus.output.parse(
      await f.harness.behavior.callRpc("listTaskWorkStatus", { taskIds: [f.task.id] }),
    );
    const crossBranchPr = workStatus.byTaskId[f.task.id]?.pullRequests.items.find(
      (item) => item.number === 2169,
    );
    expect(crossBranchPr).toMatchObject({
      details: "available",
      number: 2169,
      state: "open",
      threadIds: ["thr_main"],
      title: "CSP-325 cross-branch fix",
    });
    expect(crossBranchPr?.rich?.checks.running).toBe(1);

    const unlinked = await f.harness.behavior.runCli([
      "pr",
      "unlink",
      f.task.key,
      "https://github.com/koen-the-company/classspotter/pull/2169",
      "--json",
    ]);
    expect(unlinked.exitCode).toBe(0);
    expect(JSON.parse(unlinked.stdout)).toMatchObject({
      removed: true,
      url: "https://github.com/koen-the-company/classspotter/pull/2169",
    });
    expect(f.store.tasks.listTaskPullRequestLinks(f.task.id)).toEqual([]);
  });

  it("rejects invalid PR URLs cleanly", async () => {
    const f = await setup();

    const result = await f.harness.behavior.runCli([
      "pr",
      "link",
      f.task.key,
      "https://example.com/not-a-pr",
      "--no-thread",
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "invalid_pull_request_url" },
      ok: false,
    });
  });

  it("still surfaces explicit cross-branch PR links when github-insight is unavailable", async () => {
    const f = await setup({ insightUnavailable: "plugin_not_found" });

    await f.harness.behavior.callRpc("linkTaskPullRequest", {
      taskId: f.task.id,
      threadId: null,
      url: "https://github.com/koen-the-company/vagelco/pull/273",
    });

    const prs = tasksRpcContract.listTaskPullRequests.output.parse(
      await f.harness.behavior.callRpc("listTaskPullRequests", { taskId: f.task.id }),
    );
    expect(prs.pullRequests).toEqual([
      expect.objectContaining({
        number: 273,
        state: "unknown",
        threadIds: [],
        url: "https://github.com/koen-the-company/vagelco/pull/273",
      }),
    ]);

    const status = tasksRpcContract.listTaskWorkStatus.output.parse(
      await f.harness.behavior.callRpc("listTaskWorkStatus", { taskIds: [f.task.id] }),
    );
    expect(status.byTaskId[f.task.id]?.pullRequests.items).toEqual([
      expect.objectContaining({
        details: "unavailable",
        detailsReason: "integration_absent",
        number: 273,
        state: "unknown",
        threadIds: [],
        url: "https://github.com/koen-the-company/vagelco/pull/273",
      }),
    ]);
  });

  it("blocks task completion when an explicit cross-branch PR is open and allows done once merged", async () => {
    const prKey = "koen-the-company/classspotter#2178";
    const insights: Record<string, unknown> = {
      [prKey]: makePrSummaryResponse({
        number: 2178,
        state: "open",
        title: "Open cross-branch PR",
      }),
    };
    const f = await setup({ prInsights: insights });

    await f.harness.behavior.callRpc("linkTaskPullRequest", {
      taskId: f.task.id,
      threadId: "thr_main",
      url: "https://github.com/koen-the-company/classspotter/pull/2178",
    });

    const blocked = await f.harness.behavior.callRpc("updateTask", {
      status: "done",
      taskId: f.task.id,
    });
    expect(blocked).toMatchObject({
      error: {
        code: "task_pr_open",
        message: expect.stringContaining("/pull/2178"),
      },
      ok: false,
    });
    expect(
      f.insightCalls.some(
        (call) =>
          call.method === "getPrSummary" && (call.input as { fresh?: boolean }).fresh === true,
      ),
    ).toBe(true);

    insights[prKey] = makePrSummaryResponse({
      number: 2178,
      state: "merged",
      title: "Open cross-branch PR",
    });
    const completed = await f.harness.behavior.callRpc("updateTask", {
      status: "done",
      taskId: f.task.id,
    });
    expect(completed).toMatchObject({ ok: true, task: { status: "done" } });
  });

  it("exposes direct and task-fallback links per thread via listThreadPullRequestLinks", async () => {
    const f = await setup();
    const secondTask = f.store.tasks.createTask({
      projectId: f.project.id,
      title: "Task-only PR link",
    });
    f.store.tasks.upsertTaskThread({
      liveStatus: "idle",
      presetName: "Default",
      taskId: secondTask.id,
      threadId: "thr_attached_only",
      title: "Attached thread",
    });

    await f.harness.behavior.callRpc("linkTaskPullRequest", {
      taskId: f.task.id,
      threadId: "thr_main",
      url: "https://github.com/koen-the-company/classspotter/pull/2169",
    });
    await f.harness.behavior.callRpc("linkTaskPullRequest", {
      taskId: secondTask.id,
      threadId: null,
      url: "https://github.com/koen-the-company/vagelco/pull/273",
    });

    const result = tasksRpcContract.listThreadPullRequestLinks.output.parse(
      await f.harness.behavior.callRpc("listThreadPullRequestLinks", {
        threadIds: ["thr_main", "thr_attached_only", "thr_other"],
      }),
    );
    expect(result).toEqual({
      byThreadId: {
        thr_attached_only: {
          direct: null,
          taskFallback: {
            number: 273,
            owner: "koen-the-company",
            repo: "vagelco",
            url: "https://github.com/koen-the-company/vagelco/pull/273",
          },
        },
        thr_main: {
          direct: {
            number: 2169,
            owner: "koen-the-company",
            repo: "classspotter",
            url: "https://github.com/koen-the-company/classspotter/pull/2169",
          },
          taskFallback: null,
        },
      },
    });
  });
});
