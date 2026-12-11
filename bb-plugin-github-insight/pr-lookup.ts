import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parsePullRequestUrl, prKey } from "./core/pr-ref";
import type { PullRequestRef } from "./core/pr-ref";
import { isRateLimitMessage, RATE_LIMITED_TEXT } from "./github/gh-failure";
import type { RateLimitPause } from "./github/rate-limit-pause";
import type { ThreadExplicitPrLinks } from "./explicit-pr-links";
import { lookupPullRequests } from "./pr-status";
import type { PullRequestOutcome, PullRequestResult } from "./pr-status";

export interface PrTarget {
  ref: PullRequestRef;
  hostId: string;
  openOnBb: boolean;
}

export interface ThreadLookupInput {
  id: string;
  environmentId: string | null;
}

export type PrResolution =
  | { kind: "no_pr"; noGitRemote?: true }
  | { kind: "error"; message: string }
  | { kind: "pr"; target: PrTarget; closedOnBb?: true; explicit?: true };

export interface LookupOptions {
  forceRefresh?: boolean;
  fresh?: boolean;
  recheckNoPr?: boolean;
  recheckSettled?: boolean;
}

export const RECHECK_NO_PR: LookupOptions = { recheckNoPr: true };

type LinkedPrState = "open" | "draft" | "closed" | "merged";

const MINUTE = 60_000;
// A lookup through a disconnected host can hang; stop sharing its promise after this window.
export const LOOKUP_SHARE_MS = 30_000;
const NO_PR_TTL_MS = 5 * MINUTE;
const PR_TTL_MS: Record<LinkedPrState, number> = {
  closed: 15 * MINUTE,
  draft: MINUTE,
  merged: 60 * MINUTE,
  open: MINUTE,
};

const RATE_LIMITED: PrResolution = { kind: "error", message: RATE_LIMITED_TEXT };

const shouldRecheckClosedPr = function shouldRecheckClosedPr(
  previous: PrResolution | undefined,
  ref: PullRequestRef,
  state: LinkedPrState,
  forceRefresh: boolean,
): boolean {
  if (state !== "closed") {
    return false;
  }
  if (previous?.kind === "pr") {
    return previous.target.openOnBb || (forceRefresh && prKey(previous.target.ref) !== prKey(ref));
  }
  return forceRefresh;
};

const unwrapOutcome = function unwrapOutcome(
  environmentId: string,
  outcome: PullRequestOutcome | undefined,
): Promise<PullRequestResult> {
  if (outcome === undefined) {
    return Promise.resolve({
      message: `No pull request status returned for environment ${environmentId}`,
      outcome: "unavailable",
    });
  }
  return outcome.ok ? Promise.resolve(outcome.value) : Promise.reject(outcome.error);
};

interface StoredLookup {
  expiresAt: number;
  resolution: PrResolution;
}

export interface PrLookupDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads" | "environments" | "plugins">;
  pause: RateLimitPause;
  readRateLimitReset: (hostId: string) => Promise<number | null>;
  primaryHostId: () => Promise<string | null>;
  lookupExplicitThreadPrs: (
    threadIds: readonly string[],
  ) => Promise<Map<string, ThreadExplicitPrLinks>>;
}

