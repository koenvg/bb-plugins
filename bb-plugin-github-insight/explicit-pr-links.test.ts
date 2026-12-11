import { setTimeout as delay } from "node:timers/promises";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import plugin from "./server";
import { linkedPr, ok } from "./test/plugin-harness";
import overviewFixture from "./test/fixtures/pr-25337-overview-page-1.json";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Array.fromAsync(disposers.splice(0).toReversed(), (dispose) => dispose());
});

interface ExplicitThreadEntry {
  direct: { number: number; owner: string; repo: string; url: string } | null;
  taskFallback: { number: number; owner: string; repo: string; url: string } | null;
}

const makeOverviewForPr = function makeOverviewForPr(
  owner: string,
  repo: string,
  number: number,
  title: string,
) {
  const base = structuredClone(overviewFixture);
  base.data.repository.pullRequest.number = number;
  base.data.repository.pullRequest.title = title;
  base.data.repository.pullRequest.url = `https://github.com/${owner}/${repo}/pull/${number}`;
  const commit = base.data.repository.pullRequest.commits.nodes[0]?.commit;
  if (commit?.statusCheckRollup) {
    commit.statusCheckRollup.contexts.pageInfo.hasNextPage = false;
  }
  return base;
};

const setup = async function setup(options: {
  threads: { id: string; environmentId: string | null }[];
  envPullRequests?: Record<string, unknown>;
  explicitByThread: Record<string, ExplicitThreadEntry>;
  tasksPluginRunning?: boolean;
  onPullRequestsLookup?: () => Promise<void>;
  onExplicitLookup?: (threadIds: readonly string[]) => Promise<void>;
}) {
  const metadataWrites: { threadId: string; set?: Record<string, unknown>; remove?: string[] }[] =
    [];
  const fetchedPrs: { owner: string; repo: string; number: number }[] = [];
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ method, input }) => {
      if (method === "fetchOverviewPage") {
        const ref = z
          .object({ number: z.number(), owner: z.string(), repo: z.string() })
          .parse(input);
        fetchedPrs.push(ref);
        return ok(makeOverviewForPr(ref.owner, ref.repo, ref.number, `PR #${ref.number}`));
      }
      if (method === "fetchCheckRunDetails") {
        return ok({ data: { nodes: [] } });
      }
      if (method === "readRateLimitReset") {
        return { resetAt: null };
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    },
    pluginId: "github-insight",
    sdk: {
      environments: {
        get: ({ environmentId }) =>
          Promise.resolve({ hostId: "host-1", id: environmentId } as never),
      },
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          if (pluginId === "bb--github-pr-status" && method === "refresh") {
            return outputSchema.parse({ ok: true });
          }
          if (pluginId === "bb--github-pr-status" && method === "pullRequests") {
            await options.onPullRequestsLookup?.();
            const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
            return outputSchema.parse(
              Object.fromEntries(
                keys.map((key) => [key, options.envPullRequests?.[key] ?? { outcome: "absent" }]),
              ),
            );
          }
          if (pluginId === "tasks-plus" && method === "listThreadPullRequestLinks") {
            const { threadIds } = z.object({ threadIds: z.array(z.string()) }).parse(input);
            await options.onExplicitLookup?.(threadIds);
            const byThreadId: Record<string, ExplicitThreadEntry> = {};
            for (const threadId of threadIds) {
              const entry = options.explicitByThread[threadId];
              if (entry) {
                byThreadId[threadId] = entry;
              }
            }
            return outputSchema.parse({ byThreadId });
          }
          throw new Error(`Unexpected plugin RPC ${pluginId}.${method}`);
        },
        list: () =>
          Promise.resolve({
            plugins:
              options.tasksPluginRunning === false
                ? []
                : [{ enabled: true, id: "tasks-plus", status: "running" }],
          } as never),
      },
      system: {
        config: () => Promise.resolve({ primaryHostId: "host-primary" } as never),
      },
      threads: {
        get: ({ threadId }) => {
          const found = options.threads.find((t) => t.id === threadId);
          if (!found) {
            throw new Error(`Thread not found: ${threadId}`);
          }
          return Promise.resolve(
            makeThreadResponse({
              archivedAt: null,
              environmentId: found.environmentId,
              id: found.id,
            }),
          );
        },
        list: () =>
          Promise.resolve(
            options.threads.map((thread) =>
              makeThreadResponse({
                archivedAt: null,
                environmentId: thread.environmentId,
                id: thread.id,
              }),
            ),
          ),
        updatePluginMetadata: ({ threadId, set, remove }) => {
          metadataWrites.push({ remove, set, threadId });
          return Promise.resolve({});
        },
      },
    },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  return { fetchedPrs, harness, metadataWrites };
};

