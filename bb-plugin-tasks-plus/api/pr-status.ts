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
export type PullRequestPlugins = Pick<BbPluginApi["sdk"]["plugins"], "callRpc">;

const MINUTE = 60_000;
export const MAX_PULL_REQUEST_KEYS = 200;
export const PR_LOOKUP_SHARE_MS = 30_000;
export const PR_STATUS_TTL_MS = {
  absent: MINUTE,
  closed: 15 * MINUTE,
  draft: 30_000,
  merged: 60 * MINUTE,
  open: 30_000,
} as const;

export interface LookupPullRequestOptions {
  fresh?: boolean;
}

export interface PrStatusLookup {
  dispose: () => void;
  lookup: (environmentId: string, options?: LookupPullRequestOptions) => Promise<PullRequestResult>;
  lookupMany: (
    environmentIds: readonly string[],
    options?: LookupPullRequestOptions,
  ) => Promise<Map<string, PullRequestResult>>;
}

const DISPOSED_RESULT: PullRequestResult = {
  message: "Pull request status lookup disposed",
  outcome: "unavailable",
};

const missingResult = function missingResult(environmentId: string): PullRequestResult {
  return {
    message: `No pull request status returned for environment ${environmentId}`,
    outcome: "unavailable",
  };
};

const errorResult = function errorResult(error: unknown): PullRequestResult {
  return {
    message: error instanceof Error ? error.message : String(error),
    outcome: "unavailable",
  };
};

const ttlForResult = function ttlForResult(result: PullRequestResult): number | null {
  if (result.outcome === "absent") {
    return PR_STATUS_TTL_MS.absent;
  }
  if (result.outcome === "available") {
    return PR_STATUS_TTL_MS[result.pullRequest.state];
  }
  return null;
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

export const lookupPullRequest = async function lookupPullRequest(
  plugins: PullRequestPlugins,
  environmentId: string,
): Promise<PullRequestResult> {
  const results = await callPullRequestsRpc(plugins, [environmentId]);
  return results[environmentId] ?? missingResult(environmentId);
};

export const lookupPullRequests = async function lookupPullRequests(
  plugins: PullRequestPlugins,
  environmentIds: readonly string[],
  maxBatchSize = MAX_PULL_REQUEST_KEYS,
): Promise<Map<string, PullRequestResult>> {
  const unique = [...new Set(environmentIds)];
  const resolved = new Map<string, PullRequestResult>();
  if (unique.length === 0) {
    return resolved;
  }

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
          resolved.set(environmentId, results[environmentId] ?? missingResult(environmentId));
        }
      } catch (error) {
        const failed = errorResult(error);
        for (const environmentId of chunk) {
          resolved.set(environmentId, failed);
        }
      }
    }),
  );

  return resolved;
};

interface CachedLookup {
  expiresAt: number;
  result: PullRequestResult;
}

interface RunningLookup {
  done: Promise<PullRequestResult>;
  release: () => void;
  released: Promise<undefined>;
  timer: ReturnType<typeof setTimeout>;
}

export const createPrStatusLookup = function createPrStatusLookup(
  plugins: PullRequestPlugins,
  options?: { maxBatchSize?: number; now?: () => number },
): PrStatusLookup {
  const now = options?.now ?? Date.now;
  const maxBatchSize = options?.maxBatchSize ?? MAX_PULL_REQUEST_KEYS;
  const cached = new Map<string, CachedLookup>();
  const running = new Map<string, RunningLookup>();
  let disposed = false;

  const storeResult = function storeResult(
    environmentId: string,
    result: PullRequestResult,
  ): PullRequestResult {
    if (disposed) {
      return result;
    }
    const ttl = ttlForResult(result);
    if (ttl === null) {
      cached.delete(environmentId);
    } else {
      cached.set(environmentId, { expiresAt: now() + ttl, result });
    }
    return result;
  };

  const fetchBatch = function fetchBatch(
    environmentIds: readonly string[],
  ): Map<string, Promise<PullRequestResult>> {
    const batchPromise = lookupPullRequests(plugins, environmentIds, maxBatchSize);
    const promises = new Map<string, Promise<PullRequestResult>>();
    for (const environmentId of environmentIds) {
      const { promise: released, resolve } = Promise.withResolvers<undefined>();
      const release = () => {
        resolve(undefined);
      };
      const forgetRunning = () => {
        if (running.get(environmentId)?.released === released) {
          running.delete(environmentId);
        }
        release();
      };
      const timer = setTimeout(forgetRunning, PR_LOOKUP_SHARE_MS);
      timer.unref?.();
      const forget = () => {
        clearTimeout(timer);
        forgetRunning();
      };
      const done = batchPromise
        .then((results) =>
          storeResult(environmentId, results.get(environmentId) ?? missingResult(environmentId)),
        )
        .finally(forget);
      const entry: RunningLookup = { done, release, released, timer };
      running.set(environmentId, entry);
      promises.set(environmentId, done);
    }
    return promises;
  };

  const lookupMany = async function lookupMany(
    environmentIds: readonly string[],
    lookupOptions?: LookupPullRequestOptions,
  ): Promise<Map<string, PullRequestResult>> {
    const unique = [...new Set(environmentIds)];
    if (unique.length === 0) {
      return new Map();
    }
    if (disposed) {
      return new Map(unique.map((environmentId) => [environmentId, DISPOSED_RESULT]));
    }

    if (lookupOptions?.fresh === true) {
      await Promise.all(unique.map((environmentId) => running.get(environmentId)?.released));
      if (disposed) {
        return new Map(unique.map((environmentId) => [environmentId, DISPOSED_RESULT]));
      }
      const promises = new Map<string, Promise<PullRequestResult>>();
      const toFetch: string[] = [];
      for (const environmentId of unique) {
        const existing = running.get(environmentId);
        if (existing === undefined) {
          toFetch.push(environmentId);
        } else {
          promises.set(environmentId, existing.done);
        }
      }
      if (toFetch.length > 0) {
        for (const [environmentId, promise] of fetchBatch(toFetch)) {
          promises.set(environmentId, promise);
        }
      }
      const entries = await Promise.all(
        [...promises].map(
          async ([environmentId, promise]) => [environmentId, await promise] as const,
        ),
      );
      return new Map(entries);
    }

    const promises = new Map<string, Promise<PullRequestResult>>();
    const toFetch: string[] = [];
    for (const environmentId of unique) {
      const known = cached.get(environmentId);
      if (known !== undefined && now() < known.expiresAt) {
        promises.set(environmentId, Promise.resolve(known.result));
        continue;
      }
      const existing = running.get(environmentId);
      if (existing !== undefined) {
        promises.set(environmentId, existing.done);
        continue;
      }
      toFetch.push(environmentId);
    }

    if (toFetch.length > 0) {
      for (const [environmentId, promise] of fetchBatch(toFetch)) {
        promises.set(environmentId, promise);
      }
    }

    const entries = await Promise.all(
      [...promises].map(
        async ([environmentId, promise]) => [environmentId, await promise] as const,
      ),
    );
    return new Map(entries);
  };

  const lookup = async function lookup(
    environmentId: string,
    lookupOptions?: LookupPullRequestOptions,
  ): Promise<PullRequestResult> {
    const results = await lookupMany([environmentId], lookupOptions);
    return results.get(environmentId) ?? missingResult(environmentId);
  };

  const dispose = function dispose(): void {
    disposed = true;
    cached.clear();
    for (const entry of running.values()) {
      clearTimeout(entry.timer);
      entry.release();
    }
    running.clear();
  };

  return { dispose, lookup, lookupMany };
};
