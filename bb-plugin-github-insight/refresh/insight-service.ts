import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { InsightResult, PrSummaryResult } from "../contract";
import { prInsightSchema } from "../core/overview";
import type { PrInsight, PrReading } from "../core/overview";
import { prKey } from "../core/pr-ref";
import type { PullRequestRef } from "../core/pr-ref";
import { buildSummary, shouldWriteSummary } from "../core/summary";
import type { PrSummary, WrittenSummary } from "../core/summary";
import { GhFailureError, RATE_LIMITED_TEXT } from "../github/gh-failure";
import { RECHECK_NO_PR } from "../pr-lookup";
import type { LookupOptions, PrResolution, PrTarget, ThreadLookupInput } from "../pr-lookup";
import type { RateLimitPause } from "../github/rate-limit-pause";
import type { InsightUpdated } from "../core/insight-updated";

export const POLL_INTERVAL_MS = 60_000;
export const MAX_PARALLEL_REFRESHES = 4;
export const IDLE_RETRY_MS = 10_000;
export const STORED_READING_PREFIX = "insight:";
export const NO_PRIMARY_HOST_TEXT = "No host to read GitHub from";
const FRESH: LookupOptions = { fresh: true };
const IDLE_LOOKUP: LookupOptions = {
  forceRefresh: true,
  recheckNoPr: true,
  recheckSettled: true,
};

const nonPrResult = function nonPrResult(
  resolution: Exclude<PrResolution, { kind: "pr" }>,
): { kind: "no_pr" } | { kind: "error"; message: string } {
  return resolution.kind === "no_pr" ? { kind: "no_pr" } : resolution;
};

const storedReadingSchema = z.object({
  reading: z.object({ insight: prInsightSchema, pullRequestId: z.string() }),
  refreshedAt: z.number(),
  v: z.literal(1),
});

export interface ThreadRef {
  id: string;
  environmentId: string | null;
}

export interface InsightServiceDeps {
  listThreads: () => Promise<ThreadRef[]>;
  environmentIdOf: (threadId: string) => Promise<string | null>;
  resolvePr: (threadId: string, options?: LookupOptions) => Promise<PrResolution>;
  resolveThreadPrs: (
    threads: readonly ThreadLookupInput[],
    options?: LookupOptions,
  ) => Promise<Map<string, PrResolution>>;
  resolveEnvironmentPr: (environmentId: string, options?: LookupOptions) => Promise<PrResolution>;
  resolveEnvironmentPrs: (
    environmentIds: readonly string[],
    options?: LookupOptions,
  ) => Promise<Map<string, PrResolution>>;
  fetchInsight: (target: PrTarget) => Promise<PrReading>;
  primaryHostId: () => Promise<string | null>;
  publish: (update: InsightUpdated) => void;
  writeSummary: (threadId: string, summary: PrSummary) => Promise<void>;
  removeSummary: (threadId: string) => Promise<void>;
  kv: Pick<PluginKvStorage, "get" | "set" | "delete" | "list">;
  pause: RateLimitPause;
  warn: (message: string) => void;
}

type CacheEntry = (
  | { good: PrReading & { refreshedAt: number }; error: string | null }
  | { good: null; error: string }
) & { summaryError: string | null; threadIds: Set<string>; fromStorage?: true };

export type CachedPr =
  | Exclude<PrResolution, { kind: "pr" }>
  | { kind: "not_cached" }
  | { kind: "cached"; target: PrTarget; insight: PrInsight; pullRequestId: string };

const shouldRetryIdleLookup = function shouldRetryIdleLookup(resolution: PrResolution): boolean {
  return (
    (resolution.kind === "no_pr" && resolution.noGitRemote !== true) ||
    (resolution.kind === "pr" && resolution.closedOnBb === true)
  );
};

interface PrGroup {
  target: PrTarget;
  threadIds: Set<string>;
  environments?: Map<string, string[]>;
}

interface ThreadsByPr {
  groups: PrGroup[];
  threadIdsWithoutPr: string[];
  everyPrResolved: boolean;
}

const storedReadingKey = function storedReadingKey(key: string): string {
  return `${STORED_READING_PREFIX}${key}`;
};

const toResult = function toResult(entry: CacheEntry): InsightResult {
  if (entry.good === null) {
    return { kind: "error", message: entry.error };
  }
  const { insight, refreshedAt } = entry.good;
  return { error: entry.error, insight, kind: "ok", refreshedAt };
};

