import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const pullRequestResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    pullRequest: z
      .object({
        number: z.number().int().positive(),
        state: z.enum(["open", "draft", "closed", "merged"]),
        title: z.string(),
        updatedAt: z.string(),
        url: z.string(),
      })
      .passthrough(),
  }),
  z.object({ outcome: z.literal("absent") }),
  z.object({ message: z.string(), outcome: z.literal("unavailable") }),
]);

const refreshResultSchema = z.object({ ok: z.literal(true) });

export type PullRequestResult = z.infer<typeof pullRequestResultSchema>;
export type PullRequestPlugins = Pick<BbPluginApi["sdk"]["plugins"], "callRpc">;

export const MAX_PULL_REQUEST_KEYS = 200;

export type PullRequestOutcome =
  | { ok: true; value: PullRequestResult }
  | { ok: false; error: unknown };

const missingResult = function missingResult(environmentId: string): PullRequestResult {
  return {
    message: `No pull request status returned for environment ${environmentId}`,
    outcome: "unavailable",
  };
};

const callPullRequestsRpc = function callPullRequestsRpc(
  plugins: PullRequestPlugins,
  keys: readonly string[],
): Promise<Record<string, PullRequestResult>> {
  return plugins.callRpc({
    input: { keys: [...keys] },
    method: "pullRequests",
    outputSchema: z.record(z.string(), pullRequestResultSchema),
    pluginId: "bb--github-pr-status",
  });
};

export const refreshPullRequest = async function refreshPullRequest(
  plugins: PullRequestPlugins,
  environmentId: string,
): Promise<void> {
  await plugins.callRpc({
    input: { environmentId },
    method: "refresh",
    outputSchema: refreshResultSchema,
    pluginId: "bb--github-pr-status",
  });
};

export const lookupPullRequest = async function lookupPullRequest(
  plugins: PullRequestPlugins,
  environmentId: string,
  options?: { forceRefresh?: boolean },
): Promise<PullRequestResult> {
  if (options?.forceRefresh === true) {
    await refreshPullRequest(plugins, environmentId).catch(() => {
      // Force-refresh failures fall back to the cached lookup below.
    });
  }
  const results = await callPullRequestsRpc(plugins, [environmentId]);
  return results[environmentId] ?? missingResult(environmentId);
};

export const lookupPullRequests = async function lookupPullRequests(
  plugins: PullRequestPlugins,
  environmentIds: readonly string[],
  options?: { forceRefresh?: boolean; maxBatchSize?: number },
): Promise<Map<string, PullRequestOutcome>> {
  const unique = [...new Set(environmentIds)];
  const resolved = new Map<string, PullRequestOutcome>();
  if (unique.length === 0) {
    return resolved;
  }
  if (options?.forceRefresh === true) {
    await Promise.all(
      unique.map((environmentId) =>
        refreshPullRequest(plugins, environmentId).catch(() => {
          // Force-refresh failures fall back to the batched lookup below.
        }),
      ),
    );
  }
  const maxBatchSize = options?.maxBatchSize ?? MAX_PULL_REQUEST_KEYS;
  const chunkSize = Math.max(1, Math.min(maxBatchSize, MAX_PULL_REQUEST_KEYS));
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += chunkSize) {
    chunks.push(unique.slice(index, index + chunkSize));
  }
  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const results = await callPullRequestsRpc(plugins, chunk);
        for (const environmentId of chunk) {
          resolved.set(environmentId, {
            ok: true,
            value: results[environmentId] ?? missingResult(environmentId),
          });
        }
      } catch (error) {
        for (const environmentId of chunk) {
          resolved.set(environmentId, { error, ok: false });
        }
      }
    }),
  );
  return resolved;
};
