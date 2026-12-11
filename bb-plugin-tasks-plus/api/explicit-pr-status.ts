import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { canonicalPrIdentity } from "./work-status-pr-identity.js";
import type { PrObservation } from "./work-status-pr.js";
import { normalizeRichMetadata } from "./work-status-rich.js";
import type { RichObservation, RichReason } from "./work-status-rich.js";

export type ExplicitPrPlugins = Pick<BbPluginApi["sdk"]["plugins"], "callRpc">;

export interface ExplicitPrRef {
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface ExplicitPrLookupResult {
  host: PrObservation;
  rich: RichObservation;
}

const prSummaryRpcResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({
    kind: z.literal("ok"),
    summary: z.record(z.string(), z.unknown()),
    title: z.string(),
  }),
]);

const refreshRpcResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({ kind: z.literal("ok") }).passthrough(),
]);

const reasonFromRpcError = function reasonFromRpcError(error: unknown): RichReason {
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "plugin_not_found") {
      return "integration_absent";
    }
    if (error.code === "plugin_not_running") {
      return "integration_disabled";
    }
  }
  return "refresh_failed";
};

export const lookupExplicitPullRequest = async function lookupExplicitPullRequest(
  plugins: ExplicitPrPlugins | undefined,
  ref: ExplicitPrRef,
  options?: { fresh?: boolean },
): Promise<ExplicitPrLookupResult> {
  if (!plugins) {
    return {
      host: { outcome: "unavailable" },
      rich: { reason: "integration_absent" },
    };
  }
  try {
    const response = await plugins.callRpc({
      input: {
        ...(options?.fresh === true ? { fresh: true } : {}),
        number: ref.number,
        owner: ref.owner,
        repo: ref.repo,
      },
      method: "getPrSummary",
      outputSchema: prSummaryRpcResultSchema,
      pluginId: "github-insight",
    });
    if (response.kind !== "ok") {
      return {
        host: { outcome: "unavailable" },
        rich: { reason: "refresh_failed" },
      };
    }
    const rich = normalizeRichMetadata({ prSummary: response.summary });
    const { identity } = rich;
    const canonicalUrl = identity ? canonicalPrIdentity(identity.url, identity.number) : null;
    if (!identity || !canonicalUrl || canonicalUrl !== ref.url) {
      return {
        host: { outcome: "unavailable" },
        rich: { reason: "identity_mismatch" },
      };
    }
    const updatedAt =
      rich.time !== undefined && Number.isFinite(rich.time)
        ? new Date(rich.time).toISOString()
        : "";
    return {
      host: {
        outcome: "found",
        pullRequest: {
          number: identity.number,
          state: identity.state,
          title: response.title,
          updatedAt,
          url: canonicalUrl,
        },
      },
      rich,
    };
  } catch (error) {
    return {
      host: { outcome: "unavailable" },
      rich: { reason: reasonFromRpcError(error) },
    };
  }
};

export const notifyInsightRefreshForThreads = function notifyInsightRefreshForThreads(
  plugins: ExplicitPrPlugins | undefined,
  threadIds: readonly string[],
): void {
  if (!plugins) {
    return;
  }
  for (const threadId of new Set(threadIds)) {
    void plugins
      .callRpc({
        input: { threadId },
        method: "refresh",
        outputSchema: refreshRpcResultSchema,
        pluginId: "github-insight",
      })
      .catch(() => null);
  }
};