const sameData = function sameData(previous: CacheEntry | undefined, next: CacheEntry): boolean {
  if (previous === undefined) {
    return false;
  }
  const data = (entry: CacheEntry) =>
    JSON.stringify({ error: entry.error, insight: entry.good?.insight ?? null });
  return data(previous) === data(next);
};

const errorText = function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
};

// Other plugins and agents can read the summary, so it gets a fixed text
// instead of raw gh stderr.
const summaryErrorText = function summaryErrorText(error: unknown): string {
  return error instanceof GhFailureError && error.failure.kind !== "failed"
    ? error.message
    : "refresh failed";
};

const sleep = function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  try {
    const state: { timer?: ReturnType<typeof setTimeout> } = {};
    const done = function done() {
      clearTimeout(state.timer);
      signal.removeEventListener("abort", done);
      resolve(undefined);
    };

    state.timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  } catch (error) {
    reject(error);
  }
  return promise;
};

const forEachLimited = async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const dequeue = function* dequeue() {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      yield item;
    }
  };
  const worker = async () => {
    for await (const item of dequeue()) {
      await run(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
};

export const createInsightService = function createInsightService(deps: InsightServiceDeps) {
  const entries = new Map<string, CacheEntry>();
  const running = new Map<string, { group: PrGroup; done: Promise<CacheEntry> }>();
  const idleRefreshes = new Map<string, { done: Promise<void>; threadIds: Set<string> }>();
  const writtenSummaries = new Map<string, WrittenSummary>();
  const removedSummaries = new Set<string>();
  const { isPaused } = deps.pause;

  const pauseAfter = function pauseAfter(error: unknown) {
    if (error instanceof GhFailureError && error.failure.kind === "rate_limited") {
      deps.pause.pauseUntilReset(error.failure.resetAt);
    }
  };

  const writeSummaries = async function writeSummaries(
    summary: PrSummary,
    threadIds: Iterable<string>,
  ) {
    const now = Date.now();
    await Promise.all(
      [...threadIds].map(async (threadId) => {
        if (!shouldWriteSummary(writtenSummaries.get(threadId), summary, now)) {
          return;
        }
        try {
          await deps.writeSummary(threadId, summary);
          writtenSummaries.set(threadId, { summary, writtenAt: now });
          removedSummaries.delete(threadId);
        } catch (error) {
          deps.warn(`PR summary write for thread ${threadId} failed: ${errorText(error)}`);
        }
      }),
    );
  };

  const removeSummaries = async function removeSummaries(threadIds: Iterable<string>) {
    await Promise.all(
      [...threadIds].map(async (threadId) => {
        if (removedSummaries.has(threadId)) {
          return;
        }
        try {
          await deps.removeSummary(threadId);
          removedSummaries.add(threadId);
          writtenSummaries.delete(threadId);
        } catch (error) {
          deps.warn(`PR summary removal for thread ${threadId} failed: ${errorText(error)}`);
        }
      }),
    );
  };

  const storeReading = async function storeReading(key: string, entry: CacheEntry) {
    if (entry.good === null || entry.error !== null) {
      return;
    }
    const { insight, pullRequestId, refreshedAt } = entry.good;
    try {
      await deps.kv.set(storedReadingKey(key), {
        reading: { insight, pullRequestId },
        refreshedAt,
        v: 1,
      } satisfies z.infer<typeof storedReadingSchema>);
    } catch (error) {
      deps.warn(`Storing PR insight for ${key} failed: ${errorText(error)}`);
    }
  };

  const readStoredReading = async function readStoredReading(
    key: string,
    threadIds: Set<string>,
  ): Promise<CacheEntry | null> {
    try {
      const stored = storedReadingSchema.safeParse(await deps.kv.get(storedReadingKey(key)));
      if (!stored.success) {
        return null;
      }
      const { reading, refreshedAt } = stored.data;
      return {
        error: null,
        fromStorage: true,
        good: { ...reading, refreshedAt },
        summaryError: null,
        threadIds,
      };
    } catch (error) {
      deps.warn(`Reading stored PR insight for ${key} failed: ${errorText(error)}`);
      return null;
    }
  };

  const pruneStoredReadings = async function pruneStoredReadings(groups: readonly PrGroup[]) {
    const linked = new Set(groups.map((group) => storedReadingKey(prKey(group.target.ref))));
    try {
      const result2 = await deps.kv.list(STORED_READING_PREFIX);
      const stale = result2.filter((key) => !linked.has(key));
      await Promise.all(stale.map((key) => deps.kv.delete(key)));
    } catch (error) {
      deps.warn(`Pruning stored PR insight failed: ${errorText(error)}`);
    }
  };

  const syncSummaries = function syncSummaries(entry: CacheEntry): Promise<void> {
    if (entry.good === null) {
      return removeSummaries(entry.threadIds);
    }
    const summary = buildSummary({ ...entry.good, error: entry.summaryError });
    return writeSummaries(summary, entry.threadIds);
  };

  const runRefresh = async function runRefresh(key: string, group: PrGroup): Promise<CacheEntry> {
    const previous = entries.get(key);
    let next: CacheEntry;
    try {
      const reading = await deps.fetchInsight(group.target);
      next = {
        error: null,
        good: { ...reading, refreshedAt: Date.now() },
        summaryError: null,
        threadIds: group.threadIds,
      };
    } catch (error) {
      pauseAfter(error);
      const message = errorText(error);
      deps.warn(`PR insight for ${key} failed: ${message}`);
      const failure = { summaryError: summaryErrorText(error), threadIds: group.threadIds };
      next = previous?.good
        ? { error: message, good: previous.good, ...failure }
        : { error: message, good: null, ...failure };
    }
    entries.set(key, next);
    const linkedNewThread = [...next.threadIds].some((id) => !previous?.threadIds.has(id));
    const dataChanged = previous?.fromStorage === true || !sameData(previous, next);
    if (dataChanged || linkedNewThread) {
      deps.publish({ prKeys: [key], threadIds: [...next.threadIds] });
    }
    if (dataChanged) {
      await storeReading(key, next);
    }
    await syncSummaries(next);
    return next;
  };

  const detachThreadsFromOtherPrs = function detachThreadsFromOtherPrs(
    activeKey: string,
    threadIds: Iterable<string>,
  ) {
    const moved = [...threadIds];
    if (moved.length === 0) {
      return;
    }
    for (const [key, entry] of entries) {
      if (key === activeKey) {
        continue;
      }
      for (const threadId of moved) {
        entry.threadIds.delete(threadId);
      }
    }
    for (const [key, active] of running) {
      if (key === activeKey) {
        continue;
      }
      for (const threadId of moved) {
        active.group.threadIds.delete(threadId);
      }
    }
  };

  const refreshPr = function refreshPr(group: PrGroup): Promise<CacheEntry> {
    const key = prKey(group.target.ref);
    detachThreadsFromOtherPrs(key, group.threadIds);
    const current = running.get(key);
    if (current !== undefined) {
      for (const threadId of group.threadIds) {
        current.group.threadIds.add(threadId);
      }
      return current.done;
    }
    const done = runRefresh(key, group).finally(() => running.delete(key));
    running.set(key, { done, group });
    return done;
  };

  const isSettled = function isSettled(target: PrTarget): boolean {
    const state = entries.get(prKey(target.ref))?.good?.insight.pr.state;
    return !target.openOnBb && (state === "merged" || state === "closed");
  };

  const groupThreadsByPr = async function groupThreadsByPr(): Promise<ThreadsByPr> {
    const allThreads = await deps.listThreads();
    const resolutions = await deps.resolveThreadPrs(allThreads);
    const groups = new Map<string, PrGroup>();
    const threadIdsWithoutPr: string[] = [];
    let everyPrResolved = true;

    for (const thread of allThreads) {
      const resolution = resolutions.get(thread.id) ?? { kind: "no_pr" as const };
      if (resolution.kind === "no_pr") {
        threadIdsWithoutPr.push(thread.id);
        continue;
      }
      if (resolution.kind === "error") {
        everyPrResolved = false;
        deps.warn(`PR lookup for thread ${thread.id} failed: ${resolution.message}`);
        continue;
      }
      const key = prKey(resolution.target.ref);
      const group = groups.get(key) ?? {
        ...(resolution.explicit ? {} : { environments: new Map() }),
        target: resolution.target,
        threadIds: new Set(),
      };
      if (!resolution.explicit && thread.environmentId !== null) {
        group.environments ??= new Map();
        const envThreads = group.environments.get(thread.environmentId) ?? [];
        envThreads.push(thread.id);
        group.environments.set(thread.environmentId, envThreads);
      }
      group.threadIds.add(thread.id);
      groups.set(key, group);
    }
    return { everyPrResolved, groups: [...groups.values()], threadIdsWithoutPr };
  };

  const refreshThreads = function refreshThreads(
    threadIds: Iterable<string>,
    target: PrTarget,
  ): Promise<CacheEntry> {
    return Promise.try(() => {
      const merged = new Set([...(entries.get(prKey(target.ref))?.threadIds ?? []), ...threadIds]);
      return refreshPr({ target, threadIds: merged });
    });
  };

  const refreshReplacementTarget = function refreshReplacementTarget(
    oldRef: PullRequestRef,
    threadIds: Iterable<string>,
    replacement: PrResolution,
  ): Promise<CacheEntry | null> {
    if (
      replacement.kind !== "pr" ||
      prKey(replacement.target.ref) === prKey(oldRef) ||
      isSettled(replacement.target) ||
      isPaused()
    ) {
      return Promise.resolve(null);
    }
    return refreshThreads(threadIds, replacement.target);
  };

  const poll = async function poll(): Promise<void> {
    if (isPaused()) {
      return;
    }
    const { groups, threadIdsWithoutPr, everyPrResolved } = await groupThreadsByPr();
    const due = groups.filter((group) => !isSettled(group.target));
    await Promise.all([
      removeSummaries(threadIdsWithoutPr),
      everyPrResolved ? pruneStoredReadings(groups) : undefined,
      forEachLimited(due, MAX_PARALLEL_REFRESHES, async (group) => {
        if (isPaused()) {
          return;
        }
        const entry = await refreshPr(group);
        if (
          !group.target.openOnBb ||
          entry.good?.insight.pr.state !== "closed" ||
          group.environments === undefined ||
          isPaused()
        ) {
          return;
        }
        const replacements = await deps.resolveEnvironmentPrs(
          [...group.environments.keys()],
          FRESH,
        );
        await Promise.all(
          [...group.environments].map(([environmentId, envThreads]) => {
            const replacement = replacements.get(environmentId);
            return replacement === undefined
              ? undefined
              : refreshReplacementTarget(group.target.ref, envThreads, replacement);
          }),
        );
      }),
    ]);
  };

  const refreshThread = function refreshThread(
    threadId: string,
    target: PrTarget,
  ): Promise<CacheEntry> {
    return refreshThreads([threadId], target);
  };

  const refreshLinkedThreads = function refreshLinkedThreads(
    target: PrTarget,
  ): Promise<CacheEntry> {
    return refreshPr({ target, threadIds: new Set(entries.get(prKey(target.ref))?.threadIds) });
  };

  const primaryTarget = async function primaryTarget(
    ref: PullRequestRef,
  ): Promise<PrTarget | null> {
    const hostId = await deps.primaryHostId();
    return hostId === null ? null : { hostId, openOnBb: false, ref };
  };

  const isStale = function isStale(entry: CacheEntry): boolean {
    return (
      entry.good === null ||
      entry.fromStorage === true ||
      Date.now() - entry.good.refreshedAt >= POLL_INTERVAL_MS
    );
  };

  const resultWhilePaused = function resultWhilePaused(entry: CacheEntry): InsightResult {
    const result = toResult(entry);
    if (result.kind !== "ok" || result.error !== null || !isPaused()) {
      return result;
    }
    return { ...result, error: RATE_LIMITED_TEXT };
  };

  const runDedupedIdleLookup = async function runDedupedIdleLookup(
    environmentId: string,
    threadId: string,
    threadIds: Set<string>,
    run: () => Promise<PrResolution>,
  ): Promise<{ joined: true } | { joined: false; resolution: PrResolution }> {
    const existing = idleRefreshes.get(environmentId);
    if (existing !== undefined) {
      existing.threadIds.add(threadId);
      await existing.done;
      return { joined: true };
    }
    const lookupPromise = run();
    const done = (async () => {
      await lookupPromise;
    })();
    idleRefreshes.set(environmentId, { done, threadIds });
    try {
      return { joined: false, resolution: await lookupPromise };
    } finally {
      if (idleRefreshes.get(environmentId)?.done === done) {
        idleRefreshes.delete(environmentId);
      }
    }
  };

  const resolveIdleThread = async function resolveIdleThread(
    threadId: string,
    environmentId: string | null,
  ): Promise<PrResolution> {
    const resolutions = await deps.resolveThreadPrs([{ environmentId, id: threadId }], IDLE_LOOKUP);
    return resolutions.get(threadId) ?? { kind: "no_pr" };
  };

  const refreshEnvironmentOnIdle = async function refreshEnvironmentOnIdle(
    threadId: string,
    environmentId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const threadIds = new Set([threadId]);
    const retryIdle = async (initial: PrResolution): Promise<PrResolution> => {
      if (!shouldRetryIdleLookup(initial) || signal.aborted || isPaused()) {
        return initial;
      }
      await sleep(IDLE_RETRY_MS, signal);
      if (signal.aborted || isPaused()) {
        return initial;
      }
      return resolveIdleThread(threadId, environmentId);
    };
    const initialLookup = await runDedupedIdleLookup(environmentId, threadId, threadIds, async () =>
      retryIdle(await resolveIdleThread(threadId, environmentId)),
    );
    if (initialLookup.joined) {
      return;
    }
    const { resolution } = initialLookup;
    if (resolution.kind === "error") {
      throw new Error(resolution.message);
    }
    if (resolution.kind !== "pr" || isSettled(resolution.target) || isPaused()) {
      return;
    }
    const entry = await refreshThreads(threadIds, resolution.target);
    if (
      !resolution.explicit &&
      resolution.target.openOnBb &&
      entry.good?.insight.pr.state === "closed" &&
      !signal.aborted &&
      !isPaused()
    ) {
      const replacementLookup = await runDedupedIdleLookup(
        environmentId,
        threadId,
        threadIds,
        async () => retryIdle(await deps.resolveEnvironmentPr(environmentId, FRESH)),
      );
      if (!replacementLookup.joined && !signal.aborted) {
        await refreshReplacementTarget(
          resolution.target.ref,
          threadIds,
          replacementLookup.resolution,
        );
      }
    }
  };

  const safePoll = async function safePoll(): Promise<void> {
    try {
      await poll();
    } catch (error) {
      deps.warn(`PR poll failed: ${errorText(error)}`);
    }
  };

  return {
    async cachedPr(threadId: string): Promise<CachedPr> {
      const resolution = await deps.resolvePr(threadId);
      if (resolution.kind !== "pr") {
        return nonPrResult(resolution);
      }
      const entry = entries.get(prKey(resolution.target.ref));
      if (entry === undefined || entry.good === null) {
        return { kind: "not_cached" };
      }
      return {
        insight: entry.good.insight,
        kind: "cached",
        pullRequestId: entry.good.pullRequestId,
        target: resolution.target,
      };
    },

    async getInsight(threadId: string): Promise<InsightResult> {
      const resolution = await deps.resolvePr(threadId, RECHECK_NO_PR);
      if (resolution.kind !== "pr") {
        return nonPrResult(resolution);
      }
      const key = prKey(resolution.target.ref);
      detachThreadsFromOtherPrs(key, [threadId]);
      const entry = entries.get(key);
      if (entry !== undefined) {
        entry.threadIds.add(threadId);
        return resultWhilePaused(entry);
      }
      const stored = await readStoredReading(key, new Set([threadId]));
      if (stored !== null) {
        const current = entries.get(key) ?? stored;
        entries.set(key, current);
        if (!isPaused()) {
          void refreshThread(threadId, resolution.target);
        }
        return resultWhilePaused(current);
      }
      if (isPaused()) {
        return { kind: "error", message: RATE_LIMITED_TEXT };
      }
      return toResult(await refreshThread(threadId, resolution.target));
    },

    async getPrInsight(ref: PullRequestRef): Promise<InsightResult> {
      const key = prKey(ref);
      const known = entries.get(key) ?? (await readStoredReading(key, new Set()));
      if (known !== null && !entries.has(key)) {
        entries.set(key, known);
      }
      const entry = entries.get(key) ?? null;
      if (entry !== null && !isStale(entry)) {
        return resultWhilePaused(entry);
      }
      const target = isPaused() ? null : await primaryTarget(ref);
      if (target === null) {
        if (entry !== null) {
          return resultWhilePaused(entry);
        }
        return { kind: "error", message: isPaused() ? RATE_LIMITED_TEXT : NO_PRIMARY_HOST_TEXT };
      }
      if (entry === null) {
        return toResult(await refreshLinkedThreads(target));
      }
      if (!isSettled(target)) {
        void refreshLinkedThreads(target);
      }
      return resultWhilePaused(entry);
    },

    async getPrSummary(ref: PullRequestRef, fresh = false): Promise<PrSummaryResult> {
      const key = prKey(ref);
      const load = async (): Promise<CacheEntry | null> => {
        if (fresh) {
          const target = await primaryTarget(ref);
          return target === null ? null : refreshLinkedThreads(target);
        }
        const known = entries.get(key) ?? (await readStoredReading(key, new Set()));
        if (known !== null && !entries.has(key)) {
          entries.set(key, known);
        }
        const existing = entries.get(key) ?? null;
        if (existing !== null && !isStale(existing)) {
          return existing;
        }
        const target = isPaused() ? null : await primaryTarget(ref);
        if (target === null) {
          return existing;
        }
        if (existing === null) {
          return refreshLinkedThreads(target);
        }
        if (!isSettled(target)) {
          void refreshLinkedThreads(target);
        }
        return existing;
      };
      const entry = await load();
      if (entry === null) {
        return { kind: "error", message: isPaused() ? RATE_LIMITED_TEXT : NO_PRIMARY_HOST_TEXT };
      }
      if (entry.good === null) {
        return { kind: "error", message: entry.error };
      }
      return {
        kind: "ok",
        summary: buildSummary({ ...entry.good, error: entry.summaryError }),
        title: entry.good.insight.pr.title,
      };
    },

    async refresh(threadId: string): Promise<InsightResult> {
      const resolution = await deps.resolvePr(threadId, FRESH);
      if (resolution.kind !== "pr") {
        return nonPrResult(resolution);
      }
      const entry = await refreshThread(threadId, resolution.target);
      if (resolution.target.openOnBb && entry.good?.insight.pr.state === "closed" && !isPaused()) {
        const replacement = await deps.resolvePr(threadId, FRESH);
        const updated = await refreshReplacementTarget(
          resolution.target.ref,
          [threadId],
          replacement,
        );
        if (updated !== null) {
          return toResult(updated);
        }
      }
      return toResult(entry);
    },

    async refreshAfterWrite(threadId: string): Promise<void> {
      const resolution = await deps.resolvePr(threadId, FRESH);
      if (resolution.kind !== "pr") {
        return;
      }
      await running.get(prKey(resolution.target.ref))?.done;
      await refreshThread(threadId, resolution.target);
    },

    async refreshOnIdle(threadId: string, signal: AbortSignal): Promise<void> {
      try {
        if (isPaused()) {
          return;
        }
        const environmentId = await deps.environmentIdOf(threadId);
        if (signal.aborted || isPaused()) {
          return;
        }
        if (environmentId === null) {
          const resolution = await resolveIdleThread(threadId, null);
          if (
            resolution.kind === "pr" &&
            !isSettled(resolution.target) &&
            !signal.aborted &&
            !isPaused()
          ) {
            await refreshThread(threadId, resolution.target);
          }
          return;
        }
        await refreshEnvironmentOnIdle(threadId, environmentId, signal);
      } catch (error) {
        deps.warn(`PR refresh on idle for thread ${threadId} failed: ${errorText(error)}`);
      }
    },

    async refreshPrInsight(ref: PullRequestRef): Promise<InsightResult> {
      const target = await primaryTarget(ref);
      if (target === null) {
        return { kind: "error", message: NO_PRIMARY_HOST_TEXT };
      }
      return toResult(await refreshLinkedThreads(target));
    },

    async run(signal: AbortSignal): Promise<void> {
      if (signal.aborted) {
        return;
      }
      const { promise: aborted, resolve } = Promise.withResolvers<undefined>();
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
      // A GitHub call through a disconnected host can hang, and BB marks the
      // plugin degraded if the service does not return after abort.
      const pollUntilAbort = () => Promise.race([safePoll(), aborted]);
      await pollUntilAbort();

      const delays = function* delays() {
        while (!signal.aborted) {
          yield sleep(Math.max(POLL_INTERVAL_MS, deps.pause.pausedUntil() - Date.now()), signal);
        }
      };
      for await (const _ of delays()) {
        if (signal.aborted) {
          return;
        }
        await pollUntilAbort();
      }
    },
  };
};