describe("cross-branch explicit PR links in github-insight", () => {
  it("resolves direct thread PR links over a different environment branch PR and writes prSummary", async () => {
    const { fetchedPrs, harness, metadataWrites } = await setup({
      envPullRequests: {
        env_csp284: linkedPr(2100, "merged"),
      },
      explicitByThread: {
        thr_9jhw: {
          direct: {
            number: 2169,
            owner: "koen-the-company",
            repo: "classspotter",
            url: "https://github.com/koen-the-company/classspotter/pull/2169",
          },
          taskFallback: null,
        },
      },
      threads: [{ environmentId: "env_csp284", id: "thr_9jhw" }],
    });

    const insight = await harness.behavior.callRpc("getInsight", { threadId: "thr_9jhw" });
    expect(insight).toMatchObject({
      insight: {
        pr: {
          number: 2169,
          title: "PR #2169",
          url: "https://github.com/koen-the-company/classspotter/pull/2169",
        },
      },
      kind: "ok",
    });
    expect(fetchedPrs).toEqual([{ number: 2169, owner: "koen-the-company", repo: "classspotter" }]);
    expect(metadataWrites).toContainEqual(
      expect.objectContaining({
        set: {
          prSummary: expect.objectContaining({
            pr: expect.objectContaining({
              number: 2169,
              url: "https://github.com/koen-the-company/classspotter/pull/2169",
            }),
            version: 1,
          }),
        },
        threadId: "thr_9jhw",
      }),
    );
  });

  it("uses taskFallback when the environment has no PR without overriding a thread that has its own branch PR", async () => {
    const { harness } = await setup({
      envPullRequests: {
        env_absent: { outcome: "absent" },
        env_has_pr: linkedPr(300, "open"),
      },
      explicitByThread: {
        thr_absent: {
          direct: null,
          taskFallback: {
            number: 273,
            owner: "koen-the-company",
            repo: "vagelco-visuals",
            url: "https://github.com/koen-the-company/vagelco-visuals/pull/273",
          },
        },
        thr_has_pr: {
          direct: null,
          taskFallback: {
            number: 273,
            owner: "koen-the-company",
            repo: "vagelco-visuals",
            url: "https://github.com/koen-the-company/vagelco-visuals/pull/273",
          },
        },
        thr_no_env: {
          direct: null,
          taskFallback: {
            number: 273,
            owner: "koen-the-company",
            repo: "vagelco-visuals",
            url: "https://github.com/koen-the-company/vagelco-visuals/pull/273",
          },
        },
      },
      threads: [
        { environmentId: "env_absent", id: "thr_absent" },
        { environmentId: "env_has_pr", id: "thr_has_pr" },
        { environmentId: null, id: "thr_no_env" },
      ],
    });

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_absent" })).toMatchObject({
      insight: { pr: { number: 273 } },
      kind: "ok",
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_no_env" })).toMatchObject({
      insight: { pr: { number: 273 } },
      kind: "ok",
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_has_pr" })).toMatchObject({
      insight: { pr: { number: 300 } },
      kind: "ok",
    });
  });

  it("populates prSummary during background polling and clears it after unlinking", async () => {
    const explicitByThread: Record<string, ExplicitThreadEntry> = {
      thr_poll: {
        direct: {
          number: 2178,
          owner: "koen-the-company",
          repo: "classspotter",
          url: "https://github.com/koen-the-company/classspotter/pull/2178",
        },
        taskFallback: null,
      },
    };
    const { harness, metadataWrites } = await setup({
      envPullRequests: { env_poll: { outcome: "absent" } },
      explicitByThread,
      threads: [{ environmentId: "env_poll", id: "thr_poll" }],
    });

    const poller = harness.behavior.runService("pr-poller");
    await delay(25);
    poller.controller.abort();
    await poller.done;

    expect(metadataWrites).toContainEqual(
      expect.objectContaining({
        set: {
          prSummary: expect.objectContaining({
            pr: expect.objectContaining({ number: 2178 }),
          }),
        },
        threadId: "thr_poll",
      }),
    );

    delete explicitByThread.thr_poll;
    const pollerAfterUnlink = harness.behavior.runService("pr-poller");
    await delay(25);
    pollerAfterUnlink.controller.abort();
    await pollerAfterUnlink.done;

    expect(metadataWrites).toContainEqual(
      expect.objectContaining({
        remove: ["prSummary"],
        threadId: "thr_poll",
      }),
    );
  });

  it("skips tasks-plus RPC cleanly when tasks-plus is not installed", async () => {
    const { harness } = await setup({
      envPullRequests: { env_1: { outcome: "absent" } },
      explicitByThread: {
        thr_1: {
          direct: {
            number: 2169,
            owner: "koen-the-company",
            repo: "classspotter",
            url: "https://github.com/koen-the-company/classspotter/pull/2169",
          },
          taskFallback: null,
        },
      },
      tasksPluginRunning: false,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
      kind: "no_pr",
    });
    expect(
      harness.sdk
        .callsTo("plugins.callRpc")
        .some((call) => (call[0] as { pluginId?: string })?.pluginId === "tasks-plus"),
    ).toBe(false);
  });

  it("returns canonical PR summary and title through getPrSummary RPC", async () => {
    const { fetchedPrs, harness } = await setup({
      explicitByThread: {},
      threads: [],
    });

    const first = await harness.behavior.callRpc("getPrSummary", {
      number: 2169,
      owner: "koen-the-company",
      repo: "classspotter",
    });
    expect(first).toMatchObject({
      kind: "ok",
      summary: {
        pr: {
          number: 2169,
          url: "https://github.com/koen-the-company/classspotter/pull/2169",
        },
        version: 1,
      },
      title: "PR #2169",
    });
    expect(fetchedPrs).toHaveLength(1);

    const fresh = await harness.behavior.callRpc("getPrSummary", {
      fresh: true,
      number: 2169,
      owner: "koen-the-company",
      repo: "classspotter",
    });
    expect(fresh).toMatchObject({ kind: "ok", title: "PR #2169" });
    expect(fetchedPrs).toHaveLength(2);
  });

  it("does not overwrite a sibling thread sharing an environment when one thread has a direct PR link on idle", async () => {
    const envGate = Promise.withResolvers<undefined>();
    const explicitGate = Promise.withResolvers<undefined>();
    const { harness, metadataWrites } = await setup({
      envPullRequests: {
        env_shared: linkedPr(2100, "open"),
      },
      explicitByThread: {
        thr_direct: {
          direct: {
            number: 2169,
            owner: "koen-the-company",
            repo: "classspotter",
            url: "https://github.com/koen-the-company/classspotter/pull/2169",
          },
          taskFallback: null,
        },
      },
      onExplicitLookup: async (threadIds) => {
        if (threadIds.includes("thr_direct")) {
          await explicitGate.promise;
        }
      },
      onPullRequestsLookup: async () => {
        await envGate.promise;
      },
      threads: [
        { environmentId: "env_shared", id: "thr_direct" },
        { environmentId: "env_shared", id: "thr_branch" },
      ],
    });

    const emitIdle = (threadId: string) =>
      harness.behavior.emitThreadEvent("thread.idle", {
        lastAssistantText: null,
        thread: makeThreadResponse({
          archivedAt: null,
          environmentId: "env_shared",
          id: threadId,
          status: "idle",
        }),
      });

    await Promise.all([emitIdle("thr_direct"), emitIdle("thr_branch")]);
    explicitGate.resolve(undefined);
    envGate.resolve(undefined);
    await delay(25);

    const writtenNumbersFor = (threadId: string) =>
      metadataWrites
        .filter((write) => write.threadId === threadId && write.set?.prSummary)
        .map((write) => (write.set?.prSummary as { pr?: { number?: number } })?.pr?.number);

    expect(writtenNumbersFor("thr_direct")).toEqual([2169]);
    expect(writtenNumbersFor("thr_branch")).toEqual([2100]);
  });

  it("keeps taskFallback scoped to the linked thread when two threads share an environment with no branch PR on idle", async () => {
    vi.useFakeTimers();
    const { harness, metadataWrites } = await setup({
      envPullRequests: {
        env_shared: { outcome: "absent" },
      },
      explicitByThread: {
        thr_task: {
          direct: null,
          taskFallback: {
            number: 273,
            owner: "koen-the-company",
            repo: "vagelco-visuals",
            url: "https://github.com/koen-the-company/vagelco-visuals/pull/273",
          },
        },
      },
      threads: [
        { environmentId: "env_shared", id: "thr_task" },
        { environmentId: "env_shared", id: "thr_plain" },
      ],
    });

    const emitIdle = (threadId: string) =>
      harness.behavior.emitThreadEvent("thread.idle", {
        lastAssistantText: null,
        thread: makeThreadResponse({
          archivedAt: null,
          environmentId: "env_shared",
          id: threadId,
          status: "idle",
        }),
      });

    await emitIdle("thr_task");
    await vi.advanceTimersByTimeAsync(2000);
    await emitIdle("thr_plain");
    await vi.advanceTimersByTimeAsync(8000);

    const writtenNumbersFor = (threadId: string) =>
      metadataWrites
        .filter((write) => write.threadId === threadId && write.set?.prSummary)
        .map((write) => (write.set?.prSummary as { pr?: { number?: number } })?.pr?.number);

    expect(writtenNumbersFor("thr_task")).toEqual([273]);
    expect(writtenNumbersFor("thr_plain")).toEqual([]);
  });
});
