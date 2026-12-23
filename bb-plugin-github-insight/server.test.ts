import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import pageOne from "./test/fixtures/pr-25337-overview-page-1.json";
import pageTwo from "./test/fixtures/pr-25337-overview-page-2.json";
import checkRunDetails from "./test/fixtures/pr-25337-check-run-details.json";
import readyToEnqueuePage from "./test/fixtures/pr-25693-overview-ready-to-enqueue.json";
import prFiles from "./test/fixtures/pr-25259-files.json";
import reviewThreads from "./test/fixtures/pr-25259-review-threads.json";
import reviewQueue from "./test/fixtures/review-queue.json";
import reviewQueueTracked from "./test/fixtures/review-queue-tracked.json";
import { reviewThreadsWithAttachment, SIGNED_ATTACHMENT_URL } from "./test/attachment";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import type {
  CreateCommentDraftResult,
  DraftsResult,
  LoadedReviewQueue,
  ReviewResult,
} from "./contract";
import type { PrSummary } from "./core/summary";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { buildReviewPrompt, DEFAULT_REVIEW_PROMPT } from "./core/review-prompt";
import plugin from "./server";
import { failed, linkedPr, ok, prHeadResponse, setup } from "./test/plugin-harness";
import type { HostCall, PullRequestResult } from "./test/plugin-harness";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const noop = () => {};

const withPr = function withPr(number: number, state: "OPEN" | "MERGED" | "CLOSED") {
  return {
    ...pageOne,
    data: {
      repository: {
        ...pageOne.data.repository,
        pullRequest: {
          ...pageOne.data.repository.pullRequest,
          number,
          state,
          url: `https://github.com/collibra/frontend/pull/${number}`,
        },
      },
    },
  };
};

const withPrState = function withPrState(state: "OPEN" | "MERGED" | "CLOSED") {
  return withPr(pageOne.data.repository.pullRequest.number, state);
};

const pages = function pages(first: unknown = pageOne) {
  return ({ method, input }: HostCall) => {
    if (method === "fetchCheckRunDetails") {
      return ok(checkRunDetails);
    }
    const { after } = input as { after: string | null };
    return ok(after === null ? first : pageTwo);
  };
};

const overviewRefreshes = function overviewRefreshes(harness: Awaited<ReturnType<typeof setup>>) {
  return harness.experimental_hostRpcCalls.filter(
    (call) =>
      call.method === "fetchOverviewPage" &&
      (call.input as { after: string | null }).after === null,
  );
};

const prRpcCalls = function prRpcCalls(
  harness: Awaited<ReturnType<typeof setup>>,
  method: "pullRequests" | "refresh",
) {
  return harness.sdk
    .callsTo("plugins.callRpc")
    .map(([args]) => args as { input: unknown; method: string; pluginId: string })
    .filter((call) => call.pluginId === "bb--github-pr-status" && call.method === method);
};

interface MetadataUpdate {
  threadId: string;
  pluginId: string;
  set?: { prSummary: PrSummary };
  remove?: string[];
}

const metadataUpdates = function metadataUpdates(harness: Awaited<ReturnType<typeof setup>>) {
  return harness.sdk
    .callsTo("threads.updatePluginMetadata")
    .map(([args]) => args as MetadataUpdate);
};

const settle = async function settle() {
  await Array.fromAsync(Array.from({ length: 5 }), async () => {
    await (() => {
      const { promise: pendingPromise, resolve, reject: fail } = Promise.withResolvers();
      try {
        setImmediate(resolve);
      } catch (error) {
        fail(error);
      }
      return pendingPromise;
    })();
  });
};

afterEach(() => {
  vi.useRealTimers();
});

const HOST_RATE_LIMIT_MESSAGE = "gh pr view failed: GraphQL: API rate limit already exceeded";

// In the Unicode regexes, (?-i:…) keeps the original ASCII case folding and word boundaries.
describe("getInsight", () => {
  it("reports no PR and makes no GitHub call for a thread without an environment", async () => {
    const harness = await setup({ threads: [{ environmentId: null, id: "thr_1" }] });

    const result = await harness.behavior.callRpc("getInsight", {
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "no_pr" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("reports no PR and makes no GitHub call when bb links no PR", async () => {
    const harness = await setup({ threads: [{ environmentId: "env_1", id: "thr_1" }] });

    const result = await harness.behavior.callRpc("getInsight", {
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "no_pr" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it.each([false, true])(
    "reports no PR for missing Git remotes with a previous reading: %s",
    async (hasPreviousReading) => {
      const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(25_337) };
      const harness = await setup({
        host: pages(),
        pullRequests,
        threads: [{ environmentId: "env_1", id: "thr_1" }],
      });
      if (hasPreviousReading) {
        expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
          kind: "ok",
        });
      }
      const previousHostCalls = harness.experimental_hostRpcCalls.length;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.advanceTimersByTime(60_000);
      pullRequests.env_1 = {
        message: "gh pr view failed: no git remotes found",
        outcome: "unavailable",
      };

      expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
        kind: "no_pr",
      });
      expect(harness.experimental_hostRpcCalls).toHaveLength(previousHostCalls);

      const run = harness.behavior.runService("pr-poller");
      try {
        await settle();
        expect(metadataUpdates(harness).at(-1)).toEqual({
          pluginId: "github-insight",
          remove: ["prSummary"],
          threadId: "thr_1",
        });
        expect(harness.experimental_hostRpcCalls).toHaveLength(previousHostCalls);
      } finally {
        run.controller.abort();
        await run.done;
      }
    },
  );

  it("reads every contexts page and the failure details through the thread's host", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = await harness.behavior.callRpc("getInsight", {
      threadId: "thr_1",
    });

    expect(harness.experimental_hostRpcCalls).toEqual([
      expect.objectContaining({
        hostId: "host-1",
        input: { after: null, number: 25_337, owner: "collibra", repo: "frontend" },
        method: "fetchOverviewPage",
      }),
      expect.objectContaining({
        input: { after: "MTAw", number: 25_337, owner: "collibra", repo: "frontend" },
      }),
      expect.objectContaining({
        hostId: "host-1",
        input: { ids: ["CR_kwDOHI7l-88AAAAZCnoC7g"] },
        method: "fetchCheckRunDetails",
      }),
    ]);
    expect(result).toMatchObject({
      error: null,
      insight: { pr: { number: 25_337, state: "open" } },
      kind: "ok",
    });
  });

  it("reuses the last refresh instead of calling GitHub again", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("rechecks a cached no_pr result immediately while reusing a known PR", async () => {
    const pullRequests: Record<string, PullRequestResult> = {};
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
      kind: "no_pr",
    });

    pullRequests.env_1 = linkedPr(25_337);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 25_337 } },
      kind: "ok",
    });
    expect(prRpcCalls(harness, "refresh")).toHaveLength(0);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(2);

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 25_337 } },
      kind: "ok",
    });
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(2);
    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it.each([
    [{ kind: "gh_missing" } as const, "gh not installed"],
    [{ kind: "gh_logged_out" } as const, "gh not logged in"],
    [{ kind: "rate_limited", resetAt: null } as const, "rate limited"],
  ])("names the gh failure %j", async (failure, message) => {
    const harness = await setup({
      host: () => failed(failure),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = await harness.behavior.callRpc("getInsight", {
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message });
  });

  it("reports an error when bb cannot read the PR", async () => {
    const harness = await setup({
      pullRequests: { env_1: { message: "gh not found", outcome: "unavailable" } },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = await harness.behavior.callRpc("getInsight", {
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "gh not found" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });
});

describe("getInsight after a rate-limited PR lookup", () => {
  it("shows the last PR data with the rate limited error", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-12T10:00:00Z"), toFake: ["Date"] });
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(25_337) };
    const harness = await setup({
      host: (call) => (call.method === "readRateLimitReset" ? { resetAt: null } : pages()(call)),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const good = (await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })) as object;

    vi.advanceTimersByTime(60_000);
    pullRequests.env_1 = { message: HOST_RATE_LIMIT_MESSAGE, outcome: "unavailable" };

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
      ...good,
      error: "rate limited",
    });
  });

  it("shows rate limited for a thread whose PR was never looked up", async () => {
    const harness = await setup({
      host: () => ({ resetAt: null }),
      pullRequests: {
        env_1: { message: HOST_RATE_LIMIT_MESSAGE, outcome: "unavailable" },
        env_2: linkedPr(25_337),
      },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
      ],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_2" })).toEqual({
      kind: "error",
      message: "rate limited",
    });
  });
});

