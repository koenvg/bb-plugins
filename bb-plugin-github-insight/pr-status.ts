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

type PluginRpcClient = Pick<BbPluginApi["sdk"]["plugins"], "callRpc">;

export type PullRequestResult = z.infer<typeof pullRequestResultSchema>;

export const refreshPullRequest = async function refreshPullRequest(
  plugins: PluginRpcClient,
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
  plugins: PluginRpcClient,
  environmentId: string,
  options?: { forceRefresh?: boolean },
): Promise<PullRequestResult> {
  if (options?.forceRefresh === true) {
    await refreshPullRequest(plugins, environmentId).catch(() => undefined);
  }
  const results = await plugins.callRpc({
    input: { keys: [environmentId] },
    method: "pullRequests",
    outputSchema: z.record(z.string(), pullRequestResultSchema),
    pluginId: "bb--github-pr-status",
  });
  return (
    results[environmentId] ?? {
      message: `No pull request status returned for environment ${environmentId}`,
      outcome: "unavailable",
    }
  );
};
