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

export type PullRequestResult = z.infer<typeof pullRequestResultSchema>;

export const lookupPullRequest = async function lookupPullRequest(
  plugins: Pick<BbPluginApi["sdk"]["plugins"], "callRpc">,
  environmentId: string,
): Promise<PullRequestResult> {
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
