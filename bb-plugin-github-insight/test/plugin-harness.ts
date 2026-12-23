import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PullRequestResult } from "../pr-status";
import type { GhFailure } from "../github/gh-failure";
import prHead from "./fixtures/pr-43-head.json";
import plugin from "../server";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

export type { PullRequestResult } from "../pr-status";
type AvailablePullRequest = Extract<PullRequestResult, { outcome: "available" }>;
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
type ThreadListItem = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type ProjectListItem = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>[number];
type SystemConfig = Awaited<ReturnType<BbPluginApi["sdk"]["system"]["config"]>>;
type ThreadOptions = { id: string; environmentId: string | null } & Parameters<
  typeof makeThreadResponse
>[0];
export interface HostCall {
  method: string;
  input: unknown;
}

export const linkedPr = function linkedPr(
  number: number,
  state: AvailablePullRequest["pullRequest"]["state"] = "open",
): AvailablePullRequest {
  return {
    outcome: "available",
    pullRequest: {
      attention: "checks_failed",
      autoMerge: false,
      baseRefName: "main",
      checks: {
        failedCount: 1,
        passedCount: 98,
        pendingCount: 0,
        state: "failing",
        totalCount: 108,
      },
      headRefName: "feature",
      inMergeQueue: null,
      mergeability: {
        mergeStateStatus: "BLOCKED",
        mergeable: "MERGEABLE",
        state: "blocked",
      },
      number,
      review: { reviewRequestCount: 1, state: "review_required" },
      state,
      title: "feat(*): add ootbDomainTypesIds constants",
      updatedAt: "2026-09-24T10:00:00Z",
      url: `https://github.com/collibra/frontend/pull/${number}`,
    },
  };
};

export const ok = function ok(data: unknown) {
  return { data, ok: true as const };
};

export const failed = function failed(failure: GhFailure) {
  return { failure, ok: false as const };
};

export const prHeadResponse = function prHeadResponse({
  oid = "def456",
  state = "OPEN",
  viewerDidAuthor = false,
}: { oid?: string; state?: "OPEN" | "CLOSED" | "MERGED"; viewerDidAuthor?: boolean } = {}) {
  const { pullRequest } = prHead.data.repository;
  return {
    data: {
      repository: { pullRequest: { ...pullRequest, headRefOid: oid, state, viewerDidAuthor } },
    },
  };
};

export const setup = async function setup(options: {
  threads: ThreadOptions[];
  pullRequests?: Record<string, PullRequestResult>;
  onRefreshPullRequest?: (environmentId: string) => void;
  host?: (call: HostCall) => unknown;
  projects?: (Pick<ProjectListItem, "id" | "kind" | "gitRemoteUrl" | "updatedAt"> &
    Partial<Pick<ProjectListItem, "name">>)[];
  primaryHostId?: string | null;
  spawn?: BbPluginApi["sdk"]["threads"]["spawn"];
  pluginMetadata?: Record<string, unknown>;
  kv?: Record<string, unknown>;
  environments?: Record<string, Partial<Environment>>;
  settings?: Record<string, string>;
}) {
  const threadResponse = (id: string) => {
    const thread = requireFixtureValue(options.threads.find((candidate) => candidate.id === id));
    return makeThreadResponse(thread);
  };
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: (call) => {
      if (options.host === undefined) {
        throw new Error("unexpected call");
      }
      return options.host(call);
    },
    pluginId: "github-insight",
    sdk: {
      environments: {
        get: ({ environmentId }) =>
          Promise.try(
            () => ({ hostId: "host-1", ...options.environments?.[environmentId] }) as Environment,
          ),
      },
      plugins: {
        callRpc: ({ pluginId, method, input, outputSchema }) =>
          Promise.try(() => {
            if (pluginId !== "bb--github-pr-status") {
              throw new Error(`Unexpected plugin RPC ${pluginId}.${method}`);
            }
            if (method === "refresh") {
              const { environmentId } = z.object({ environmentId: z.string() }).parse(input);
              options.onRefreshPullRequest?.(environmentId);
              return outputSchema.parse({ ok: true });
            }
            if (method !== "pullRequests") {
              throw new Error(`Unexpected plugin RPC ${pluginId}.${method}`);
            }
            const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
            return outputSchema.parse(
              Object.fromEntries(
                keys.map((environmentId) => [
                  environmentId,
                  options.pullRequests?.[environmentId] ?? { outcome: "absent" },
                ]),
              ),
            );
          }),
      },
      projects: {
        list: () => Promise.try(() => (options.projects ?? []) as ProjectListItem[]),
      },
      system: {
        config: () =>
          Promise.try(
            () =>
              ({
                primaryHostId:
                  options.primaryHostId === undefined ? "host-1" : options.primaryHostId,
              }) as SystemConfig,
          ),
      },
      threads: {
        archive: ({ threadId }) => Promise.try(() => threadResponse(threadId)),
        get: ({ threadId }) => Promise.try(() => threadResponse(threadId)),
        getPluginMetadata: ({ threadId }) =>
          Promise.try(
            () =>
              (options.pluginMetadata?.[threadId] ?? {}) as Awaited<
                ReturnType<BbPluginApi["sdk"]["threads"]["getPluginMetadata"]>
              >,
          ),
        list: (args) =>
          Promise.try(() => {
            const matched = options.threads
              .filter((thread) => args?.includeHidden === true || thread.visibility !== "hidden")
              .filter(
                (thread) =>
                  args?.originPluginId === undefined ||
                  thread.originPluginId === args.originPluginId,
              )
              .map(({ id }) => threadResponse(id) as unknown as ThreadListItem)
              .filter(
                (thread) =>
                  args?.archived === undefined || (thread.archivedAt !== null) === args.archived,
              );
            const offset = args?.offset ?? 0;
            const limit = args?.limit ?? matched.length;
            return matched.slice(offset, offset + limit);
          }),
        send: () => Promise.try(() => ({ delivery: "sent" as const, ok: true as const })),
        spawn:
          options.spawn ?? (() => Promise.try(() => makeThreadResponse({ id: "thr_spawned" }))),
        updatePluginMetadata: () => Promise.try(() => ({})),
      },
    },
    settings: options.settings,
  });
  await Array.fromAsync(Object.entries(options.kv ?? {}), async ([key, value]) => {
    await bb.storage.kv.set(key, value);
  });
  await plugin(bb);
  return Object.assign(harness, { kv: bb.storage.kv });
};
