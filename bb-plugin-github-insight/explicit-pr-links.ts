import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PullRequestRef } from "./core/pr-ref";

export const TASKS_PLUGIN_ID = "tasks-plus";
const LIVE_STATUSES = new Set(["running", "starting", "degraded"]);
const MAX_BATCH_SIZE = 500;
const AVAILABILITY_CACHE_MS = 30_000;

export interface ThreadExplicitPrLinks {
  direct: PullRequestRef | null;
  taskFallback: PullRequestRef | null;
}

const prRefSchema = z.object({
  number: z.number().int().positive(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  url: z.string().url(),
});

const responseSchema = z.object({
  byThreadId: z.record(
    z.string(),
    z.object({
      direct: prRefSchema.nullable(),
      taskFallback: prRefSchema.nullable(),
    }),
  ),
});

type PluginsSdk = Pick<BbPluginApi["sdk"]["plugins"], "callRpc" | "list">;

const isMissingPluginError = function isMissingPluginError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "plugin_not_found" || error.code === "plugin_not_running")
  );
};

export const createExplicitThreadPrLookup = function createExplicitThreadPrLookup({
  plugins,
  warn,
  pluginId = TASKS_PLUGIN_ID,
  now = Date.now,
}: {
  plugins: PluginsSdk;
  warn: (message: string) => void;
  pluginId?: string;
  now?: () => number;
}) {
  let cachedAvailable: { value: boolean; expiresAt: number } | null = null;

  const isTasksPluginAvailable = async function isTasksPluginAvailable(): Promise<boolean> {
    const currentTime = now();
    if (cachedAvailable !== null && currentTime < cachedAvailable.expiresAt) {
      return cachedAvailable.value;
    }
    try {
      const result = await plugins.list();
      const entry = result.plugins.find((plugin) => plugin.id === pluginId);
      const available = entry !== undefined && entry.enabled && LIVE_STATUSES.has(entry.status);
      cachedAvailable = { expiresAt: currentTime + AVAILABILITY_CACHE_MS, value: available };
      return available;
    } catch {
      cachedAvailable = { expiresAt: currentTime + AVAILABILITY_CACHE_MS, value: false };
      return false;
    }
  };

  return async function lookupExplicitThreadPrs(
    threadIds: readonly string[],
  ): Promise<Map<string, ThreadExplicitPrLinks>> {
    const unique = [...new Set(threadIds)];
    const resolved = new Map<string, ThreadExplicitPrLinks>();
    if (unique.length === 0) {
      return resolved;
    }
    if (!(await isTasksPluginAvailable())) {
      return resolved;
    }
    const chunks: string[][] = [];
    for (let offset = 0; offset < unique.length; offset += MAX_BATCH_SIZE) {
      chunks.push(unique.slice(offset, offset + MAX_BATCH_SIZE));
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const response = await plugins.callRpc({
            input: { threadIds: chunk },
            method: "listThreadPullRequestLinks",
            outputSchema: responseSchema,
            pluginId,
          });
          for (const [threadId, entry] of Object.entries(response.byThreadId)) {
            resolved.set(threadId, {
              direct: entry.direct
                ? {
                    number: entry.direct.number,
                    owner: entry.direct.owner,
                    repo: entry.direct.repo,
                  }
                : null,
              taskFallback: entry.taskFallback
                ? {
                    number: entry.taskFallback.number,
                    owner: entry.taskFallback.owner,
                    repo: entry.taskFallback.repo,
                  }
                : null,
            });
          }
        } catch (error) {
          if (isMissingPluginError(error)) {
            cachedAvailable = { expiresAt: now() + AVAILABILITY_CACHE_MS, value: false };
            return;
          }
          warn(
            `Explicit PR link lookup via ${pluginId} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }),
    );
    return resolved;
  };
};