export const createPrLookup = function createPrLookup({
  sdk,
  pause,
  readRateLimitReset,
  primaryHostId,
  lookupExplicitThreadPrs,
}: PrLookupDeps) {
  const stored = new Map<string, StoredLookup>();
  const running = new Map<string, { done: Promise<PrResolution>; released: Promise<void> }>();

  const store = function store(
    environmentId: string,
    resolution: PrResolution,
    ttlMs: number,
  ): PrResolution {
    stored.set(environmentId, {
      expiresAt: Date.now() + ttlMs,
      resolution,
    });
    return resolution;
  };

  const pauseForRateLimit = async function pauseForRateLimit(hostId: string): Promise<void> {
    const resetAt = await readRateLimitReset(hostId).catch(() => null);
    pause.pauseUntilReset(resetAt);
  };

  const settleLinked = async function settleLinked(
    environmentId: string,
    linked: PullRequestResult,
    environment: Awaited<ReturnType<typeof sdk.environments.get>>,
    options: { allowClosedRecheck: boolean; forceRefresh: boolean; previous?: PrResolution },
  ): Promise<PrResolution> {
    if (linked.outcome === "absent") {
      return store(environmentId, { kind: "no_pr" }, NO_PR_TTL_MS);
    }
    if (linked.outcome === "unavailable") {
      if (linked.message.includes("no git remotes found")) {
        return store(environmentId, { kind: "no_pr", noGitRemote: true }, NO_PR_TTL_MS);
      }
      if (isRateLimitMessage(linked.message)) {
        await pauseForRateLimit(environment.hostId);
        const known = stored.get(environmentId)?.resolution;
        return known?.kind === "pr" ? known : RATE_LIMITED;
      }
      stored.delete(environmentId);
      return { kind: "error", message: linked.message };
    }
    const { url, state } = linked.pullRequest;
    const ref = parsePullRequestUrl(url);
    if (ref === null) {
      stored.delete(environmentId);
      return { kind: "error", message: `Not a github.com pull request: ${url}` };
    }
    const target = {
      hostId: environment.hostId,
      openOnBb: state === "open" || state === "draft",
      ref,
    };
    const resolution: PrResolution =
      state === "closed" ? { closedOnBb: true, kind: "pr", target } : { kind: "pr", target };
    if (
      options.allowClosedRecheck &&
      shouldRecheckClosedPr(options.previous, ref, state, options.forceRefresh)
    ) {
      store(environmentId, resolution, PR_TTL_MS.closed);
      const outcomes = await lookupPullRequests(sdk.plugins, [environmentId], {
        forceRefresh: true,
      });
      const rechecked = await unwrapOutcome(environmentId, outcomes.get(environmentId));
      return settleLinked(environmentId, rechecked, environment, {
        allowClosedRecheck: false,
        forceRefresh: true,
        previous: resolution,
      });
    }
    return store(environmentId, resolution, PR_TTL_MS[state]);
  };

  const settleLookup = async function settleLookup(
    environmentId: string,
    linkedPromise: Promise<PullRequestResult>,
    forceRefresh: boolean,
  ): Promise<PrResolution> {
    const previous = stored.get(environmentId)?.resolution;
    try {
      const [linked, environment] = await Promise.all([
        linkedPromise,
        sdk.environments.get({ environmentId }),
      ]);
      return await settleLinked(environmentId, linked, environment, {
        allowClosedRecheck: true,
        forceRefresh,
        previous,
      });
    } catch (error) {
      stored.delete(environmentId);
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
  };

  const registerRunning = function registerRunning(
    environmentId: string,
    start: () => Promise<PrResolution>,
  ): Promise<PrResolution> {
    const current = running.get(environmentId);
    if (current !== undefined) {
      return current.done;
    }
    const { promise: released, resolve: release } = Promise.withResolvers<undefined>();
    const state: { done?: Promise<PrResolution>; timer?: ReturnType<typeof setTimeout> } = {};
    const forget = () => {
      clearTimeout(state.timer);
      if (running.get(environmentId)?.done === state.done) {
        running.delete(environmentId);
      }
      release(undefined);
    };
    state.timer = setTimeout(forget, LOOKUP_SHARE_MS);
    const done = start().finally(forget);
    state.done = done;
    running.set(environmentId, { done, released });
    return done;
  };

  const startBatch = function startBatch(
    environmentIds: readonly string[],
    forceRefresh: boolean,
  ): Map<string, Promise<PrResolution>> {
    const promises = new Map<string, Promise<PrResolution>>();
    const toFetch: string[] = [];
    for (const environmentId of environmentIds) {
      const existing = running.get(environmentId);
      if (existing === undefined) {
        toFetch.push(environmentId);
      } else {
        promises.set(environmentId, existing.done);
      }
    }
    if (toFetch.length > 0) {
      const batchPromise = lookupPullRequests(sdk.plugins, toFetch, { forceRefresh });
      for (const environmentId of toFetch) {
        const linkedPromise = batchPromise.then((outcomes) =>
          unwrapOutcome(environmentId, outcomes.get(environmentId)),
        );
        promises.set(
          environmentId,
          registerRunning(environmentId, () =>
            settleLookup(environmentId, linkedPromise, forceRefresh),
          ),
        );
      }
    }
    return promises;
  };

  const reusableResolution = function reusableResolution(
    environmentId: string,
    recheckNoPr: boolean,
    recheckSettled: boolean,
  ): PrResolution | undefined {
    const known = stored.get(environmentId);
    if (pause.isPaused()) {
      return known?.resolution ?? RATE_LIMITED;
    }
    if (known === undefined || Date.now() >= known.expiresAt) {
      return undefined;
    }
    if (recheckNoPr && known.resolution.kind === "no_pr" && known.resolution.noGitRemote !== true) {
      return undefined;
    }
    if (recheckSettled && known.resolution.kind === "pr" && !known.resolution.target.openOnBb) {
      return undefined;
    }
    return known.resolution;
  };

  const resolveEnvironmentPrs = async function resolveEnvironmentPrs(
    environmentIds: readonly string[],
    {
      forceRefresh = false,
      fresh = false,
      recheckNoPr = false,
      recheckSettled = false,
    }: LookupOptions = {},
  ): Promise<Map<string, PrResolution>> {
    const unique = [...new Set(environmentIds)];
    if (unique.length === 0) {
      return new Map();
    }
    if (fresh) {
      await Promise.all(unique.map((environmentId) => running.get(environmentId)?.released));
      const promises = startBatch(unique, true);
      const entries = await Promise.all(
        [...promises].map(
          async ([environmentId, pending]) => [environmentId, await pending] as const,
        ),
      );
      return new Map(entries);
    }

    const promises = new Map<string, Promise<PrResolution>>();
    const uncached: string[] = [];
    for (const environmentId of unique) {
      const cached = reusableResolution(environmentId, recheckNoPr, recheckSettled);
      if (cached === undefined) {
        uncached.push(environmentId);
      } else {
        promises.set(environmentId, Promise.resolve(cached));
      }
    }

    if (uncached.length > 0) {
      for (const [environmentId, pending] of startBatch(uncached, forceRefresh)) {
        promises.set(environmentId, pending);
      }
    }

    const entries = await Promise.all(
      [...promises].map(
        async ([environmentId, pending]) => [environmentId, await pending] as const,
      ),
    );
    return new Map(entries);
  };

  const resolveEnvironmentPr = async function resolveEnvironmentPr(
    environmentId: string,
    options?: LookupOptions,
  ): Promise<PrResolution> {
    const results = await resolveEnvironmentPrs([environmentId], options);
    return results.get(environmentId) ?? { kind: "no_pr" };
  };

  const resolveExplicitHostId = async function resolveExplicitHostId(
    environmentId: string | null,
    hostCache: Map<string, string | null>,
  ): Promise<string | null> {
    if (environmentId !== null) {
      if (hostCache.has(environmentId)) {
        const cached = hostCache.get(environmentId) ?? null;
        if (cached !== null) {
          return cached;
        }
      } else {
        try {
          const environment = await sdk.environments.get({ environmentId });
          hostCache.set(environmentId, environment.hostId);
          return environment.hostId;
        } catch {
          hostCache.set(environmentId, null);
        }
      }
    }
    return primaryHostId();
  };

  const resolveExplicitTarget = async function resolveExplicitTarget(
    ref: PullRequestRef,
    environmentId: string | null,
    hostCache: Map<string, string | null>,
  ): Promise<PrResolution> {
    const hostId = await resolveExplicitHostId(environmentId, hostCache);
    if (hostId === null) {
      return { kind: "error", message: "No host to read GitHub from" };
    }
    return {
      explicit: true,
      kind: "pr",
      target: {
        hostId,
        openOnBb: true,
        ref,
      },
    };
  };

  const resolveThreadPrs = async function resolveThreadPrs(
    threads: readonly ThreadLookupInput[],
    options?: LookupOptions,
    lookupEnvironments: (
      environmentIds: readonly string[],
      lookupOptions?: LookupOptions,
    ) => Promise<Map<string, PrResolution>> = resolveEnvironmentPrs,
  ): Promise<Map<string, PrResolution>> {
    const resolved = new Map<string, PrResolution>();
    if (threads.length === 0) {
      return resolved;
    }
    const explicitByThread = await lookupExplicitThreadPrs(threads.map((thread) => thread.id));
    const hostCache = new Map<string, string | null>();
    const directResolutions: { thread: ThreadLookupInput; ref: PullRequestRef }[] = [];
    const envThreads: ThreadLookupInput[] = [];
    const noEnvThreads: ThreadLookupInput[] = [];

    for (const thread of threads) {
      const explicit = explicitByThread.get(thread.id);
      if (explicit?.direct) {
        directResolutions.push({ ref: explicit.direct, thread });
      } else if (thread.environmentId === null) {
        noEnvThreads.push(thread);
      } else {
        envThreads.push(thread);
      }
    }

    const envResolutions =
      envThreads.length > 0
        ? await lookupEnvironments(
            envThreads.map((thread) => thread.environmentId as string),
            options,
          )
        : new Map<string, PrResolution>();

    const fallbackResolutions: { thread: ThreadLookupInput; ref: PullRequestRef }[] = [];
    for (const thread of noEnvThreads) {
      const fallback = explicitByThread.get(thread.id)?.taskFallback;
      if (fallback) {
        fallbackResolutions.push({ ref: fallback, thread });
      } else {
        resolved.set(thread.id, { kind: "no_pr" });
      }
    }

    for (const thread of envThreads) {
      const envResolution = envResolutions.get(thread.environmentId as string) ?? {
        kind: "no_pr" as const,
      };
      const fallback = explicitByThread.get(thread.id)?.taskFallback;
      if (envResolution.kind === "no_pr" && fallback) {
        fallbackResolutions.push({ ref: fallback, thread });
      } else {
        resolved.set(thread.id, envResolution);
      }
    }

    await Promise.all(
      [...directResolutions, ...fallbackResolutions].map(async ({ thread, ref }) => {
        resolved.set(thread.id, await resolveExplicitTarget(ref, thread.environmentId, hostCache));
      }),
    );

    return resolved;
  };

  const resolvePr = async function resolvePr(
    threadId: string,
    options?: LookupOptions,
  ): Promise<PrResolution> {
    const { environmentId } = await sdk.threads.get({ threadId });
    const results = await resolveThreadPrs([{ environmentId, id: threadId }], options);
    return results.get(threadId) ?? { kind: "no_pr" };
  };

  return {
    resolveEnvironmentPr,
    resolveEnvironmentPrs,
    resolvePr,
    resolveThreadPrs,
  };
};