describe("refresh", () => {
  it("calls GitHub again at once and returns the new data", async () => {
    let first: unknown = pageOne;
    const harness = await setup({
      host: (call) => pages(first)(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    first = withPrState("MERGED");

    const result = await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(overviewRefreshes(harness)).toHaveLength(2);
    expect(result).toMatchObject({
      insight: { pr: { state: "merged" } },
      kind: "ok",
    });
  });

  it("keeps the last good data with its time when a refresh fails", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T10:00:00Z"), toFake: ["Date"] });
    let host: (call: HostCall) => unknown = pages();
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    vi.setSystemTime(new Date("2026-09-24T10:05:00Z"));
    host = () => failed({ kind: "gh_logged_out" });

    const result = await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(result).toMatchObject({
      error: "gh not logged in",
      insight: { pr: { number: 25_337 } },
      kind: "ok",
      refreshedAt: Date.parse("2026-09-24T10:00:00Z"),
    });
  });

  it("does not tell open tabs when a refresh finds the same data", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(harness.realtimeSignals).toHaveLength(1);
  });
});

describe("getPrInsight", () => {
  const REF = { number: 25_337, owner: "collibra", repo: "frontend" };

  it("reads a PR without a thread through the primary host", async () => {
    const harness = await setup({ host: pages(), primaryHostId: "host-7", threads: [] });

    const result = await harness.behavior.callRpc("getPrInsight", REF);

    expect(result).toMatchObject({
      error: null,
      insight: { pr: { number: 25_337, state: "open" } },
      kind: "ok",
    });
    expect(overviewRefreshes(harness)).toEqual([
      expect.objectContaining({ hostId: "host-7", input: { ...REF, after: null } }),
    ]);
  });

  it("writes no thread summary for a PR without a thread", async () => {
    const harness = await setup({ host: pages(), threads: [] });

    await harness.behavior.callRpc("getPrInsight", REF);

    expect(metadataUpdates(harness)).toEqual([]);
  });

  it("serves the reading a thread already made", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const fromThread = await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    const fromRef = await harness.behavior.callRpc("getPrInsight", REF);

    expect(fromRef).toEqual(fromThread);
    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("gives a thread the reading the PR request made", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const fromRef = await harness.behavior.callRpc("getPrInsight", REF);

    const fromThread = await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(fromThread).toEqual(fromRef);
    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("serves a stored reading and reads GitHub again in the background", async () => {
    const harness = await setup({ host: pages(), threads: [] });
    await harness.behavior.callRpc("getPrInsight", REF);
    const stored = await harness.kv.get("insight:collibra/frontend#25337");
    const restarted = await setup({
      host: pages(withPrState("MERGED")),
      kv: { "insight:collibra/frontend#25337": stored },
      threads: [],
    });

    const result = await restarted.behavior.callRpc("getPrInsight", REF);
    await settle();

    expect(result).toMatchObject({ insight: { pr: { state: "open" } }, kind: "ok" });
    expect(await restarted.behavior.callRpc("getPrInsight", REF)).toMatchObject({
      insight: { pr: { state: "merged" } },
      kind: "ok",
    });
  });

  it("reads GitHub again in the background once the reading is a minute old", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-12T10:00:00Z"), toFake: ["Date"] });
    let first: unknown = pageOne;
    const harness = await setup({ host: (call) => pages(first)(call), threads: [] });
    await harness.behavior.callRpc("getPrInsight", REF);
    first = withPrState("MERGED");

    await harness.behavior.callRpc("getPrInsight", REF);
    expect(overviewRefreshes(harness)).toHaveLength(1);

    vi.advanceTimersByTime(60_000);
    const stale = await harness.behavior.callRpc("getPrInsight", REF);
    await settle();

    expect(stale).toMatchObject({ insight: { pr: { state: "open" } }, kind: "ok" });
    expect(overviewRefreshes(harness)).toHaveLength(2);
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "insight.updated",
      payload: { prKeys: ["collibra/frontend#25337"], threadIds: [] },
    });
  });

  it("reports an error and calls GitHub not at all without a primary host", async () => {
    const harness = await setup({ host: pages(), primaryHostId: null, threads: [] });

    expect(await harness.behavior.callRpc("getPrInsight", REF)).toEqual({
      kind: "error",
      message: "No host to read GitHub from",
    });
    expect(harness.experimental_hostRpcCalls).toEqual([]);
  });

  it("makes no GitHub call while rate limited", async () => {
    const harness = await setup({
      host: () => failed({ kind: "rate_limited", resetAt: null }),
      pullRequests: { env_1: linkedPr(25_338) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    const callsBefore = harness.experimental_hostRpcCalls.length;

    expect(await harness.behavior.callRpc("getPrInsight", REF)).toEqual({
      kind: "error",
      message: "rate limited",
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(callsBefore);
  });

  it("calls GitHub again at once on refresh", async () => {
    let first: unknown = pageOne;
    const harness = await setup({ host: (call) => pages(first)(call), threads: [] });
    await harness.behavior.callRpc("getPrInsight", REF);
    first = withPrState("MERGED");

    const result = await harness.behavior.callRpc("refreshPrInsight", REF);

    expect(overviewRefreshes(harness)).toHaveLength(2);
    expect(result).toMatchObject({ insight: { pr: { state: "merged" } }, kind: "ok" });
  });

  it("refreshes the summary of a thread on the same PR", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    await harness.behavior.callRpc("refreshPrInsight", REF);

    expect(harness.realtimeSignals.at(-1)?.payload).toEqual({
      prKeys: ["collibra/frontend#25337"],
      threadIds: ["thr_1"],
    });
  });

  it("keeps the stored reading of a thread PR when the poller prunes", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getPrInsight", REF);
    await harness.behavior.callRpc("getPrInsight", { ...REF, number: 25_338 });

    const run = harness.behavior.runService("pr-poller");
    try {
      await settle();
      expect(await harness.kv.list("insight:")).toEqual(["insight:collibra/frontend#25337"]);
    } finally {
      run.controller.abort();
      await run.done;
    }
  });
});

const withTitle = function withTitle(title: string) {
  return {
    ...pageOne,
    data: {
      repository: {
        ...pageOne.data.repository,
        pullRequest: { ...pageOne.data.repository.pullRequest, title },
      },
    },
  };
};

describe("insight snapshot", () => {
  const KEY = "insight:collibra/frontend#25337";

  const storedReading = async function storedReading(first: unknown = pageOne) {
    const harness = await setup({
      host: pages(first),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    return harness.kv.get(KEY);
  };

  it("stores the last good reading of the PR", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T10:00:00Z"), toFake: ["Date"] });

    expect(await storedReading()).toMatchObject({
      reading: {
        insight: { pr: { number: 25_337 } },
        pullRequestId: "PR_kwDOHI7l-88AAAABEiddXg",
      },
      refreshedAt: Date.parse("2026-09-24T10:00:00Z"),
      v: 1,
    });
  });

  it("does not store again when a refresh finds the same data", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    const stored = (await harness.kv.get(KEY)) as Record<string, unknown>;
    await harness.kv.set(KEY, { ...stored, refreshedAt: 1 });

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(await harness.kv.get(KEY)).toMatchObject({ refreshedAt: 1 });
  });

  it("does not store a failed first read", async () => {
    const harness = await setup({
      host: () => failed({ kind: "gh_logged_out" }),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(await harness.kv.get(KEY)).toBeUndefined();
  });

  it("returns the stored reading after a restart without waiting for GitHub", async () => {
    const stored = await storedReading(withTitle("Stored title"));
    const harness = await setup({
      host: () => Promise.withResolvers<never>().promise,
      kv: { [KEY]: stored },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(result).toMatchObject({
      error: null,
      insight: { pr: { title: "Stored title" } },
      kind: "ok",
      refreshedAt: (stored as { refreshedAt: number }).refreshedAt,
    });
  });

  it("refreshes a stored reading in the background and tells open tabs", async () => {
    const stored = await storedReading(withTitle("Stored title"));
    const harness = await setup({
      host: pages(),
      kv: { [KEY]: stored },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(harness.realtimeSignals).toHaveLength(1);
    const result = await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    expect(result).toMatchObject({
      insight: { pr: { title: pageOne.data.repository.pullRequest.title } },
      kind: "ok",
    });
  });

  it("tells open tabs and stores the new time when the background refresh finds the same data", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T10:00:00Z"), toFake: ["Date"] });
    const stored = await storedReading();
    vi.setSystemTime(new Date("2026-09-24T13:00:00Z"));
    const harness = await setup({
      host: pages(),
      kv: { [KEY]: stored },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    await settle();

    expect(harness.realtimeSignals).toHaveLength(1);
    expect(await harness.kv.get(KEY)).toMatchObject({
      refreshedAt: Date.parse("2026-09-24T13:00:00Z"),
    });
  });

  it("calls GitHub when the stored value has an unknown version", async () => {
    const harness = await setup({
      host: pages(),
      kv: { [KEY]: { v: 0 } },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    expect(result).toMatchObject({ insight: { pr: { number: 25_337 } }, kind: "ok" });
    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("returns no PR instead of a stored reading when bb links no PR", async () => {
    const stored = await storedReading();
    const harness = await setup({
      kv: { [KEY]: stored },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
      kind: "no_pr",
    });
  });

  it("deletes stored readings of PRs that no thread links on a poll", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stored = await storedReading();
    const harness = await setup({
      host: pages(),
      kv: { [KEY]: stored, "insight:o/r#1": stored },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    expect(await harness.kv.list("insight:")).toEqual([KEY]);
  });

  it("keeps stored readings when bb cannot read the PR of a thread", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stored = await storedReading();
    const harness = await setup({
      kv: { [KEY]: stored },
      pullRequests: { env_1: { message: "gh not found", outcome: "unavailable" } },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    expect(await harness.kv.list("insight:")).toEqual([KEY]);
  });
});

const advance = async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

const rateLimitedWithReset = (): unknown =>
  failed({ kind: "rate_limited", resetAt: Date.now() + 10 * 60_000 });
const rateLimitedWithoutReset = (): unknown => failed({ kind: "rate_limited", resetAt: null });
const rateLimitByPullRequest = ({ input }: HostCall): unknown =>
  failed({
    kind: "rate_limited",
    resetAt: (input as { number: number }).number === 1 ? Date.now() + 40 * 60_000 : null,
  });
describe("pr-poller", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date("2026-09-24T10:00:00Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
  });

  it("refreshes an open PR every 60 seconds", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    expect(overviewRefreshes(harness)).toHaveLength(1);

    await advance(59_999);
    expect(overviewRefreshes(harness)).toHaveLength(1);

    await advance(1);
    expect(overviewRefreshes(harness)).toHaveLength(2);
    run.controller.abort();
  });

  it.each(["plugins.callRpc", "environments.get"] as const)(
    "refreshes healthy PRs during rejected %s reads and recovers before pruning",
    async (method) => {
      let state: "OPEN" | "MERGED" = "OPEN";
      let unavailable = true;
      const pullRequests = { env_1: linkedPr(25_337), env_2: linkedPr(25_338) };
      const harness = await setup({
        host: (call) => {
          if (call.method !== "fetchOverviewPage") {
            return pages()(call);
          }
          const { number } = call.input as { number: number };
          return pages({
            ...pageOne,
            data: {
              repository: {
                ...pageOne.data.repository,
                pullRequest: {
                  ...pageOne.data.repository.pullRequest,
                  number,
                  state,
                  url: `https://github.com/collibra/frontend/pull/${number}`,
                },
              },
            },
          })(call);
        },
        pullRequests,
        threads: [
          { environmentId: "env_1", id: "thr_1" },
          { environmentId: "env_2", id: "thr_2" },
        ],
      });
      await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
      await harness.behavior.callRpc("getInsight", { threadId: "thr_2" });
      const unresolvedReading = await harness.kv.get("insight:collibra/frontend#25338");
      const unresolvedSummary = metadataUpdates(harness).find(
        (update) => update.threadId === "thr_2",
      );
      expect(unresolvedReading).toMatchObject({
        reading: { insight: { pr: { number: 25_338, state: "open" } } },
      });
      expect(unresolvedSummary).toMatchObject({
        set: { prSummary: { error: null, pr: { number: 25_338, state: "open" } } },
      });
      await harness.kv.set("insight:orphan/repo#1", unresolvedReading);
      const read = (environmentId: string) => {
        if (environmentId === "env_2" && unavailable) {
          throw new Error("HTTP 409: Environment unavailable");
        }
        return pullRequests[environmentId as keyof typeof pullRequests];
      };
      if (method === "plugins.callRpc") {
        harness.sdk.stub(
          method,
          ({ input, outputSchema }: { input: unknown; outputSchema: z.ZodType }) =>
            Promise.try(() => {
              const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
              return outputSchema.parse(
                Object.fromEntries(
                  keys.map((key) => {
                    if (keys.length === 1) {
                      return [key, read(key)] as const;
                    }
                    try {
                      return [key, read(key)] as const;
                    } catch (error) {
                      return [
                        key,
                        {
                          message: error instanceof Error ? error.message : String(error),
                          outcome: "unavailable",
                        },
                      ] as const;
                    }
                  }),
                ),
              );
            }),
        );
      } else {
        harness.sdk.stub(method, ({ environmentId }: { environmentId: string }) =>
          Promise.try(() => {
            read(environmentId);
            return { hostId: "host-1" };
          }),
        );
      }
      state = "MERGED";
      vi.advanceTimersByTime(60_000);
      const updatesBefore = metadataUpdates(harness).length;
      const signalsBefore = harness.realtimeSignals.length;
      const run = harness.behavior.runService("pr-poller");
      try {
        await settle();
        expect.soft(metadataUpdates(harness).slice(updatesBefore)).toEqual([
          {
            pluginId: "github-insight",
            set: {
              prSummary: expect.objectContaining({
                error: null,
                pr: {
                  number: 25_337,
                  state: "merged",
                  url: "https://github.com/collibra/frontend/pull/25337",
                },
              }),
            },
            threadId: "thr_1",
          },
        ]);
        expect.soft(harness.realtimeSignals.slice(signalsBefore)).toEqual([
          {
            channel: "insight.updated",
            payload: { prKeys: ["collibra/frontend#25337"], threadIds: ["thr_1"] },
          },
        ]);
        expect(await harness.kv.get("insight:collibra/frontend#25338")).toEqual(unresolvedReading);
        expect(metadataUpdates(harness).filter((update) => update.threadId === "thr_2")).toEqual([
          unresolvedSummary,
        ]);
        expect(await harness.kv.list("insight:")).toEqual([
          "insight:collibra/frontend#25337",
          "insight:collibra/frontend#25338",
          "insight:orphan/repo#1",
        ]);

        unavailable = false;
        await advance(60_000);
        expect(metadataUpdates(harness).at(-1)).toMatchObject({
          set: { prSummary: { error: null, pr: { number: 25_338, state: "merged" } } },
          threadId: "thr_2",
        });
        expect(await harness.kv.get("insight:collibra/frontend#25338")).toMatchObject({
          reading: { insight: { pr: { number: 25_338, state: "merged" } } },
        });
        expect(await harness.kv.list("insight:")).toEqual([
          "insight:collibra/frontend#25337",
          "insight:collibra/frontend#25338",
        ]);
      } finally {
        run.controller.abort();
        await run.done;
      }
    },
  );

  it("refreshes the PR of a hidden thread", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1", visibility: "hidden" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("tells open tabs of every thread on the PR that the data changed", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337), env_2: linkedPr(25_337) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
      ],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(harness.realtimeSignals).toEqual([
      {
        channel: "insight.updated",
        payload: { prKeys: ["collibra/frontend#25337"], threadIds: ["thr_1", "thr_2"] },
      },
    ]);
    run.controller.abort();
  });

  it("refreshes a PR once when several threads share it", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337), env_2: linkedPr(25_337) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_1", id: "thr_2" },
        { environmentId: "env_2", id: "thr_3" },
        { environmentId: null, id: "thr_4" },
      ],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("runs at most 4 refreshes at the same time", async () => {
    const pending: (() => void)[] = [];
    const threads = [1, 2, 3, 4, 5, 6].map((index) => ({
      environmentId: `env_${index}`,
      id: `thr_${index}`,
    }));
    const harness = await setup({
      host: (call) => {
        const { after } = call.input as { after?: string | null };
        if (after !== null) {
          return pages()(call);
        }
        return (() => {
          const { promise: pendingPromise2, resolve, reject: fail2 } = Promise.withResolvers();
          try {
            pending.push(() => resolve(pages()(call)));
          } catch (error) {
            fail2(error);
          }
          return pendingPromise2;
        })();
      },
      pullRequests: Object.fromEntries(
        threads.map((thread, index) => [thread.environmentId, linkedPr(index + 1)]),
      ),
      threads,
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    expect(overviewRefreshes(harness)).toHaveLength(4);

    requireFixtureValue(pending.shift())();
    await settle();
    expect(overviewRefreshes(harness)).toHaveLength(5);
    run.controller.abort();
  });

  it("stops when aborted while a GitHub call never answers", async () => {
    const harness = await setup({
      host: () => Promise.withResolvers<never>().promise,
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    let stopped = false;
    void run.done.then(() => (stopped = true));

    run.controller.abort();
    await settle();

    expect(stopped).toBe(true);
  });

  it("stops refreshing a merged PR after one last refresh that records it", async () => {
    const harness = await setup({
      host: pages(withPrState("MERGED")),
      pullRequests: { env_1: linkedPr(25_337, "merged") },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    await advance(120_000);

    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { state: "merged" } },
      kind: "ok",
    });
    run.controller.abort();
  });

  it("refreshes a closed PR again when bb reports it open again 15 minutes later", async () => {
    const pullRequests = { env_1: linkedPr(25_337, "closed") };
    const harness = await setup({
      host: pages(withPrState("CLOSED")),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    pullRequests.env_1 = linkedPr(25_337, "open");
    await advance(14 * 60_000);
    expect(overviewRefreshes(harness)).toHaveLength(1);

    await advance(60_000);
    expect(overviewRefreshes(harness)).toHaveLength(2);
    run.controller.abort();
  });

  it("replaces a closed PR during background polling when a replacement PR opens on the same branch", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(417, "open") };
    let pr417State: "OPEN" | "CLOSED" = "OPEN";
    let refreshes = 0;
    const harness = await setup({
      host: (call) =>
        (call.input as { number?: number }).number === 420
          ? pages(withPr(420, "OPEN"))(call)
          : pages(withPr(417, pr417State))(call),
      onRefreshPullRequest: (environmentId) => {
        if (environmentId !== "env_1") {
          return;
        }
        refreshes += 1;
        pullRequests.env_1 = refreshes === 1 ? linkedPr(417, "closed") : linkedPr(420, "open");
      },
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    pr417State = "CLOSED";
    await advance(60_000);

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 420, state: "open" } },
      kind: "ok",
    });
    expect(metadataUpdates(harness).at(-1)).toMatchObject({
      set: {
        prSummary: expect.objectContaining({
          pr: expect.objectContaining({ number: 420, state: "open" }),
        }),
      },
      threadId: "thr_1",
    });
    run.controller.abort();
  });

  it("makes no PR lookup or GitHub call after bb's PR lookup is rate limited, until the reset time", async () => {
    const pullRequests: Record<string, PullRequestResult> = {
      env_1: { message: HOST_RATE_LIMIT_MESSAGE, outcome: "unavailable" },
    };
    const resetAt = Date.now() + 12 * 60_000;
    const lookups: string[] = [];
    const harness = await setup({
      host: (call) => (call.method === "readRateLimitReset" ? { resetAt } : pages()(call)),
      pullRequests: new Proxy(pullRequests, {
        get: (target, key: string) => {
          lookups.push(key);
          return target[key];
        },
      }),
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    expect(lookups).toEqual(["env_1"]);

    pullRequests.env_1 = linkedPr(25_337);
    await advance(12 * 60_000 - 1);
    expect(lookups).toEqual(["env_1"]);
    expect(overviewRefreshes(harness)).toHaveLength(0);

    await advance(1);
    expect(lookups).toEqual(["env_1", "env_1"]);
    expect(overviewRefreshes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("keeps the global pause for a mixed unavailable, rate-limited and healthy inventory", async () => {
    const pullRequests: Record<string, PullRequestResult> = {
      env_2: { message: HOST_RATE_LIMIT_MESSAGE, outcome: "unavailable" },
      env_3: linkedPr(25_337),
    };
    const resetAt = Date.now() + 12 * 60_000;
    let state: "OPEN" | "MERGED" = "OPEN";
    const harness = await setup({
      host: (call) =>
        call.method === "readRateLimitReset" ? { resetAt } : pages(withPrState(state))(call),
      pullRequests,
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
        { environmentId: "env_3", id: "thr_3" },
      ],
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_3" })).toMatchObject({
      error: null,
      insight: { pr: { number: 25_337, state: "open" } },
      kind: "ok",
    });
    harness.sdk.stub("environments.get", ({ environmentId }: { environmentId: string }) =>
      Promise.try(() => {
        if (environmentId === "env_1") {
          throw new Error("HTTP 409: Environment unavailable");
        }
        return { hostId: "host-1" };
      }),
    );
    vi.advanceTimersByTime(60_000);
    state = "MERGED";
    const run = harness.behavior.runService("pr-poller");
    try {
      await settle();
      expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_3" })).toMatchObject({
        error: "rate limited",
        insight: { pr: { number: 25_337, state: "open" } },
        kind: "ok",
      });
      await advance(resetAt - Date.now() - 1);
      expect(overviewRefreshes(harness)).toHaveLength(1);
      expect(metadataUpdates(harness)).toHaveLength(1);

      pullRequests.env_2 = { outcome: "absent" };
      await advance(1);
      expect(metadataUpdates(harness)).toContainEqual({
        pluginId: "github-insight",
        set: {
          prSummary: expect.objectContaining({
            error: null,
            pr: {
              number: 25_337,
              state: "merged",
              url: "https://github.com/collibra/frontend/pull/25337",
            },
          }),
        },
        threadId: "thr_3",
      });
      expect(await harness.kv.get("insight:collibra/frontend#25337")).toMatchObject({
        reading: { insight: { pr: { number: 25_337, state: "merged" } } },
      });
    } finally {
      run.controller.abort();
      await run.done;
    }
  });

  it("waits until the reset time after a rate limit", async () => {
    let host: (call: HostCall) => unknown = rateLimitedWithReset;
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    host = pages();
    await advance(10 * 60_000 - 1);
    expect(overviewRefreshes(harness)).toHaveLength(1);

    await advance(1);
    expect(overviewRefreshes(harness)).toHaveLength(2);
    run.controller.abort();
  });

  it("waits 5 minutes after a rate limit without a reset time", async () => {
    let host: (call: HostCall) => unknown = rateLimitedWithoutReset;
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    host = pages();
    await advance(5 * 60_000 - 1);
    expect(overviewRefreshes(harness)).toHaveLength(1);

    await advance(1);
    expect(overviewRefreshes(harness)).toHaveLength(2);
    run.controller.abort();
  });

  it("keeps the latest reset time when refreshes in one poll disagree", async () => {
    const threads = [1, 2].map((index) => ({
      environmentId: `env_${index}`,
      id: `thr_${index}`,
    }));
    let host = rateLimitByPullRequest;
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(1), env_2: linkedPr(2) },
      threads,
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    host = pages();
    await advance(10 * 60_000);

    expect(overviewRefreshes(harness)).toHaveLength(2);
    run.controller.abort();
  });

  it("lets the user refresh while the poller waits on a rate limit", async () => {
    let host: (call: HostCall) => unknown = rateLimitedWithoutReset;
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();
    host = pages();

    const result = await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(result).toMatchObject({ error: null, kind: "ok" });
    run.controller.abort();
  });

  it("does not call GitHub for a newly opened tab while the poller waits on a rate limit", async () => {
    const harness = await setup({
      host: () => failed({ kind: "rate_limited", resetAt: null }),
      pullRequests: { env_1: linkedPr(1), env_2: linkedPr(2) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
      ],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();
    const callsBefore = harness.experimental_hostRpcCalls.length;

    const result = await harness.behavior.callRpc("getInsight", { threadId: "thr_2" });

    expect(result).toEqual({ kind: "error", message: "rate limited" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(callsBefore);
    run.controller.abort();
  });

  it("tells a thread that joins a running refresh when it finishes", async () => {
    let finish: () => void = noop;
    const harness = await setup({
      host: (call) => {
        const { after } = call.input as { after?: string | null };
        if (after !== null) {
          return pages()(call);
        }
        return (() => {
          const { promise: pendingPromise3, resolve, reject: fail3 } = Promise.withResolvers();
          try {
            finish = () => resolve(pages()(call));
          } catch (error) {
            fail3(error);
          }
          return pendingPromise3;
        })();
      },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_1", id: "thr_2" },
      ],
    });
    const first = harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    await settle();
    const second = harness.behavior.callRpc("refresh", { threadId: "thr_2" });
    await settle();

    finish();
    await Promise.all([first, second]);

    expect(harness.realtimeSignals).toEqual([
      {
        channel: "insight.updated",
        payload: { prKeys: ["collibra/frontend#25337"], threadIds: ["thr_1", "thr_2"] },
      },
    ]);
  });

  it("skips the rest of a poll once GitHub rate-limits it", async () => {
    const threads = [1, 2, 3, 4, 5, 6].map((index) => ({
      environmentId: `env_${index}`,
      id: `thr_${index}`,
    }));
    const harness = await setup({
      host: () => failed({ kind: "rate_limited", resetAt: null }),
      pullRequests: Object.fromEntries(
        threads.map((thread, index) => [thread.environmentId, linkedPr(index + 1)]),
      ),
      threads,
    });

    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(4);
    run.controller.abort();
  });

  it("ends when the plugin stops", async () => {
    const harness = await setup({ threads: [] });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    await expect(run.done).resolves.toBeUndefined();
  });
});

const goIdle = async function goIdle(harness: Awaited<ReturnType<typeof setup>>, threadId: string) {
  await harness.behavior.emitThreadEvent("thread.idle", {
    lastAssistantText: null,
    thread: makeThreadResponse({ id: threadId }),
  });
  await settle();
};

describe("refresh on idle", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date("2026-09-24T10:00:00Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
  });

  it("refreshes the PR and writes the summary when its thread goes idle", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");

    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(metadataUpdates(harness)).toEqual([
      expect.objectContaining({
        set: { prSummary: expect.objectContaining({ version: 1 }) },
        threadId: "thr_1",
      }),
    ]);
  });

  it("joins a poll of the same PR instead of fetching again", async () => {
    let release: () => void = noop;
    const answer = pages();
    const harness = await setup({
      host: (call) => {
        if (overviewRefreshes(harness).length > 1 || call.method !== "fetchOverviewPage") {
          return answer(call);
        }
        return (() => {
          const { promise: pendingPromise4, resolve, reject: fail4 } = Promise.withResolvers();
          try {
            release = () => resolve(answer(call));
          } catch (error) {
            fail4(error);
          }
          return pendingPromise4;
        })();
      },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    await goIdle(harness, "thr_1");
    release();
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("tries once more after 10 seconds when bb links the PR late", async () => {
    const pullRequests: Record<string, PullRequestResult> = {};
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");
    pullRequests.env_1 = linkedPr(25_337);
    await advance(9999);
    expect(overviewRefreshes(harness)).toHaveLength(0);

    await advance(1);
    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("finds the PR an agent opened while bb's earlier no-PR answer is still stored", async () => {
    const pullRequests: Record<string, PullRequestResult> = {};
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toEqual({
      kind: "no_pr",
    });

    pullRequests.env_1 = linkedPr(25_337);
    await goIdle(harness, "thr_1");

    expect(overviewRefreshes(harness)).toHaveLength(1);
  });

  it("forces a bb PR refresh on idle so a newly opened PR shows up without waiting 10 seconds", async () => {
    const pullRequests: Record<string, PullRequestResult> = {};
    const harness = await setup({
      host: pages(),
      onRefreshPullRequest: (environmentId) => {
        if (environmentId === "env_1") {
          pullRequests.env_1 = linkedPr(25_337);
        }
      },
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");

    expect(prRpcCalls(harness, "refresh")).toEqual([
      expect.objectContaining({ input: { environmentId: "env_1" } }),
    ]);
    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 25_337 } },
      kind: "ok",
    });
  });

  it("publishes insight.updated when a newly linked thread joins a cached PR with identical data", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(25_337) };
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
      ],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    const initialStored = await harness.kv.get("insight:collibra/frontend#25337");

    vi.advanceTimersByTime(5000);
    pullRequests.env_2 = linkedPr(25_337);
    await goIdle(harness, "thr_2");

    expect(harness.realtimeSignals).toEqual([
      {
        channel: "insight.updated",
        payload: { prKeys: ["collibra/frontend#25337"], threadIds: ["thr_1"] },
      },
      {
        channel: "insight.updated",
        payload: { prKeys: ["collibra/frontend#25337"], threadIds: ["thr_1", "thr_2"] },
      },
    ]);
    expect(await harness.kv.get("insight:collibra/frontend#25337")).toEqual(initialStored);
  });

  it("stops after the second try when bb still links no PR", async () => {
    const harness = await setup({
      host: pages(),
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");
    await advance(60_000);

    expect(prRpcCalls(harness, "refresh")).toHaveLength(2);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(2);
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("makes no GitHub request while the service waits on a rate limit", async () => {
    const harness = await setup({
      host: () => failed({ kind: "rate_limited", resetAt: null }),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();
    const callsBefore = harness.experimental_hostRpcCalls.length;

    await goIdle(harness, "thr_1");

    expect(harness.experimental_hostRpcCalls).toHaveLength(callsBefore);
    run.controller.abort();
  });

  it("makes no GitHub request for a PR that is merged on GitHub and on bb", async () => {
    const harness = await setup({
      host: pages(withPrState("MERGED")),
      pullRequests: { env_1: linkedPr(25_337, "merged") },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    await goIdle(harness, "thr_1");

    expect(overviewRefreshes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("logs a warning and does not throw when bb cannot read the PR", async () => {
    const harness = await setup({
      pullRequests: {
        env_1: { message: "gh is not signed in", outcome: "unavailable" } as PullRequestResult,
      },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const { errors } = await harness.behavior.emitThreadEvent("thread.idle", {
      lastAssistantText: null,
      thread: makeThreadResponse({ id: "thr_1" }),
    });
    await settle();

    expect(errors).toEqual([]);
    expect(harness.logEntries).toContainEqual({
      level: "warn",
      message: "PR refresh on idle for thread thr_1 failed: gh is not signed in",
    });
  });

  it("does not try again after the plugin unloads during the wait", async () => {
    const harness = await setup({
      host: pages(),
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");
    await harness.dispose();
    await advance(10_000);

    expect(prRpcCalls(harness, "refresh")).toHaveLength(1);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(1);
  });

  it("batches multi-environment polls into one pullRequests RPC per cycle", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: {
        env_1: linkedPr(101),
        env_2: linkedPr(102),
        env_3: { outcome: "absent" },
      },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
        { environmentId: "env_3", id: "thr_3" },
      ],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);
    const firstCall = harness.sdk.callsTo("plugins.callRpc")[0]?.[0] as
      | { input: { keys: string[] } }
      | undefined;
    expect(firstCall?.input.keys.toSorted()).toEqual(["env_1", "env_2", "env_3"]);
    run.controller.abort();
  });

  it("reuses a cached PR lookup on idle without re-querying bb--github-pr-status", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);

    await goIdle(harness, "thr_1");

    expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(1);
    expect(overviewRefreshes(harness)).toHaveLength(2);
  });

  it("skips the idle retry when an environment has no git remotes", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: {
        env_1: { message: "gh pr view failed: no git remotes found", outcome: "unavailable" },
      },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await goIdle(harness, "thr_1");
    await advance(60_000);
    await goIdle(harness, "thr_1");

    expect(prRpcCalls(harness, "refresh")).toHaveLength(1);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(1);
  });

  it("deduplicates concurrent idle retries on the same environment and updates both threads", async () => {
    const pullRequests: Record<string, PullRequestResult> = {};
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_1", id: "thr_2" },
      ],
    });

    await goIdle(harness, "thr_1");
    await advance(2000);
    await goIdle(harness, "thr_2");
    expect(prRpcCalls(harness, "refresh")).toHaveLength(1);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(1);

    pullRequests.env_1 = linkedPr(25_337);
    await advance(8000);

    expect(prRpcCalls(harness, "refresh")).toHaveLength(2);
    expect(prRpcCalls(harness, "pullRequests")).toHaveLength(2);
    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(
      metadataUpdates(harness)
        .map((update) => update.threadId)
        .toSorted(),
    ).toEqual(["thr_1", "thr_2"]);
  });

  it("writes the summary for a second thread that goes idle while an idle GraphQL fetch is already running", async () => {
    let release: () => void = noop;
    const answer = pages();
    const harness = await setup({
      host: (call) => {
        if (
          call.method !== "fetchOverviewPage" ||
          (call.input as { after: string | null }).after !== null
        ) {
          return answer(call);
        }
        return (() => {
          const { promise, resolve, reject } = Promise.withResolvers();
          try {
            release = () => resolve(answer(call));
          } catch (error) {
            reject(error);
          }
          return promise;
        })();
      },
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_1", id: "thr_2" },
      ],
    });

    await goIdle(harness, "thr_1");
    await goIdle(harness, "thr_2");
    release();
    await settle();

    expect(overviewRefreshes(harness)).toHaveLength(1);
    expect(
      metadataUpdates(harness)
        .map((update) => update.threadId)
        .toSorted(),
    ).toEqual(["thr_1", "thr_2"]);
  });

  it("discovers a new PR on idle when a worktree previously had a cached merged PR", async () => {
    const pullRequests: Record<string, PullRequestResult> = {
      env_1: linkedPr(1, "merged"),
    };
    const harness = await setup({
      host: (call) =>
        (call.input as { number?: number }).number === 1
          ? pages(withPrState("MERGED"))(call)
          : pages()(call),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    pullRequests.env_1 = linkedPr(2, "open");
    await goIdle(harness, "thr_1");

    expect(overviewRefreshes(harness)).toHaveLength(2);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 25_337, state: "open" } },
      kind: "ok",
    });
  });

  it("replaces a cached open PR on idle when a turn closes it and opens a new PR on the same branch", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(417, "open") };
    let pr417State: "OPEN" | "CLOSED" = "OPEN";
    let refreshes = 0;
    const harness = await setup({
      host: (call) =>
        (call.input as { number?: number }).number === 420
          ? pages(withPr(420, "OPEN"))(call)
          : pages(withPr(417, pr417State))(call),
      onRefreshPullRequest: (environmentId) => {
        if (environmentId !== "env_1") {
          return;
        }
        refreshes += 1;
        pullRequests.env_1 = refreshes === 1 ? linkedPr(417, "closed") : linkedPr(420, "open");
      },
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 417, state: "open" } },
      kind: "ok",
    });

    pr417State = "CLOSED";
    await goIdle(harness, "thr_1");

    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 420, state: "open" } },
      kind: "ok",
    });
    expect(metadataUpdates(harness).at(-1)).toMatchObject({
      set: {
        prSummary: expect.objectContaining({
          pr: expect.objectContaining({ number: 420, state: "open" }),
        }),
      },
      threadId: "thr_1",
    });
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "insight.updated",
      payload: { prKeys: ["collibra/frontend#420"], threadIds: ["thr_1"] },
    });

    const updatesBeforeOldPrRefresh = metadataUpdates(harness).length;
    await harness.behavior.callRpc("refreshPrInsight", {
      number: 417,
      owner: "collibra",
      repo: "frontend",
    });
    expect(metadataUpdates(harness)).toHaveLength(updatesBeforeOldPrRefresh);
  });

  it("retries once after 10 seconds on idle when a closed PR is replaced shortly after the turn", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(417, "closed") };
    const harness = await setup({
      host: (call) =>
        (call.input as { number?: number }).number === 420
          ? pages(withPr(420, "OPEN"))(call)
          : pages(withPr(417, "CLOSED"))(call),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    await goIdle(harness, "thr_1");
    pullRequests.env_1 = linkedPr(420, "open");
    await advance(9999);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 417, state: "closed" } },
      kind: "ok",
    });

    await advance(1);
    expect(await harness.behavior.callRpc("getInsight", { threadId: "thr_1" })).toMatchObject({
      insight: { pr: { number: 420, state: "open" } },
      kind: "ok",
    });

    const updatesBeforeOldPrRefresh = metadataUpdates(harness).length;
    await harness.behavior.callRpc("refreshPrInsight", {
      number: 417,
      owner: "collibra",
      repo: "frontend",
    });
    expect(metadataUpdates(harness)).toHaveLength(updatesBeforeOldPrRefresh);
  });
});

describe("prSummary metadata", () => {
  it("writes the summary to the metadata of every thread on the PR", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T10:00:00Z"), toFake: ["Date"] });
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337), env_2: linkedPr(25_337) },
      threads: [
        { environmentId: "env_1", id: "thr_1" },
        { environmentId: "env_2", id: "thr_2" },
      ],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    expect(metadataUpdates(harness)).toEqual(
      ["thr_1", "thr_2"].map((threadId) => ({
        pluginId: "github-insight",
        set: {
          prSummary: expect.objectContaining({
            error: null,
            pr: {
              number: 25_337,
              state: "open",
              url: "https://github.com/collibra/frontend/pull/25337",
            },
            updatedAt: "2026-09-24T10:00:00.000Z",
            version: 1,
          }),
        },
        threadId,
      })),
    );
    run.controller.abort();
  });

  it("does not write when a refresh finds the same summary", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(metadataUpdates(harness)).toHaveLength(1);
  });

  it("writes the newer refresh time every 30 minutes when the data stays the same", async () => {
    vi.useFakeTimers({
      now: new Date("2026-09-24T10:00:00Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await settle();
    expect(metadataUpdates(harness)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(metadataUpdates(harness)).toHaveLength(2);
    expect(metadataUpdates(harness)[1]).toMatchObject({
      set: { prSummary: { updatedAt: "2026-09-24T10:30:00.000Z" } },
    });
    run.controller.abort();
  });

  it("keeps the last good data and sets the error when a refresh fails", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T10:00:00Z"), toFake: ["Date"] });
    let host: (call: HostCall) => unknown = pages();
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    vi.setSystemTime(new Date("2026-09-24T10:05:00Z"));
    host = () => failed({ kind: "rate_limited", resetAt: null });

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    const [good, failing] = metadataUpdates(harness).map((update) => update.set?.prSummary);
    expect(failing).toEqual({ ...good, error: "rate limited" });
  });

  it("puts a fixed error text in the summary instead of raw gh output", async () => {
    let host: (call: HostCall) => unknown = pages();
    const harness = await setup({
      host: (call) => host(call),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    host = () => failed({ kind: "failed", message: "HTTP 502 from api.github.com" });

    const result = await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(result).toMatchObject({ error: "HTTP 502 from api.github.com" });
    expect(metadataUpdates(harness)[1]?.set?.prSummary.error).toBe("refresh failed");
  });

  it("removes the old summary when the first refresh of a thread's new PR fails", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(1) };
    const harness = await setup({
      host: (call) =>
        (call.input as { number?: number }).number === 2
          ? failed({ kind: "gh_logged_out" })
          : pages()(call),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    pullRequests.env_1 = linkedPr(2);

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(metadataUpdates(harness)[1]).toEqual({
      pluginId: "github-insight",
      remove: ["prSummary"],
      threadId: "thr_1",
    });
  });

  it("removes the summary once when bb no longer links a PR to the thread", async () => {
    vi.useFakeTimers({
      now: new Date("2026-09-24T10:00:00Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(25_337) };
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const run = harness.behavior.runService("pr-poller");
    await settle();

    pullRequests.env_1 = { outcome: "absent" };
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();

    expect(metadataUpdates(harness).slice(1)).toEqual([
      { pluginId: "github-insight", remove: ["prSummary"], threadId: "thr_1" },
    ]);
    run.controller.abort();
  });

  it("removes the summary of a thread without an environment", async () => {
    const harness = await setup({ threads: [{ environmentId: null, id: "thr_1" }] });

    const run = harness.behavior.runService("pr-poller");
    await settle();
    run.controller.abort();

    expect(metadataUpdates(harness)).toEqual([
      { pluginId: "github-insight", remove: ["prSummary"], threadId: "thr_1" },
    ]);
  });

  it("keeps the summary when bb cannot read the PR", async () => {
    const pullRequests: Record<string, PullRequestResult> = { env_1: linkedPr(25_337) };
    const harness = await setup({
      host: pages(),
      pullRequests,
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    pullRequests.env_1 = { message: "gh not found", outcome: "unavailable" };

    await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(metadataUpdates(harness)).toHaveLength(1);
  });

  it("still returns the insight when the metadata write fails", async () => {
    const harness = await setup({
      host: pages(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    harness.sdk.stub("threads.updatePluginMetadata", () =>
      Promise.try(() => {
        throw new Error("HTTP 500");
      }),
    );

    const result = await harness.behavior.callRpc("refresh", { threadId: "thr_1" });

    expect(result).toMatchObject({ error: null, kind: "ok" });
  });
});

const recordedReviewHost = function recordedReviewHost({ method }: HostCall) {
  if (method === "fetchPrFiles") {
    return ok(prFiles[0]);
  }
  if (method === "fetchReviewThreads") {
    return ok(reviewThreads);
  }
  if (method === "fetchPrHead") {
    return ok(prHeadResponse());
  }
  throw new Error(`unexpected host call ${method}`);
};

const DRAFT_FILE = "apps/shell/e2e/utils/elements/createTreeGrid.ts";

const commentDraftRow = function commentDraftRow(commitOid: string, line: number) {
  return {
    body: `Line ${line}`,
    commitOid,
    line,
    path: DRAFT_FILE,
    side: "RIGHT",
    source: "agent",
    startLine: null,
    updatedAt: 1,
    v: 1,
  };
};

const reviewWithHead = function reviewWithHead() {
  const head = { oid: "def456" };
  return {
    head,
    setup: () =>
      setup({
        host: (call) =>
          call.method === "fetchPrHead"
            ? ok(prHeadResponse({ oid: head.oid }))
            : recordedReviewHost(call),
        pullRequests: { env_1: linkedPr(25_259) },
        threads: [{ environmentId: "env_1", id: "thr_1" }],
      }),
  };
};

const reviewSignals = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.realtimeSignals.filter(({ channel }) => channel === "review.updated");

describe("getReview", () => {
  it("reports no PR and makes no GitHub call when bb links no PR", async () => {
    const harness = await setup({ threads: [{ environmentId: "env_1", id: "thr_1" }] });

    const result = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

    expect(result).toEqual({ kind: "no_pr" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("reads the PR files and review threads through the thread's host", async () => {
    const harness = await setup({
      host: recordedReviewHost,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

    const pr = { number: 25_259, owner: "collibra", repo: "frontend" };
    expect(harness.experimental_hostRpcCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostId: "host-1",
          input: { ...pr, page: 1 },
          method: "fetchPrFiles",
        }),
        expect.objectContaining({
          hostId: "host-1",
          input: { ...pr, after: null },
          method: "fetchReviewThreads",
        }),
        expect.objectContaining({ hostId: "host-1", input: pr, method: "fetchPrHead" }),
      ]),
    );
  });

  it("returns the files and places the threads on their lines", async () => {
    const harness = await setup({
      host: recordedReviewHost,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;

    if (result.kind !== "ok") {
      throw new Error(`expected ok, got ${result.kind}`);
    }
    expect(result.files.map((file) => file.path)).toEqual([
      "apps/shell/e2e/catalog/integrations/components/asset/generic-configuration/createDatabricksOutboundSyncConfigurationComponent.ts",
      "apps/shell/e2e/catalog/integrations/components/helpers/clickWithScrollHelper.ts",
      "apps/shell/e2e/utils/elements/createTreeGrid.ts",
    ]);
    expect(result.threads.placed.map(({ thread, lineNumber }) => [thread.id, lineNumber])).toEqual([
      ["PRRT_kwDOHI7l-86jxqt3", 151],
      ["PRRT_kwDOHI7l-86jxula", 46],
    ]);
    expect(result.threads.outdated.map((thread) => thread.id)).toEqual([
      "PRRT_kwDOHI7l-86jvKxS",
      "PRRT_kwDOHI7l-86jx0SN",
    ]);
  });

  it("shows review comments with the signed URLs of their attachments", async () => {
    const harness = await setup({
      host: (call: HostCall) =>
        call.method === "fetchReviewThreads"
          ? ok(reviewThreadsWithAttachment())
          : recordedReviewHost(call),
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;

    if (result.kind !== "ok") {
      throw new Error(`expected ok, got ${result.kind}`);
    }
    expect(result.threads.placed[0].thread.comments[0].body).toBe(
      `![shot](${SIGNED_ATTACHMENT_URL})`,
    );
  });

  it("returns the PR head, the comment drafts at the head and at an older commit, and the summary draft", async () => {
    const harness = await setup({
      host: recordedReviewHost,
      kv: {
        "comment:collibra/frontend#1:d_other": commentDraftRow("def456", 30),
        "comment:collibra/frontend#25259:d_head": commentDraftRow("def456", 10),
        "comment:collibra/frontend#25259:d_old": commentDraftRow("abc123", 20),
        "summary:collibra/frontend#25259": {
          body: "Two issues",
          source: "agent",
          updatedAt: 1,
          v: 1,
        },
      },
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;

    if (result.kind !== "ok") {
      throw new Error(`expected ok, got ${result.kind}`);
    }
    expect(result.head).toEqual({
      oid: "def456",
      prNodeId: "PR_kwDOUoz3mM8AAAABGSCovQ",
      state: "OPEN",
      viewerIsAuthor: false,
      viewerReview: null,
    });
    expect(result.commentDrafts.map(({ id, commitOid }) => [id, commitOid])).toEqual([
      ["d_head", "def456"],
      ["d_old", "abc123"],
    ]);
    expect(result.summaryDraft).toEqual({ body: "Two issues", source: "agent", updatedAt: 1 });
  });

  it("returns no drafts when the PR has none", async () => {
    const harness = await setup({
      host: recordedReviewHost,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;

    expect(result).toMatchObject({ commentDrafts: [], kind: "ok", summaryDraft: null });
  });

  it.each(["fetchPrFiles", "fetchReviewThreads", "fetchPrHead"])(
    "names the gh failure when %s fails",
    async (failing) => {
      const harness = await setup({
        host: (call) =>
          call.method === failing ? failed({ kind: "gh_logged_out" }) : recordedReviewHost(call),
        pullRequests: { env_1: linkedPr(25_259) },
        threads: [{ environmentId: "env_1", id: "thr_1" }],
      });

      const result = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

      expect(result).toEqual({ kind: "error", message: "gh not logged in" });
    },
  );

  it("returns the stored review within a minute without a GitHub call", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-26T10:00:00Z"), toFake: ["Date"] });
    const harness = await reviewWithHead().setup();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    vi.advanceTimersByTime(59_999);

    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    await settle();

    expect(harness.experimental_hostRpcCalls).toHaveLength(3);
  });

  it("returns the stored review at once after a minute, then tells the tab GitHub changed", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-26T10:00:00Z"), toFake: ["Date"] });
    const pr = reviewWithHead();
    const harness = await pr.setup();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    pr.head.oid = "fff999";
    vi.advanceTimersByTime(60_000);

    const stale = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    await settle();
    const updated = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

    expect(stale).toMatchObject({ head: { oid: "def456" }, kind: "ok" });
    expect(reviewSignals(harness)).toEqual([
      { channel: "review.updated", payload: { threadId: "thr_1" } },
    ]);
    expect(updated).toMatchObject({ head: { oid: "fff999" }, kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(6);
  });

  it("tells the tab nothing when GitHub did not change", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-26T10:00:00Z"), toFake: ["Date"] });
    const harness = await reviewWithHead().setup();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    vi.advanceTimersByTime(60_000);

    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    await settle();

    expect(harness.experimental_hostRpcCalls).toHaveLength(6);
    expect(reviewSignals(harness)).toEqual([]);
  });

  it("reads GitHub before it answers a fresh load", async () => {
    const pr = reviewWithHead();
    const harness = await pr.setup();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    pr.head.oid = "fff999";

    const fresh = await harness.behavior.callRpc("getReview", { fresh: true, threadId: "thr_1" });

    expect(fresh).toMatchObject({ head: { oid: "fff999" }, kind: "ok" });
  });

  it("shares one GitHub read between a prefetch and the first load", async () => {
    const harness = await reviewWithHead().setup();

    await Promise.all([
      harness.behavior.callRpc("prefetchPr", { threadId: "thr_1" }),
      harness.behavior.callRpc("getReview", { threadId: "thr_1" }),
    ]);
    await settle();

    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "fetchPrHead"),
    ).toHaveLength(1);
  });

  it("reads the review in the background on a prefetch", async () => {
    const harness = await reviewWithHead().setup();

    await harness.behavior.callRpc("prefetchPr", { threadId: "thr_1" });
    await settle();
    const calls = harness.experimental_hostRpcCalls.length;
    const review = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

    expect(review).toMatchObject({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(calls);
  });
});

const threadsSeenBy = function threadsSeenBy(viewer: string) {
  const { data } = reviewThreads;
  const { pullRequest } = data.repository;
  return {
    data: {
      repository: {
        pullRequest: {
          ...pullRequest,
          reviewThreads: {
            ...pullRequest.reviewThreads,
            nodes: pullRequest.reviewThreads.nodes.map((node) => ({
              ...node,
              comments: {
                ...node.comments,
                nodes: node.comments.nodes.map((comment) => ({
                  ...comment,
                  author: { ...comment.author, __typename: "User" },
                })),
              },
            })),
          },
        },
      },
      viewer: { login: viewer },
    },
  };
};

const newCommentIdsOf = async function newCommentIdsOf(harness: Awaited<ReturnType<typeof setup>>) {
  const result = (await harness.behavior.callRpc("getReview", {
    threadId: "thr_1",
  })) as ReviewResult;
  return result.kind === "ok" ? result.newCommentIds : null;
};

const reviewedBy = function reviewedBy(viewer: string, kv: Record<string, unknown>) {
  return setup({
    host: (call: HostCall) =>
      call.method === "fetchReviewThreads" ? ok(threadsSeenBy(viewer)) : recordedReviewHost(call),
    kv,
    pullRequests: { env_1: linkedPr(25_259) },
    threads: [{ environmentId: "env_1", id: "thr_1" }],
  });
};

describe("new comments", () => {
  const MARK_KEY = "reviewed:collibra/frontend#25259";
  const SEEN_KEY = "comment-seen:v1:collibra/frontend#25259";
  const REPLIES = ["PRRC_kwDOHI7l-87xSEuq", "PRRC_kwDOHI7l-87xSFQS", "PRRC_kwDOHI7l-87xSFlT"];

  const markedAt = function markedAt(at: string) {
    return {
      [MARK_KEY]: {
        headOid: "abc",
        markedAt: Date.parse(at),
        number: 25_259,
        owner: "collibra",
        repo: "frontend",
        v: 1,
      },
    };
  };

  it("returns the replies of other people after the mark", async () => {
    const harness = await reviewedBy("a-bandziuk", markedAt("2026-09-18T15:00:00Z"));

    expect(await newCommentIdsOf(harness)).toEqual(REPLIES);
  });

  it("returns no new comments without a mark", async () => {
    const harness = await reviewedBy("a-bandziuk", {});

    expect(await newCommentIdsOf(harness)).toEqual([]);
  });

  it("skips the comments of the viewer", async () => {
    const harness = await reviewedBy("RuslanPleskunCollibra", markedAt("2026-09-18T15:00:00Z"));

    expect(await newCommentIdsOf(harness)).toEqual([]);
  });

  it("saves seen comments, so the next load leaves them out", async () => {
    const harness = await reviewedBy("a-bandziuk", markedAt("2026-09-18T15:00:00Z"));

    const saved = await harness.behavior.callRpc("markCommentsSeen", {
      commentIds: [REPLIES[0]],
      threadId: "thr_1",
    });

    expect(saved).toEqual({ kind: "ok" });
    expect(await harness.kv.get(SEEN_KEY)).toEqual({ ids: [REPLIES[0]], v: 1 });
    expect(await newCommentIdsOf(harness)).toEqual(REPLIES.slice(1));
  });

  it("rejects seen comments for a thread without a PR", async () => {
    const harness = await setup({ threads: [{ environmentId: "env_1", id: "thr_1" }] });

    expect(
      await harness.behavior.callRpc("markCommentsSeen", { commentIds: ["c1"], threadId: "thr_1" }),
    ).toEqual({ kind: "error", message: "No pull request for this thread" });
  });
});

const twoThreadsOnOnePr = function twoThreadsOnOnePr(kv: Record<string, unknown> = {}) {
  return setup({
    host: recordedReviewHost,
    kv,
    pullRequests: { env_1: linkedPr(25_259), env_2: linkedPr(25_259) },
    threads: [
      { environmentId: "env_1", id: "thr_1" },
      { environmentId: "env_2", id: "thr_2" },
    ],
  });
};

describe("viewed marks", () => {
  const KEY = "viewed:v1:collibra/frontend#25259";

  it("returns the stored marks of the PR with the review, and not the marks of another PR", async () => {
    const harness = await twoThreadsOnOnePr({
      [KEY]: { marks: { "a.ts": "1:aa" }, v: 1 },
      "viewed:v1:collibra/frontend#1": { marks: { "b.ts": "1:bb" }, v: 1 },
    });

    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;

    expect(result).toMatchObject({ kind: "ok", viewedMarks: { "a.ts": "1:aa" } });
  });

  it("saves marks under the PR, so another thread on the same PR reads them", async () => {
    const harness = await twoThreadsOnOnePr();

    const saved = await harness.behavior.callRpc("updateViewed", {
      remove: [],
      set: { "a.ts": "1:aa" },
      threadId: "thr_1",
    });
    const result = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_2",
    })) as ReviewResult;

    expect(saved).toEqual({ kind: "ok" });
    expect(await harness.kv.get(KEY)).toEqual({ marks: { "a.ts": "1:aa" }, v: 1 });
    expect(result).toMatchObject({ kind: "ok", viewedMarks: { "a.ts": "1:aa" } });
  });

  it("removes marks", async () => {
    const harness = await twoThreadsOnOnePr({
      [KEY]: { marks: { "a.ts": "1:aa", "b.ts": "1:bb" }, v: 1 },
    });

    await harness.behavior.callRpc("updateViewed", {
      remove: ["a.ts"],
      set: {},
      threadId: "thr_1",
    });

    expect(await harness.kv.get(KEY)).toEqual({ marks: { "b.ts": "1:bb" }, v: 1 });
  });

  it("reports an error and makes no GitHub call when bb links no PR", async () => {
    const harness = await setup({ threads: [{ environmentId: "env_1", id: "thr_1" }] });

    const result = await harness.behavior.callRpc("updateViewed", {
      remove: [],
      set: { "a.ts": "1:aa" },
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "No pull request for this thread" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("does not publish a review update", async () => {
    const harness = await twoThreadsOnOnePr();

    await harness.behavior.callRpc("updateViewed", {
      remove: [],
      set: { "a.ts": "1:aa" },
      threadId: "thr_1",
    });

    expect(harness.realtimeSignals).toHaveLength(0);
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });
});

const replyResponse = function replyResponse(state: "SUBMITTED" | "PENDING") {
  return ok({ data: { addPullRequestReviewThreadReply: { comment: { id: "PRRC_1", state } } } });
};

const writes = function writes(harness: Awaited<ReturnType<typeof setup>>) {
  return harness.experimental_hostRpcCalls
    .filter(({ method }) => method === "replyToThread" || method === "setThreadResolved")
    .map(({ method, input, hostId }) => ({ hostId, input, method }));
};

const writeHost = function writeHost(results: { reply?: unknown; resolve?: unknown } = {}) {
  const overview = pages();
  return (call: HostCall) => {
    if (call.method === "replyToThread") {
      return results.reply ?? replyResponse("SUBMITTED");
    }
    if (call.method === "setThreadResolved") {
      return results.resolve ?? ok({ data: {} });
    }
    if (call.method === "fetchOverviewPage" || call.method === "fetchCheckRunDetails") {
      return overview(call);
    }
    throw new Error(`unexpected host call ${call.method}`);
  };
};

const setupForReply = function setupForReply(host = writeHost()) {
  return setup({
    host,
    pullRequests: { env_1: linkedPr(25_259) },
    threads: [{ environmentId: "env_1", id: "thr_1" }],
  });
};

describe("reply and resolve", () => {
  const REVIEW_THREAD = "PRRT_kwDOHI7l-86jxula";
  const BODY = 'Fixed in "abc123"\nThanks';

  it("posts the reply through the thread's host and makes no other write", async () => {
    const harness = await setupForReply();

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: false,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
    expect(writes(harness)).toEqual([
      { hostId: "host-1", input: { body: BODY, threadId: REVIEW_THREAD }, method: "replyToThread" },
    ]);
  });

  it("posts the reply and then resolves the thread on 'Post + resolve'", async () => {
    const harness = await setupForReply();

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
    expect(writes(harness).map(({ method, input }) => [method, input])).toEqual([
      ["replyToThread", { body: BODY, threadId: REVIEW_THREAD }],
      ["setThreadResolved", { resolved: true, threadId: REVIEW_THREAD }],
    ]);
  });

  it("reports a failed post and does not resolve", async () => {
    const harness = await setupForReply(
      writeHost({ reply: failed({ kind: "failed", message: "Could not resolve to a node" }) }),
    );

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "post_failed", message: "Could not resolve to a node" });
    expect(writes(harness).map(({ method }) => method)).toEqual(["replyToThread"]);
  });

  it("keeps the posted reply and reports the error when the resolve after it fails", async () => {
    const harness = await setupForReply(writeHost({ resolve: failed({ kind: "gh_logged_out" }) }));

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "posted",
      pendingReviewUrl: null,
      resolveError: "gh not logged in",
    });
  });

  it("keeps the posted reply when the resolve after it throws", async () => {
    const harness = await setupForReply(({ method }) => {
      if (method === "replyToThread") {
        return replyResponse("SUBMITTED");
      }
      throw new Error("host call timed out");
    });

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "posted",
      pendingReviewUrl: null,
      resolveError: expect.stringContaining("host call timed out"),
    });
  });

  it("reports the reply as posted when GitHub's response has an unknown shape", async () => {
    const harness = await setupForReply(writeHost({ reply: ok({ data: null }) }));

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: false,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
  });

  it("links the PR when GitHub puts the reply in the user's pending review", async () => {
    const harness = await setupForReply(writeHost({ reply: replyResponse("PENDING") }));

    const result = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: false,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "posted",
      pendingReviewUrl: "https://github.com/collibra/frontend/pull/25259",
      resolveError: null,
    });
  });

  it("does not write when the thread has no PR", async () => {
    const harness = await setup({
      host: writeHost(),
      threads: [{ environmentId: null, id: "thr_1" }],
    });

    const reply = await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });
    const resolve = await harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(reply).toEqual({ kind: "post_failed", message: "No pull request for this thread" });
    expect(resolve).toEqual({ kind: "error", message: "No pull request for this thread" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it.each([true, false])("sets the thread resolved to %s", async (resolved) => {
    const harness = await setupForReply();

    const result = await harness.behavior.callRpc("setResolved", {
      resolved,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(writes(harness)).toEqual([
      {
        hostId: "host-1",
        input: { resolved, threadId: REVIEW_THREAD },
        method: "setThreadResolved",
      },
    ]);
  });

  it("writes the new PR summary before the resolve returns", async () => {
    const harness = await setupForReply();

    await harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(metadataUpdates(harness)).toEqual([
      expect.objectContaining({
        set: { prSummary: expect.objectContaining({ version: 1 }) },
        threadId: "thr_1",
      }),
    ]);
  });

  it("reads the PR again after the resolve when a refresh was already running", async () => {
    let releaseFirst: () => void = noop;
    const write = writeHost();
    const harness = await setupForReply((call) => {
      const firstPage =
        call.method === "fetchOverviewPage" &&
        (call.input as { after: string | null }).after === null;
      if (!firstPage || overviewRefreshes(harness).length > 1) {
        return write(call);
      }
      return (() => {
        const { promise: pendingPromise5, resolve, reject: fail5 } = Promise.withResolvers();
        try {
          releaseFirst = () => resolve(write(call));
        } catch (error) {
          fail5(error);
        }
        return pendingPromise5;
      })();
    });
    const running = harness.behavior.callRpc("refresh", { threadId: "thr_1" });
    await settle();

    const resolving = harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });
    await settle();
    releaseFirst();
    await Promise.all([running, resolving]);

    const refreshes = overviewRefreshes(harness);
    expect(
      harness.experimental_hostRpcCalls
        .filter((call) => call.method === "setThreadResolved" || refreshes.includes(call))
        .map((call) => call.method),
    ).toEqual(["fetchOverviewPage", "setThreadResolved", "fetchOverviewPage"]);
  });

  it("writes the new PR summary before a post and resolve returns", async () => {
    const harness = await setupForReply();

    await harness.behavior.callRpc("reply", {
      body: BODY,
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(metadataUpdates(harness)).toHaveLength(1);
  });

  it("reports a failed resolve", async () => {
    const harness = await setupForReply(
      writeHost({ resolve: failed({ kind: "rate_limited", resetAt: null }) }),
    );

    const result = await harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "rate limited" });
  });
});

describe("getDrafts", () => {
  const OPEN_THREAD = "PRRT_kwDOHI7l-86jxula";
  const RESOLVED_THREAD = "PRRT_kwDOHI7l-86jvKxS";
  const replyDraft = { body: "Reply", source: "agent", updatedAt: 1 };
  const KV = {
    "comment:collibra/frontend#25259:d1": commentDraftRow("def456", 10),
    "summary:collibra/frontend#25259": { body: "Summary", source: "agent", updatedAt: 1, v: 1 },
    [`draft:collibra/frontend#25259:${OPEN_THREAD}`]: replyDraft,
    [`draft:collibra/frontend#25259:${RESOLVED_THREAD}`]: replyDraft,
  };

  const setupWithPr = function setupWithPr() {
    return setup({
      host: recordedReviewHost,
      kv: KV,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };

  it("returns the drafts of open threads from the last load, without a GitHub call", async () => {
    const harness = await setupWithPr();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    const reads = harness.experimental_hostRpcCalls.length;

    const result = await harness.behavior.callRpc("getDrafts", { threadId: "thr_1" });

    expect(result).toEqual({
      commentDrafts: [{ ...commentDraftRow("def456", 10), id: "d1", v: undefined }],
      draftMedia: {},
      drafts: { [OPEN_THREAD]: replyDraft },
      kind: "ok",
      summaryDraft: { body: "Summary", source: "agent", updatedAt: 1 },
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(reads);
  });

  it("loads the PR from GitHub once when no load has run yet", async () => {
    const harness = await setupWithPr();

    await harness.behavior.callRpc("getDrafts", { threadId: "thr_1" });
    await harness.behavior.callRpc("getDrafts", { threadId: "thr_1" });

    const heads = harness.experimental_hostRpcCalls.filter(
      ({ method }) => method === "fetchPrHead",
    );
    expect(heads).toHaveLength(1);
  });

  it("reports no PR for a thread without one", async () => {
    const harness = await setup({ threads: [{ environmentId: null, id: "thr_1" }] });

    expect(await harness.behavior.callRpc("getDrafts", { threadId: "thr_1" })).toEqual({
      kind: "no_pr",
    });
  });
});

const asset = (id: string) => `https://github.com/user-attachments/assets/${id}`;

const signed = (id: string) =>
  `https://private-user-images.githubusercontent.com/1/2-${id}.png?jwt=token-${id}`;

const renderCalls = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.experimental_hostRpcCalls.filter(({ method }) => method === "renderMarkdown");

const withImages = (line: number, ...ids: string[]) => ({
  ...commentDraftRow("def456", line),
  body: [`Line ${line}`, ...ids.map((id) => `<img alt="shot" src="${asset(id)}">`)].join("\n"),
});

describe("draft media", () => {
  const ID_A = "1bc7aa19-b5b1-40ea-95c8-ab8be878d7ba";
  const ID_B = "5676ccda-f9b1-4eb5-b1b2-b5370588b2b5";

  const setupWithDrafts = function setupWithDrafts(
    renderMarkdown: () => unknown,
    kv?: Record<string, unknown>,
  ) {
    return setup({
      host: (call) =>
        call.method === "renderMarkdown" ? renderMarkdown() : recordedReviewHost(call),
      kv: kv ?? {
        "comment:collibra/frontend#25259:d1": withImages(3, ID_A),
        "comment:collibra/frontend#25259:d2": withImages(4, ID_A, ID_B),
      },
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };

  const signedHtml = () => ({
    html: `<p><img src="${signed(ID_A)}"><img src="${signed(ID_B)}"></p>`,
    ok: true,
  });

  it("maps each attachment of the comment drafts to its signed URL with one render", async () => {
    const harness = await setupWithDrafts(signedHtml);

    const review = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;
    const drafts = (await harness.behavior.callRpc("getDrafts", {
      threadId: "thr_1",
    })) as DraftsResult;

    const expected = { [asset(ID_A)]: signed(ID_A), [asset(ID_B)]: signed(ID_B) };
    expect(review).toMatchObject({ draftMedia: expected, kind: "ok" });
    expect(drafts).toMatchObject({ draftMedia: expected, kind: "ok" });
    const calls = renderCalls(harness);
    expect(calls).toHaveLength(2);
    expect(calls[0].input).toEqual({
      owner: "collibra",
      repo: "frontend",
      text: `<img alt="" src="${asset(ID_A)}">\n<img alt="" src="${asset(ID_B)}">`,
    });
  });

  it("leaves out an attachment that GitHub did not sign", async () => {
    const harness = await setupWithDrafts(() => ({
      html: `<p><img src="${signed(ID_B)}"></p>`,
      ok: true,
    }));

    expect(await harness.behavior.callRpc("getReview", { threadId: "thr_1" })).toMatchObject({
      draftMedia: { [asset(ID_B)]: signed(ID_B) },
    });
  });

  it("loads the review with no signed URLs when rendering fails", async () => {
    const harness = await setupWithDrafts(() => ({
      failure: { kind: "failed", message: "gh: HTTP 502" },
      ok: false,
    }));

    const review = await harness.behavior.callRpc("getReview", { threadId: "thr_1" });

    expect(review).toMatchObject({ draftMedia: {}, kind: "ok" });
    expect((review as Extract<ReviewResult, { kind: "ok" }>).commentDrafts).toHaveLength(2);
  });

  it("renders nothing when no draft has an attachment", async () => {
    const harness = await setupWithDrafts(signedHtml, {
      "comment:collibra/frontend#25259:d1": commentDraftRow("def456", 3),
    });

    expect(await harness.behavior.callRpc("getReview", { threadId: "thr_1" })).toMatchObject({
      draftMedia: {},
    });
    expect(renderCalls(harness)).toEqual([]);
  });
});

const reviewHost = function reviewHost(
  reply: unknown = ok({
    data: { addPullRequestReviewThreadReply: { comment: { id: "PRRC_1", state: "SUBMITTED" } } },
  }),
) {
  return ({ method }: HostCall) => {
    if (method === "fetchPrFiles" || method === "fetchReviewThreads" || method === "fetchPrHead") {
      return recordedReviewHost({ input: null, method });
    }
    if (method === "replyToThread") {
      return reply;
    }
    if (method === "setThreadResolved") {
      return ok({ data: {} });
    }
    throw new Error(`unexpected host call ${method}`);
  };
};

const draftsOf = async function draftsOf(harness: Awaited<ReturnType<typeof setup>>) {
  const result = (await harness.behavior.callRpc("getReview", {
    threadId: "thr_1",
  })) as ReviewResult;
  if (result.kind !== "ok") {
    throw new Error(`expected ok, got ${result.kind}`);
  }
  return result.drafts;
};

const setupForTabDrafts = function setupForTabDrafts(host = reviewHost()) {
  return setup({
    host,
    pullRequests: { env_1: linkedPr(25_259) },
    threads: [{ environmentId: "env_1", id: "thr_1" }],
  });
};

describe("drafts from the tab", () => {
  const REVIEW_THREAD = "PRRT_kwDOHI7l-86jxula";

  const saveDraft = function saveDraft(harness: Awaited<ReturnType<typeof setup>>, body: string) {
    return Promise.try(() =>
      harness.behavior.callRpc("saveDraft", {
        body,
        reviewThreadId: REVIEW_THREAD,
        threadId: "thr_1",
      }),
    );
  };

  const post = function post(harness: Awaited<ReturnType<typeof setup>>, resolve: boolean) {
    return Promise.try(() =>
      harness.behavior.callRpc("reply", {
        body: "Edited",
        resolve,
        reviewThreadId: REVIEW_THREAD,
        threadId: "thr_1",
      }),
    );
  };

  it("saves the edited text as the user's draft without a GitHub write or a review update", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    const harness = await setupForTabDrafts();

    const result = await saveDraft(harness, "Edited");

    expect(result).toEqual({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    expect(harness.realtimeSignals).toHaveLength(0);
    expect(await draftsOf(harness)).toEqual({
      [REVIEW_THREAD]: { body: "Edited", source: "user", updatedAt: 1_700_000_000_000 },
    });
  });

  it.each([false, true])(
    "deletes the draft after a successful post (resolve: %s)",
    async (resolve) => {
      const harness = await setupForTabDrafts();
      await saveDraft(harness, "Edited");

      await post(harness, resolve);

      expect(await draftsOf(harness)).toEqual({});
    },
  );

  it("keeps the draft when the post fails", async () => {
    const harness = await setupForTabDrafts(reviewHost(failed({ kind: "gh_logged_out" })));
    await saveDraft(harness, "Edited");

    await post(harness, false);

    expect(Object.keys(await draftsOf(harness))).toEqual([REVIEW_THREAD]);
  });

  it("discards the draft without a GitHub write and tells the open tab", async () => {
    const harness = await setupForTabDrafts();
    await saveDraft(harness, "Edited");

    const result = await harness.behavior.callRpc("discardDraft", {
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    expect(harness.realtimeSignals).toEqual([
      { channel: "review.drafts-updated", payload: { threadId: "thr_1" } },
    ]);
    expect(await draftsOf(harness)).toEqual({});
  });

  it("does not save or discard a draft when the thread has no PR", async () => {
    const harness = await setup({
      host: reviewHost(),
      threads: [{ environmentId: null, id: "thr_1" }],
    });

    const saved = await saveDraft(harness, "Edited");
    const discarded = await harness.behavior.callRpc("discardDraft", {
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(saved).toEqual({ kind: "error", message: "No pull request for this thread" });
    expect(discarded).toEqual({ kind: "error", message: "No pull request for this thread" });
  });
});

const reviewOf = async function reviewOf(harness: Awaited<ReturnType<typeof setup>>) {
  const result = (await harness.behavior.callRpc("getReview", {
    threadId: "thr_1",
  })) as ReviewResult;
  if (result.kind !== "ok") {
    throw new Error(`expected ok, got ${result.kind}`);
  }
  return result;
};

describe("comment and summary drafts from the tab", () => {
  const KV = {
    "comment:collibra/frontend#25259:d1": commentDraftRow("abc123", 10),
    "comment:collibra/frontend#25259:d2": commentDraftRow("abc123", 20),
  };

  const setupWithPr = function setupWithPr() {
    return setup({
      host: recordedReviewHost,
      kv: KV,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves the edited body of a comment draft and keeps its anchor and commit", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("saveCommentDraft", {
      body: "Edited",
      draftId: "d1",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    const result2 = await reviewOf(harness);
    expect(result2.commentDrafts[0]).toEqual({
      ...commentDraftRow("abc123", 10),
      body: "Edited",
      id: "d1",
      source: "user",
      updatedAt: 1_700_000_000_000,
      v: undefined,
    });
  });

  it("does not create a comment draft that is gone", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("saveCommentDraft", {
      body: "Edited",
      draftId: "d9",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "Comment draft d9 is gone" });
    const result3 = await reviewOf(harness);
    expect(result3.commentDrafts.map(({ id }) => id)).toEqual(["d1", "d2"]);
  });

  it("deletes a comment draft without a GitHub write and tells the open tab", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("deleteCommentDraft", {
      draftId: "d1",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    expect(harness.realtimeSignals).toEqual([
      { channel: "review.drafts-updated", payload: { threadId: "thr_1" } },
    ]);
    const result4 = await reviewOf(harness);
    expect(result4.commentDrafts.map(({ id }) => id)).toEqual(["d2"]);
  });

  it("saves the summary draft as the user's", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("saveSummaryDraft", {
      body: "Looks good",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    const result5 = await reviewOf(harness);
    expect(result5.summaryDraft).toEqual({
      body: "Looks good",
      source: "user",
      updatedAt: 1_700_000_000_000,
    });
  });

  it("does not publish a review update for an edit, so the tab does not load GitHub again on each key press", async () => {
    const harness = await setupWithPr();

    await harness.behavior.callRpc("saveCommentDraft", {
      body: "Edited",
      draftId: "d1",
      threadId: "thr_1",
    });
    await harness.behavior.callRpc("saveSummaryDraft", { body: "Looks good", threadId: "thr_1" });

    expect(harness.realtimeSignals).toHaveLength(0);
  });

  it("does not touch drafts when the thread has no PR", async () => {
    const harness = await setup({ kv: KV, threads: [{ environmentId: null, id: "thr_1" }] });
    const noPr = { kind: "error", message: "No pull request for this thread" };

    expect(
      await harness.behavior.callRpc("saveCommentDraft", {
        body: "x",
        draftId: "d1",
        threadId: "thr_1",
      }),
    ).toEqual(noPr);
    expect(
      await harness.behavior.callRpc("deleteCommentDraft", { draftId: "d1", threadId: "thr_1" }),
    ).toEqual(noPr);
    expect(
      await harness.behavior.callRpc("saveSummaryDraft", { body: "x", threadId: "thr_1" }),
    ).toEqual(noPr);
    expect(harness.realtimeSignals).toHaveLength(0);
  });
});

const setupWithPr = function setupWithPr(
  kv: Record<string, unknown> = {},
  host = recordedReviewHost,
) {
  return setup({
    host,
    kv,
    pullRequests: { env_1: linkedPr(25_259) },
    threads: [{ environmentId: "env_1", id: "thr_1" }],
  });
};

const commentDraftsOf = async function commentDraftsOf(harness: Awaited<ReturnType<typeof setup>>) {
  const result = (await harness.behavior.callRpc("getReview", {
    threadId: "thr_1",
  })) as ReviewResult;
  if (result.kind !== "ok") {
    throw new Error(`expected ok, got ${result.kind}`);
  }
  return result.commentDrafts;
};

describe("createCommentDraft", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves an empty comment draft at the head as the user's, and tells the open tab", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("createCommentDraft", {
      line: 147,
      path: DRAFT_FILE,
      side: "LEFT",
      threadId: "thr_1",
    });

    const [draft] = await commentDraftsOf(harness);
    expect(result).toEqual({ draftId: draft.id, kind: "created" });
    expect(draft).toEqual({
      body: "",
      commitOid: "def456",
      id: expect.stringMatching(/^[a-z0-9]{8}$/u),
      line: 147,
      path: DRAFT_FILE,
      side: "LEFT",
      source: "user",
      startLine: null,
      updatedAt: 1_700_000_000_000,
    });
    expect(harness.realtimeSignals).toEqual([
      { channel: "review.drafts-updated", payload: { threadId: "thr_1" } },
    ]);
  });

  it("names the diff ranges for a line outside the diff and saves nothing", async () => {
    const harness = await setupWithPr();

    const result = await harness.behavior.callRpc("createCommentDraft", {
      line: 300,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: `Line 300 is not in the diff of ${DRAFT_FILE} on the RIGHT side. Diff ranges: 1-5, 146-154`,
    });
    expect(await commentDraftsOf(harness)).toEqual([]);
    expect(harness.realtimeSignals).toHaveLength(0);
  });

  it("refuses a new comment while comment drafts are on an older commit", async () => {
    const harness = await setupWithPr({
      "comment:collibra/frontend#25259:d1": commentDraftRow("abc123", 10),
    });

    const result = await harness.behavior.callRpc("createCommentDraft", {
      line: 3,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "1 comment draft is at commit abc123, but the PR head is def456",
    });
    const result6 = await commentDraftsOf(harness);
    expect(result6.map(({ id }) => id)).toEqual(["d1"]);
  });

  it("adds a second comment draft on a line that has one", async () => {
    const harness = await setupWithPr();
    const onLine3 = { line: 3, path: DRAFT_FILE, side: "RIGHT", threadId: "thr_1" } as const;

    await harness.behavior.callRpc("createCommentDraft", onLine3);
    await harness.behavior.callRpc("createCommentDraft", onLine3);

    const result7 = await commentDraftsOf(harness);
    expect(result7.map(({ line }) => line)).toEqual([3, 3]);
  });

  it.each([
    ["CLOSED", "Pull request is closed"],
    ["MERGED", "Pull request is merged"],
  ] as const)(
    "rejects user creation on a %s PR before checking the anchor or older drafts",
    async (state, message) => {
      const older = commentDraftRow("abc123", 10);
      const harness = await setupWithPr({ "comment:collibra/frontend#25259:d1": older }, (call) =>
        call.method === "fetchPrHead" ? ok(prHeadResponse({ state })) : recordedReviewHost(call),
      );

      const result = await harness.behavior.callRpc("createCommentDraft", {
        line: 300,
        path: DRAFT_FILE,
        side: "RIGHT",
        threadId: "thr_1",
      });

      expect(result).toEqual({ kind: "error", message });
      expect(await harness.kv.get("comment:collibra/frontend#25259:d1")).toEqual(older);
      expect(harness.realtimeSignals).toEqual([]);
    },
  );

  it("checks the anchor before older drafts and retains them on failure", async () => {
    const older = commentDraftRow("abc123", 10);
    const harness = await setupWithPr({
      "comment:collibra/frontend#25259:d1": older,
    });

    const result = await harness.behavior.callRpc("createCommentDraft", {
      line: 300,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: `Line 300 is not in the diff of ${DRAFT_FILE} on the RIGHT side. Diff ranges: 1-5, 146-154`,
    });
    expect(await harness.kv.get("comment:collibra/frontend#25259:d1")).toEqual(older);
    expect(harness.realtimeSignals).toEqual([]);
  });

  it("checks against the last loaded PR without a GitHub call", async () => {
    const harness = await setupWithPr();
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    const reads = harness.experimental_hostRpcCalls.length;

    const result = (await harness.behavior.callRpc("createCommentDraft", {
      line: 3,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    })) as CreateCommentDraftResult;

    expect(result).toEqual({ draftId: expect.stringMatching(/^[a-z0-9]{8}$/u), kind: "created" });
    if (result.kind !== "created") {
      throw new Error("expected a created draft");
    }
    expect(await harness.kv.get(`comment:collibra/frontend#25259:${result.draftId}`)).toEqual({
      body: "",
      commitOid: "def456",
      line: 3,
      path: DRAFT_FILE,
      side: "RIGHT",
      source: "user",
      startLine: null,
      updatedAt: 1_700_000_000_000,
      v: 1,
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(reads);
    expect(harness.realtimeSignals).toEqual([
      { channel: "review.drafts-updated", payload: { threadId: "thr_1" } },
    ]);
  });

  it("loads the PR from GitHub once when no load has run yet", async () => {
    const harness = await setupWithPr();
    const onLine3 = { line: 3, path: DRAFT_FILE, side: "RIGHT", threadId: "thr_1" } as const;

    await harness.behavior.callRpc("createCommentDraft", onLine3);
    await harness.behavior.callRpc("createCommentDraft", onLine3);

    const heads = harness.experimental_hostRpcCalls.filter(
      ({ method }) => method === "fetchPrHead",
    );
    expect(heads).toHaveLength(1);
  });

  it("uses the head of the newest load", async () => {
    let oid = "def456";
    const harness = await setupWithPr({}, (call) =>
      call.method === "fetchPrHead" ? ok(prHeadResponse({ oid })) : recordedReviewHost(call),
    );
    await harness.behavior.callRpc("getReview", { threadId: "thr_1" });
    oid = "fff999";
    await harness.behavior.callRpc("getReview", { fresh: true, threadId: "thr_1" });

    await harness.behavior.callRpc("createCommentDraft", {
      line: 3,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    });

    const result8 = await commentDraftsOf(harness);
    expect(result8.map(({ commitOid }) => commitOid)).toEqual(["fff999"]);
  });

  it("refuses a thread without a pull request", async () => {
    const harness = await setup({ threads: [{ environmentId: "env_1", id: "thr_1" }] });

    const result = await harness.behavior.callRpc("createCommentDraft", {
      line: 3,
      path: DRAFT_FILE,
      side: "RIGHT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "No pull request for this thread" });
  });
});

describe("submitReview", () => {
  const READS = new Set([
    "fetchPrFiles",
    "fetchReviewThreads",
    "fetchPrHead",
    "fetchOverviewPage",
    "fetchCheckRunDetails",
    "fetchReviewQueue",
  ]);
  const DRAFTS = {
    "comment:collibra/frontend#25259:d1": commentDraftRow("abc123", 10),
    "comment:collibra/frontend#25259:d2": { ...commentDraftRow("abc123", 20), startLine: 18 },
    "comment:collibra/frontend#25259:d3": commentDraftRow("abc123", 30),
    "summary:collibra/frontend#25259": {
      body: "Agent summary",
      source: "agent",
      updatedAt: 1,
      v: 1,
    },
  };
  const SUBMITTED = ok({
    data: {
      addPullRequestReview: { pullRequestReview: { id: "PRR_1", state: "APPROVED", url: "u" } },
    },
  });

  const submitHost = function submitHost(
    options: { head?: Parameters<typeof prHeadResponse>[0]; submit?: unknown } = {},
  ) {
    const overview = pages();
    return (call: HostCall) => {
      if (call.method === "fetchPrHead") {
        return ok(prHeadResponse(options.head));
      }
      if (call.method === "submitReview") {
        return options.submit ?? SUBMITTED;
      }
      if (call.method === "fetchOverviewPage" || call.method === "fetchCheckRunDetails") {
        return overview(call);
      }
      return recordedReviewHost(call);
    };
  };

  const setupForSubmission = function setupForSubmission(
    host = submitHost(),
    kv: Record<string, unknown> = DRAFTS,
  ) {
    return setup({
      host,
      kv,
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };

  const submissionWrites = function submissionWrites(harness: Awaited<ReturnType<typeof setup>>) {
    return harness.experimental_hostRpcCalls
      .filter(({ method }) => !READS.has(method))
      .map(({ method, input, hostId }) => ({ hostId, input, method }));
  };

  it("sends one review with the body, the verdict, and all comment drafts on the drafts' commit", async () => {
    const harness = await setupForSubmission();

    const result = await harness.behavior.callRpc("submitReview", {
      body: "Ship it",
      event: "APPROVE",
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "submitted" });
    expect(submissionWrites(harness)).toEqual([
      {
        hostId: "host-1",
        input: {
          body: "Ship it",
          commitOid: "abc123",
          event: "APPROVE",
          pullRequestId: "PR_kwDOUoz3mM8AAAABGSCovQ",
          threads: [
            { body: "Line 10", line: 10, path: DRAFT_FILE, side: "RIGHT", startLine: null },
            { body: "Line 20", line: 20, path: DRAFT_FILE, side: "RIGHT", startLine: 18 },
            { body: "Line 30", line: 30, path: DRAFT_FILE, side: "RIGHT", startLine: null },
          ],
        },
        method: "submitReview",
      },
    ]);
  });

  it("deletes the drafts, tells the open tab, and refreshes the PR tab after a submit", async () => {
    const harness = await setupForSubmission();

    await harness.behavior.callRpc("submitReview", {
      body: "Ship it",
      event: "APPROVE",
      threadId: "thr_1",
    });

    expect(harness.realtimeSignals).toContainEqual({
      channel: "review.updated",
      payload: { threadId: "thr_1" },
    });
    expect(metadataUpdates(harness)).toEqual([
      expect.objectContaining({
        set: { prSummary: expect.objectContaining({ version: 1 }) },
        threadId: "thr_1",
      }),
    ]);
    expect(await reviewOf(harness)).toMatchObject({ commentDrafts: [], summaryDraft: null });
  });

  it("sends the review on the PR head when there are no comment drafts", async () => {
    const harness = await setupForSubmission(submitHost(), {});

    const result = await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "APPROVE",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "submitted" });
    expect(submissionWrites(harness).map(({ input }) => input)).toEqual([
      {
        body: "",
        commitOid: "def456",
        event: "APPROVE",
        pullRequestId: "PR_kwDOUoz3mM8AAAABGSCovQ",
        threads: [],
      },
    ]);
  });

  it("marks the PR reviewed at the submitted commit, so the next queue load tracks it", async () => {
    const harness = await setupForSubmission(submitHost(), {});

    await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "APPROVE",
      threadId: "thr_1",
    });
    await settle();

    expect(
      harness.experimental_hostRpcCalls
        .filter(({ method }) => method === "fetchReviewQueue")
        .map(({ input }) => input),
    ).toEqual([{ tracked: [{ number: 25_259, owner: "collibra", repo: "frontend" }] }]);
  });

  it("keeps all drafts and names the GitHub error when the submit fails", async () => {
    const harness = await setupForSubmission(
      submitHost({ submit: failed({ kind: "gh_logged_out" }) }),
    );

    const result = await harness.behavior.callRpc("submitReview", {
      body: "Notes",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "gh not logged in", url: null });
    expect(harness.realtimeSignals).toHaveLength(0);
    const review = await reviewOf(harness);
    expect(review.commentDrafts).toHaveLength(3);
    expect(review.summaryDraft).toMatchObject({ body: "Agent summary" });
  });

  it("links the PR when the user has a pending review on GitHub", async () => {
    const pending =
      "GraphQL: User can only have one pending review per pull request (addPullRequestReview)";
    const harness = await setupForSubmission(
      submitHost({ submit: failed({ kind: "failed", message: pending }) }),
    );

    const result = await harness.behavior.callRpc("submitReview", {
      body: "Notes",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "You have a pending review on GitHub. Submit or delete it there, then submit again.",
      url: "https://github.com/collibra/frontend/pull/25259",
    });
    expect(await reviewOf(harness)).toMatchObject({
      commentDrafts: expect.arrayContaining([expect.anything()]),
    });
  });

  it.each([
    ["MERGED", "Pull request is merged"],
    ["CLOSED", "Pull request is closed"],
  ] as const)("rejects a submit on a %s PR without a GitHub write", async (state, message) => {
    const harness = await setupForSubmission(submitHost({ head: { state } }));

    const result = await harness.behavior.callRpc("submitReview", {
      body: "Notes",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message, url: null });
    expect(submissionWrites(harness)).toEqual([]);
    const result9 = await reviewOf(harness);
    expect(result9.commentDrafts).toHaveLength(3);
  });

  it("rejects Request changes without a body", async () => {
    const harness = await setupForSubmission();

    const result = await harness.behavior.callRpc("submitReview", {
      body: " ",
      event: "REQUEST_CHANGES",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "Add a summary to request changes",
      url: null,
    });
    expect(submissionWrites(harness)).toEqual([]);
  });

  it("rejects Approve on the viewer's own PR", async () => {
    const harness = await setupForSubmission(submitHost({ head: { viewerDidAuthor: true } }));

    const result = await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "APPROVE",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "On your own pull request you can only comment",
      url: null,
    });
    expect(submissionWrites(harness)).toEqual([]);
  });

  it("sends only the comment drafts with text and deletes the empty ones too", async () => {
    const harness = await setupForSubmission(submitHost(), {
      "comment:collibra/frontend#25259:d1": { ...commentDraftRow("abc123", 10), body: "  " },
      "comment:collibra/frontend#25259:d2": commentDraftRow("abc123", 20),
    });

    const result = await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "submitted" });
    expect(submissionWrites(harness).map(({ input }) => input)).toEqual([
      expect.objectContaining({
        threads: [{ body: "Line 20", line: 20, path: DRAFT_FILE, side: "RIGHT", startLine: null }],
      }),
    ]);
    const result10 = await reviewOf(harness);
    expect(result10.commentDrafts).toEqual([]);
  });

  it("rejects Comment without a body when every comment draft is empty", async () => {
    const harness = await setupForSubmission(submitHost(), {
      "comment:collibra/frontend#25259:d1": { ...commentDraftRow("abc123", 10), body: "  " },
    });

    const result = await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "Add a summary or a comment", url: null });
    expect(submissionWrites(harness)).toEqual([]);
  });

  it("rejects comment drafts on more than one commit", async () => {
    const harness = await setupForSubmission(submitHost(), {
      "comment:collibra/frontend#25259:d1": commentDraftRow("abc123", 10),
      "comment:collibra/frontend#25259:d2": commentDraftRow("def456", 20),
    });

    const result = await harness.behavior.callRpc("submitReview", {
      body: "",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message:
        "Comment drafts are on more than one commit (abc123, def456). Delete the older ones.",
      url: null,
    });
    expect(submissionWrites(harness)).toEqual([]);
  });

  it("reports the load error and makes no write when GitHub cannot be read", async () => {
    const harness = await setupForSubmission((call) =>
      call.method === "fetchPrHead" ? failed({ kind: "gh_logged_out" }) : submitHost()(call),
    );

    const result = await harness.behavior.callRpc("submitReview", {
      body: "x",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "gh not logged in", url: null });
    expect(submissionWrites(harness)).toEqual([]);
  });

  it("does not write when the thread has no PR", async () => {
    const harness = await setup({ kv: DRAFTS, threads: [{ environmentId: null, id: "thr_1" }] });

    const result = await harness.behavior.callRpc("submitReview", {
      body: "x",
      event: "COMMENT",
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "No pull request for this thread",
      url: null,
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });
});

describe("review after a write", () => {
  const REVIEW_THREAD = "PRRT_kwDOHI7l-86jxula";
  const POSTED_COMMENT = "PRRC_posted";

  const threadsAfterWrite = function threadsAfterWrite() {
    const { pullRequest } = reviewThreads.data.repository;
    const nodes = pullRequest.reviewThreads.nodes.map((node) => {
      if (node.id !== REVIEW_THREAD) {
        return node;
      }
      const [first] = node.comments.nodes;
      return {
        ...node,
        comments: {
          nodes: [...node.comments.nodes, { ...first, id: POSTED_COMMENT }],
          totalCount: node.comments.totalCount + 1,
        },
        isResolved: true,
      };
    });
    return {
      data: {
        repository: {
          pullRequest: { ...pullRequest, reviewThreads: { ...pullRequest.reviewThreads, nodes } },
        },
      },
    };
  };

  const setupGitHub = function setupGitHub() {
    const overview = pages();
    let written = false;
    return setup({
      host: (call: HostCall) => {
        if (call.method === "replyToThread") {
          written = true;
          return replyResponse("SUBMITTED");
        }
        if (call.method === "setThreadResolved" || call.method === "submitReview") {
          written = true;
          return ok({ data: {} });
        }
        if (call.method === "fetchReviewThreads") {
          return ok(written ? threadsAfterWrite() : reviewThreads);
        }
        if (call.method === "fetchOverviewPage" || call.method === "fetchCheckRunDetails") {
          return overview(call);
        }
        return recordedReviewHost(call);
      },
      pullRequests: { env_1: linkedPr(25_259) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };

  const shownThread = async function shownThread(harness: Awaited<ReturnType<typeof setup>>) {
    const { threads } = await reviewOf(harness);
    return [...threads.placed.map(({ thread }) => thread), ...threads.outdated].find(
      ({ id }) => id === REVIEW_THREAD,
    );
  };

  it("shows a posted reply on the next load", async () => {
    const harness = await setupGitHub();
    await reviewOf(harness);

    await harness.behavior.callRpc("reply", {
      body: "Done",
      resolve: false,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    const thread = await shownThread(harness);
    expect(thread?.comments.map(({ id }) => id)).toContain(POSTED_COMMENT);
  });

  it("shows a posted and resolved reply on the next load", async () => {
    const harness = await setupGitHub();
    await reviewOf(harness);

    await harness.behavior.callRpc("reply", {
      body: "Done",
      resolve: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    const thread = await shownThread(harness);
    expect(thread?.comments.map(({ id }) => id)).toContain(POSTED_COMMENT);
    expect(thread?.resolved).toBe(true);
  });

  it("shows a resolved thread on the next load", async () => {
    const harness = await setupGitHub();
    await reviewOf(harness);

    await harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(await shownThread(harness)).toMatchObject({ resolved: true });
  });

  it("shows a submitted review on the next load", async () => {
    const harness = await setupGitHub();
    await reviewOf(harness);

    await harness.behavior.callRpc("submitReview", {
      body: "Ship it",
      event: "COMMENT",
      threadId: "thr_1",
    });

    const thread = await shownThread(harness);
    expect(thread?.comments.map(({ id }) => id)).toContain(POSTED_COMMENT);
  });

  it("reads GitHub no extra time after a write when no review is kept", async () => {
    const harness = await setupGitHub();

    await harness.behavior.callRpc("setResolved", {
      resolved: true,
      reviewThreadId: REVIEW_THREAD,
      threadId: "thr_1",
    });

    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "fetchReviewThreads"),
    ).toHaveLength(0);
  });
});

const acmeApiPr = function acmeApiPr(number: number): PullRequestResult {
  const linked = linkedPr(number);
  return {
    ...linked,
    pullRequest: { ...linked.pullRequest, url: `https://github.com/acme/api/pull/${number}` },
  };
};

const teamPrPage = function teamPrPage(...nodes: unknown[]) {
  return {
    data: {
      search: { nodes, pageInfo: { endCursor: null, hasNextPage: false } },
      viewer: { login: "me" },
    },
  };
};

const queueHost = function queueHost(
  teamPage = teamPrPage(),
  trackedResponse: unknown = reviewQueue,
) {
  return ({ method, input }: HostCall) => {
    if (method === "fetchViewerTeams") {
      return ok([[{ organization: { login: "acme" }, slug: "core" }]]);
    }
    if (method === "fetchTeamPrPage") {
      return ok(teamPage);
    }
    const { tracked } = input as { tracked: unknown[] };
    return ok([tracked.length === 0 ? reviewQueue : trackedResponse]);
  };
};

const hostMethods = function hostMethods(harness: Awaited<ReturnType<typeof setup>>) {
  return harness.experimental_hostRpcCalls.map((call) => call.method);
};

const teamRequest = (number: number, reviewer: unknown) => ({
  number,
  repository: { nameWithOwner: "acme/api" },
  timelineItems: { nodes: [{ requestedReviewer: reviewer }] },
  updatedAt: "2026-10-01T10:00:00Z",
});

describe("review queue", () => {
  it("reports loading before the first load and makes no GitHub call", async () => {
    const harness = await setup({ host: queueHost(), threads: [] });

    expect(await harness.behavior.callRpc("getReviewQueue", {})).toEqual({ kind: "loading" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });

  it("loads in the review-queue service, stores and publishes the view, and serves it", async () => {
    const harness = await setup({ host: queueHost(), threads: [] });

    const run = harness.behavior.runService("review-queue");
    await settle();
    run.controller.abort();

    expect(hostMethods(harness)).toEqual([
      "fetchReviewQueue",
      "fetchViewerTeams",
      "fetchTeamPrPage",
      "fetchTeamPrPage",
      "fetchTeamPrPage",
    ]);
    const stored = await harness.behavior.callRpc("getReviewQueue", {});
    expect(stored).toMatchObject({ kind: "ok" });
    expect(harness.realtimeSignals).toEqual([{ channel: "review-queue.updated", payload: stored }]);
    expect(harness.experimental_hostRpcCalls).toHaveLength(5);
  });

  it("lists a merged PR once requested from the viewer's team, from the scan of a requested repository", async () => {
    const merged = {
      ...reviewQueueTracked.data.t0.pullRequest,
      closedAt: new Date(Date.now() - 3_600_000).toISOString(),
      mergedAt: new Date(Date.now() - 3_600_000).toISOString(),
      number: 41,
      state: "MERGED",
      url: "https://github.com/acme/api/pull/41",
    };
    const harness = await setup({
      host: queueHost(
        teamPrPage(
          teamRequest(41, { __typename: "Team", combinedSlug: "Acme/Core" }),
          teamRequest(42, { __typename: "Team", combinedSlug: "acme/other" }),
        ),
        { data: { ...reviewQueue.data, t0: { pullRequest: merged } } },
      ),
      threads: [],
    });

    const result = (await harness.behavior.callRpc("refreshReviewQueue", {})) as LoadedReviewQueue;

    expect(harness.experimental_hostRpcCalls.at(-1)).toMatchObject({
      input: { tracked: [{ number: 41, owner: "acme", repo: "api" }] },
      method: "fetchReviewQueue",
    });
    if (result.kind !== "ok") {
      throw new Error(result.message);
    }
    const api = requireFixtureValue(result.needsReview.find((group) => group.repo === "acme/api"));
    expect(api.prs.map(({ number, state }) => [number, state])).toContainEqual([41, "merged"]);
    expect(api.prs.map(({ number }) => number)).not.toContain(42);
  });

  it("serves the stored view after a plugin reload", async () => {
    const harness = await setup({ host: queueHost(), threads: [] });
    const loaded = await harness.behavior.callRpc("refreshReviewQueue", {});

    const reloaded = await harness.lifecycle.reload(plugin);

    expect(await reloaded.harness.behavior.callRpc("getReviewQueue", {})).toEqual(loaded);
  });

  it("fetches the queue on the primary host and links projects and threads", async () => {
    const harness = await setup({
      host: queueHost(),
      primaryHostId: "host-7",
      projects: [
        {
          gitRemoteUrl: "git@github.com:Acme/API.git",
          id: "prj_api",
          kind: "standard",
          updatedAt: 1,
        },
      ],
      pullRequests: { env_1: linkedPr(15) },
      threads: [{ archivedAt: null, environmentId: "env_1", id: "thr_1", updatedAt: 1 }],
    });

    const result = (await harness.behavior.callRpc("refreshReviewQueue", {})) as LoadedReviewQueue;

    expect(harness.experimental_hostRpcCalls[0]).toEqual(
      expect.objectContaining({
        hostId: "host-7",
        input: { tracked: [] },
        method: "fetchReviewQueue",
      }),
    );
    expect(new Set(harness.experimental_hostRpcCalls.map((call) => call.hostId))).toEqual(
      new Set(["host-7"]),
    );
    if (result.kind !== "ok") {
      throw new Error(result.message);
    }
    const api = requireFixtureValue(result.needsReview.find((group) => group.repo === "acme/api"));
    expect(
      api.prs.map(({ number, projectIds, thread }) => ({ number, projectIds, thread })),
    ).toEqual([
      { number: 15, projectIds: ["prj_api"], thread: null },
      { number: 12, projectIds: ["prj_api"], thread: null },
    ]);
  });

  it("links a hidden thread and the hidden review threads of this plugin, and fetches their PRs", async () => {
    const harness = await setup({
      host: queueHost(),
      pluginMetadata: {
        thr_foreign: {
          "review-pr": {
            number: 9,
            repo: "acme/api",
            title: "x",
            url: "https://github.com/acme/api/pull/9",
            v: 1,
          },
        },
        thr_review: {
          "review-pr": {
            number: 12,
            repo: "acme/api",
            title: "Add caching",
            url: "https://github.com/acme/api/pull/12",
            v: 1,
          },
        },
      },
      projects: [
        {
          gitRemoteUrl: "git@github.com:Acme/API.git",
          id: "prj_api",
          kind: "standard",
          updatedAt: 1,
        },
      ],
      pullRequests: { env_1: acmeApiPr(15) },
      threads: [
        { environmentId: "env_1", id: "thr_hidden", updatedAt: 2, visibility: "hidden" },
        {
          createdAt: 5,
          environmentId: "env_2",
          id: "thr_review",
          originPluginId: "github-insight",
          status: "idle",
          updatedAt: 1,
          visibility: "hidden",
        },
        {
          environmentId: null,
          id: "thr_foreign",
          originPluginId: "other-plugin",
          visibility: "hidden",
        },
      ],
    });

    const result = (await harness.behavior.callRpc("refreshReviewQueue", {})) as LoadedReviewQueue;

    if (result.kind !== "ok") {
      throw new Error(result.message);
    }
    const api = requireFixtureValue(result.needsReview.find((group) => group.repo === "acme/api"));
    expect(api.prs.map(({ number, thread }) => ({ number, thread }))).toEqual([
      {
        number: 15,
        thread: { id: "thr_hidden", isReviewThread: false, returned: null, status: "idle" },
      },
      {
        number: 12,
        thread: { id: "thr_review", isReviewThread: true, returned: null, status: "idle" },
      },
    ]);
    expect(harness.experimental_hostRpcCalls[0].input).toEqual({
      tracked: [{ number: 12, owner: "acme", repo: "api" }],
    });
  });

  it("reports the gh failure text", async () => {
    const harness = await setup({ host: () => failed({ kind: "gh_logged_out" }), threads: [] });

    const result = await harness.behavior.callRpc("refreshReviewQueue", {});

    expect(result).toEqual({ kind: "error", lastGood: null, message: "gh not logged in" });
  });

  it("reports no host available without a primary host", async () => {
    const harness = await setup({ primaryHostId: null, threads: [] });

    const result = await harness.behavior.callRpc("refreshReviewQueue", {});

    expect(result).toEqual({ kind: "error", lastGood: null, message: "No host available" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });
  it("publishes a seen queue after the panel marks the PRs it shows", async () => {
    const harness = await setup({ host: queueHost(), threads: [] });
    const loaded = (await harness.behavior.callRpc("refreshReviewQueue", {})) as LoadedReviewQueue;
    const loadCalls = harness.experimental_hostRpcCalls.length;
    if (loaded.kind !== "ok") {
      throw new Error(loaded.message);
    }
    expect(loaded.hasUnseen).toBe(true);
    const prs = loaded.needsReview.flatMap((group) =>
      group.prs.map(({ repo, number }) => ({ number, repo })),
    );

    expect(await harness.behavior.callRpc("markQueueSeen", { prs })).toEqual({ kind: "ok" });

    const update = requireFixtureValue(harness.realtimeSignals.at(-1)).payload as LoadedReviewQueue;
    expect(update).toMatchObject({ hasUnseen: false, kind: "ok" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(loadCalls);
  });
});

describe("startReview", () => {
  const request = {
    environment: {
      hostId: "host-1",
      type: "host",
      workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" },
    },
    executionInputSources: {},
    input: [{ mentions: [], text: "gh pr checkout 15", type: "text" }],
    model: "opus",
    permissionMode: "default",
    projectId: "prj_api",
    providerId: "claude-code",
    reasoningLevel: "high",
  } as unknown as NewThreadRequest;
  const pr = {
    number: 15,
    repo: "acme/api",
    title: "Add rate limits",
    url: "https://github.com/acme/api/pull/15",
  };

  it("spawns a hidden thread from the composer request with the review-pr metadata", async () => {
    const spawned: unknown[] = [];
    const harness = await setup({
      spawn: (args) =>
        Promise.try(() => {
          spawned.push(args);
          return makeThreadResponse({ id: "thr_review" });
        }),
      threads: [],
    });

    const result = await harness.behavior.callRpc("startReview", { pr, request });

    expect(spawned).toEqual([
      {
        ...request,
        origin: "plugin",
        originPluginId: "github-insight",
        pluginMetadata: { "review-pr": { v: 1, ...pr } },
        visibility: "hidden",
      },
    ]);
    expect(result).toEqual({ threadId: "thr_review" });
  });

  it("publishes the queue with the new thread on its PR row without a GitHub call", async () => {
    const harness = await setup({
      host: queueHost(),
      spawn: () => Promise.try(() => makeThreadResponse({ id: "thr_review" })),
      threads: [],
    });
    await harness.behavior.callRpc("refreshReviewQueue", {});
    const loadCalls = harness.experimental_hostRpcCalls.length;
    harness.sdk.stub("threads.list", () =>
      Promise.try(() => [
        makeThreadResponse({
          id: "thr_review",
          originPluginId: "github-insight",
          visibility: "hidden",
        }),
      ]),
    );
    harness.sdk.stub("threads.getPluginMetadata", () =>
      Promise.try(() => ({ "review-pr": { v: 1, ...pr } })),
    );

    await harness.behavior.callRpc("startReview", { pr, request });
    await settle();

    expect(harness.experimental_hostRpcCalls).toHaveLength(loadCalls);
    const update = requireFixtureValue(harness.realtimeSignals.at(-1)).payload as LoadedReviewQueue;
    if (update.kind !== "ok") {
      throw new Error(update.message);
    }
    const row = requireFixtureValue(
      update.needsReview.flatMap((group) => group.prs).find((queuePr) => queuePr.number === 15),
    );
    expect(row.thread?.id).toBe("thr_review");
  });

  it("paginates active threads past 100 rows and requests archived: false when refreshing the queue", async () => {
    const extraThreads = Array.from({ length: 101 }, (_, index) => ({
      environmentId: null,
      id: `thr_filler_${index}`,
      originPluginId: "github-insight",
      visibility: "hidden" as const,
    }));
    const harness = await setup({
      host: queueHost(),
      pluginMetadata: { thr_page_two: { "review-pr": { v: 1, ...pr } } },
      threads: [
        ...extraThreads,
        {
          environmentId: null,
          id: "thr_page_two",
          originPluginId: "github-insight",
          visibility: "hidden",
        },
      ],
    });
    const result = (await harness.behavior.callRpc("refreshReviewQueue", {})) as LoadedReviewQueue;
    if (result.kind !== "ok") {
      throw new Error(result.message);
    }
    const row = requireFixtureValue(
      result.needsReview.flatMap((group) => group.prs).find((queuePr) => queuePr.number === 15),
    );
    expect(row.thread?.id).toBe("thr_page_two");
    const listCalls = harness.inspection.sdk.callsTo("threads.list");
    expect(listCalls).toContainEqual([
      {
        archived: false,
        includeHidden: true,
        limit: 100,
        offset: 0,
        originPluginId: "github-insight",
      },
    ]);
    expect(listCalls).toContainEqual([
      {
        archived: false,
        includeHidden: true,
        limit: 100,
        offset: 100,
        originPluginId: "github-insight",
      },
    ]);
  });

  it.each(["thread.idle", "thread.failed"] as const)(
    "publishes the review thread as returned on %s without a GitHub call",
    async (event) => {
      const harness = await setup({
        host: queueHost(),
        pluginMetadata: { thr_review: { "review-pr": { v: 1, ...pr } } },
        threads: [],
      });
      harness.sdk.stub("threads.list", () =>
        Promise.try(() => [
          makeThreadResponse({
            id: "thr_review",
            originPluginId: "github-insight",
            status: event === "thread.idle" ? "idle" : "error",
            visibility: "hidden",
          }),
        ]),
      );
      await harness.behavior.callRpc("refreshReviewQueue", {});

      const thread = makeThreadResponse({ id: "thr_review" });
      await (event === "thread.idle"
        ? harness.behavior.emitThreadEvent(event, { lastAssistantText: null, thread })
        : harness.behavior.emitThreadEvent(event, { error: "boom", thread }));
      await settle();

      expect(
        harness.experimental_hostRpcCalls.filter((call) => call.method === "fetchReviewQueue"),
      ).toHaveLength(1);
      const update = requireFixtureValue(harness.realtimeSignals.at(-1))
        .payload as LoadedReviewQueue;
      expect(update).toMatchObject({ hasReturned: true, kind: "ok" });
    },
  );

  it("publishes the thread as not returned after the user opens it", async () => {
    const harness = await setup({
      host: queueHost(),
      pluginMetadata: { thr_review: { "review-pr": { v: 1, ...pr } } },
      threads: [],
    });
    harness.sdk.stub("threads.list", () =>
      Promise.try(() => [
        makeThreadResponse({
          id: "thr_review",
          originPluginId: "github-insight",
          status: "idle",
          visibility: "hidden",
        }),
      ]),
    );
    await harness.behavior.callRpc("refreshReviewQueue", {});
    await harness.behavior.emitThreadEvent("thread.idle", {
      lastAssistantText: null,
      thread: makeThreadResponse({ id: "thr_review" }),
    });
    await settle();

    expect(await harness.behavior.callRpc("markThreadOpened", { threadId: "thr_review" })).toEqual({
      kind: "ok",
    });

    const update = requireFixtureValue(harness.realtimeSignals.at(-1)).payload as LoadedReviewQueue;
    expect(update).toMatchObject({ hasReturned: false, kind: "ok" });
  });

  it("rejects a project checkout environment without spawning", async () => {
    const harness = await setup({ threads: [] });
    const checkout = {
      ...request,
      environment: { environmentProviderId: "project-checkout", inputs: {}, type: "provider" },
    } as unknown as NewThreadRequest;

    await expect(
      harness.behavior.callRpc("startReview", { pr, request: checkout }),
    ).rejects.toThrow("Review threads need a new worktree");
    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("rejects when spawn fails", async () => {
    const harness = await setup({
      spawn: () =>
        Promise.try(() => {
          throw new Error("project not found");
        }),
      threads: [],
    });

    await expect(harness.behavior.callRpc("startReview", { pr, request })).rejects.toThrow(
      "project not found",
    );
  });
});

describe("getPrimaryHost", () => {
  it("returns the primary host ID", async () => {
    const harness = await setup({ primaryHostId: "host-7", threads: [] });

    expect(await harness.behavior.callRpc("getPrimaryHost", {})).toEqual({ hostId: "host-7" });
  });

  it("returns null without a primary host", async () => {
    const harness = await setup({ primaryHostId: null, threads: [] });

    expect(await harness.behavior.callRpc("getPrimaryHost", {})).toEqual({ hostId: null });
  });
});

describe("review prompts", () => {
  const pr = {
    number: 15,
    projectId: "prj_api",
    title: "Add rate limits",
    url: "https://github.com/acme/api/pull/15",
  };
  const projects = [
    { gitRemoteUrl: null, id: "prj_web", kind: "standard" as const, name: "web", updatedAt: 1 },
    { gitRemoteUrl: null, id: "prj_api", kind: "standard" as const, name: "api", updatedAt: 1 },
    { gitRemoteUrl: null, id: "prj_me", kind: "personal" as const, name: "Personal", updatedAt: 1 },
  ];

  it("returns the default prompt without a saved prompt", async () => {
    const harness = await setup({ threads: [] });

    expect(await harness.behavior.callRpc("getReviewPrompt", pr)).toEqual({
      prompt: buildReviewPrompt(pr),
    });
  });

  it("fills the Settings prompt when the project has none", async () => {
    const harness = await setup({
      settings: { reviewPrompt: "Review #{number} ({title}) at {url}" },
      threads: [],
    });

    expect(await harness.behavior.callRpc("getReviewPrompt", pr)).toEqual({
      prompt: "Review #15 (Add rate limits) at https://github.com/acme/api/pull/15",
    });
  });

  it("uses a Settings prompt saved after load", async () => {
    const harness = await setup({ threads: [] });
    await harness.behavior.setSettings({ reviewPrompt: "Look at {url}" });

    expect(await harness.behavior.callRpc("getReviewPrompt", pr)).toEqual({
      prompt: "Look at https://github.com/acme/api/pull/15",
    });
  });

  it("prefers the project prompt over the Settings prompt", async () => {
    const harness = await setup({
      projects,
      settings: { reviewPrompt: "Settings prompt" },
      threads: [],
    });
    await harness.behavior.callRpc("saveReviewPrompt", {
      projectId: "prj_api",
      prompt: "/koen-review #{number}",
    });

    expect(await harness.behavior.callRpc("getReviewPrompt", pr)).toEqual({
      prompt: "/koen-review #15",
    });
    expect(
      await harness.behavior.callRpc("getReviewPrompt", { ...pr, projectId: "prj_web" }),
    ).toEqual({ prompt: "Settings prompt" });
  });

  it("lists standard projects by name with their saved prompt", async () => {
    const harness = await setup({ projects, threads: [] });

    expect(
      await harness.behavior.callRpc("saveReviewPrompt", { projectId: "prj_web", prompt: "Web" }),
    ).toEqual({
      defaultPrompt: DEFAULT_REVIEW_PROMPT,
      projects: [
        { id: "prj_api", name: "api", prompt: null },
        { id: "prj_web", name: "web", prompt: "Web" },
      ],
    });
  });

  it.each([null, "  \n"])("goes back to the default for %j", async (prompt) => {
    const harness = await setup({ projects, threads: [] });
    await harness.behavior.callRpc("saveReviewPrompt", { projectId: "prj_api", prompt: "Mine" });
    await harness.behavior.callRpc("saveReviewPrompt", { projectId: "prj_api", prompt });

    expect(await harness.behavior.callRpc("getReviewPrompt", pr)).toEqual({
      prompt: buildReviewPrompt(pr),
    });
    expect(await harness.behavior.callRpc("listReviewPrompts", {})).toMatchObject({
      projects: [{ id: "prj_api", prompt: null }, { id: "prj_web" }],
    });
  });
});

describe("archiveReview", () => {
  const reviewPr = {
    number: 15,
    repo: "acme/api",
    title: "Add rate limits",
    url: "https://github.com/acme/api/pull/15",
    v: 1,
  };

  it("archives a thread with review-pr metadata", async () => {
    const harness = await setup({
      pluginMetadata: { thr_review: { "review-pr": reviewPr } },
      threads: [{ environmentId: null, id: "thr_review" }],
    });

    const result = await harness.behavior.callRpc("archiveReview", { threadId: "thr_review" });

    expect(result).toEqual({ kind: "ok" });
    expect(harness.sdk.callsTo("threads.archive").map(([args]) => args)).toEqual([
      expect.objectContaining({ threadId: "thr_review" }),
    ]);
  });

  it("refuses a thread without review-pr metadata", async () => {
    const harness = await setup({
      pluginMetadata: { thr_other: { prSummary: {} } },
      threads: [{ environmentId: null, id: "thr_other" }],
    });

    const result = await harness.behavior.callRpc("archiveReview", { threadId: "thr_other" });

    expect(result).toEqual({ kind: "error", message: "This thread is not a review thread" });
    expect(harness.sdk.callsTo("threads.archive")).toHaveLength(0);
  });
});

const writesForMethod = function writesForMethod(method: string) {
  return (harness: Awaited<ReturnType<typeof setup>>) =>
    harness.experimental_hostRpcCalls
      .filter((call) => call.method === method)
      .map(({ input, hostId }) => ({ hostId, input }));
};

describe("runPrAction", () => {
  const HEAD = pageOne.data.repository.pullRequest.headRefOid;

  const readyPage = structuredClone(pageOne);
  const readyRepository = readyPage.data.repository;
  readyRepository.viewerDefaultMergeMethod = "SQUASH";
  readyRepository.squashMergeAllowed = true;
  readyRepository.pullRequest.mergeStateStatus = "CLEAN";
  readyRepository.pullRequest.isMergeQueueEnabled = false;
  const readyContexts =
    readyRepository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts;
  readyContexts.nodes = readyContexts.nodes.filter((node) => node.conclusion === "SUCCESS");
  readyContexts.pageInfo.hasNextPage = false;

  const mergeHost = function mergeHost(
    merge: unknown = ok({ data: { mergePullRequest: { pullRequest: { state: "MERGED" } } } }),
  ) {
    const overview = pages(readyPage);
    return (call: HostCall) => (call.method === "mergePullRequest" ? merge : overview(call));
  };

  const setupForMerge = function setupForMerge(host = mergeHost()) {
    return setup({
      host,
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
  };
  const merges = writesForMethod("mergePullRequest");
  const enqueues = writesForMethod("enqueuePullRequest");

  it("merges with the cached PR id and method through the thread's host and refreshes", async () => {
    const harness = await setupForMerge();
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "merge",
      expectedHeadOid: HEAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(merges(harness)).toEqual([
      {
        hostId: "host-1",
        input: {
          expectedHeadOid: HEAD,
          mergeMethod: "SQUASH",
          pullRequestId: "PR_kwDOHI7l-88AAAABEiddXg",
        },
      },
    ]);
    expect(overviewRefreshes(harness)).toHaveLength(2);
  });

  it("updates a branch that is behind through the thread's host and refreshes", async () => {
    const harness = await setupForMerge(pages());
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "update-rebase",
      expectedHeadOid: HEAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(writesForMethod("updatePullRequestBranch")(harness)).toEqual([
      {
        hostId: "host-1",
        input: {
          expectedHeadOid: HEAD,
          pullRequestId: "PR_kwDOHI7l-88AAAABEiddXg",
          updateMethod: "REBASE",
        },
      },
    ]);
    expect(overviewRefreshes(harness)).toHaveLength(2);
  });

  it("does not merge before the tab has read the PR", async () => {
    const harness = await setupForMerge();

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "merge",
      expectedHeadOid: HEAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "error", message: "Refresh the PR and try again." });
    expect(merges(harness)).toEqual([]);
  });

  it("gives the GitHub error when GitHub rejects the merge", async () => {
    const harness = await setupForMerge(
      mergeHost(
        failed({
          kind: "failed",
          message: "Head branch was modified. Review and try the merge again.",
        }),
      ),
    );
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "merge",
      expectedHeadOid: HEAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({
      kind: "error",
      message: "Head branch was modified. Review and try the merge again.",
    });
  });

  it("reports the merge as done when the refresh after it fails", async () => {
    let merged = false;
    const overview = mergeHost();
    const harness = await setupForMerge((call) => {
      if (call.method === "mergePullRequest") {
        merged = true;
      } else if (merged) {
        return failed({ kind: "failed", message: "HTTP 502" });
      }
      return overview(call);
    });
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "merge",
      expectedHeadOid: HEAD,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(overviewRefreshes(harness)).toHaveLength(2);
  });

  it("enqueues a ready merge queue PR with the cached PR id through the thread's host and refreshes", async () => {
    const overview = pages(readyToEnqueuePage);
    const harness = await setupForMerge((call) =>
      call.method === "enqueuePullRequest"
        ? ok({ data: { enqueuePullRequest: { mergeQueueEntry: { state: "QUEUED" } } } })
        : overview(call),
    );
    await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
    const { id, headRefOid } = readyToEnqueuePage.data.repository.pullRequest;

    const result = await harness.behavior.callRpc("runPrAction", {
      action: "enqueue",
      expectedHeadOid: headRefOid,
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(enqueues(harness)).toEqual([
      { hostId: "host-1", input: { expectedHeadOid: headRefOid, pullRequestId: id } },
    ]);
    expect(merges(harness)).toEqual([]);
    expect(overviewRefreshes(harness)).toHaveLength(2);
  });

  it("offers no CLI command that merges, enqueues, updates the branch, or changes auto-merge", async () => {
    const harness = await setupForMerge();

    const help = await harness.behavior.runCli(["--help"]);

    expect(help.stdout).not.toMatch(/merge|enqueue|update|reba(?-i:[sS])e/iu);
    expect(merges(harness)).toEqual([]);
    expect(enqueues(harness)).toEqual([]);
  });
});

const forkPage = function forkPage() {
  return {
    ...pageOne,
    data: {
      repository: {
        ...pageOne.data.repository,
        pullRequest: {
          ...pageOne.data.repository.pullRequest,
          headRepositoryOwner: { login: "alice" },
          isCrossRepository: true,
        },
      },
    },
  };
};

const counting = function counting(result?: unknown, first: unknown = pageOne) {
  const count = result === undefined ? { count: 2, kind: "count" } : result;
  const overview = pages(first);
  return (call: HostCall) => {
    if (call.method !== "countLocalCommitsAhead") {
      return overview(call);
    }
    if (count instanceof Error) {
      throw count;
    }
    return count;
  };
};

const countCalls = function countCalls(harness: Awaited<ReturnType<typeof setup>>) {
  return harness.experimental_hostRpcCalls
    .filter((call) => call.method === "countLocalCommitsAhead")
    .map(({ input, hostId }) => ({ hostId, input }));
};

const setupRead = async function setupRead(
  options: {
    host?: (call: HostCall) => unknown;
    path?: string | null;
    environmentId?: string | null;
  } = {},
) {
  const environmentId = options.environmentId === undefined ? "env_1" : options.environmentId;
  const harness = await setup({
    environments: { env_1: { path: options.path === undefined ? "/work/tree" : options.path } },
    host: options.host ?? counting(),
    pullRequests: { env_1: linkedPr(25_337) },
    threads: [{ environmentId, id: "thr_1" }],
  });
  await harness.behavior.callRpc("getInsight", { threadId: "thr_1" });
  return harness;
};

describe("localCommitsAhead", () => {
  it("counts the local commits in the thread's worktree on its host", async () => {
    const harness = await setupRead();

    const result = await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" });

    expect(result).toEqual({ count: 2, kind: "count" });
    expect(countCalls(harness)).toEqual([
      { hostId: "host-1", input: { branch: "feat/ootb-domain-type-ids", path: "/work/tree" } },
    ]);
  });

  it("does not know for a thread without an environment", async () => {
    const harness = await setupRead({ environmentId: null });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
    expect(countCalls(harness)).toEqual([]);
  });

  it("does not know for a fork PR", async () => {
    const harness = await setupRead({ host: counting(undefined, forkPage()) });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
    expect(countCalls(harness)).toEqual([]);
  });

  it("does not know for a fork PR whose fork was deleted", async () => {
    const deletedFork = forkPage();
    deletedFork.data.repository.pullRequest.headRepositoryOwner = null as never;
    const harness = await setupRead({ host: counting(undefined, deletedFork) });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
    expect(countCalls(harness)).toEqual([]);
  });

  it("does not know for an environment without a path", async () => {
    const harness = await setupRead({ path: null });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
    expect(countCalls(harness)).toEqual([]);
  });

  it("does not know when the host call fails", async () => {
    const harness = await setupRead({ host: counting(new Error("host offline")) });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
  });

  it("does not know before the tab has read the PR", async () => {
    const harness = await setup({
      environments: { env_1: { path: "/work/tree" } },
      host: counting(),
      pullRequests: { env_1: linkedPr(25_337) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    expect(await harness.behavior.callRpc("localCommitsAhead", { threadId: "thr_1" })).toEqual({
      kind: "unknown",
    });
  });
});
