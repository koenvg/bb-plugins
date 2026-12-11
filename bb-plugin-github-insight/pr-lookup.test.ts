import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createPrLookup, LOOKUP_SHARE_MS } from "./pr-lookup";
import { createRateLimitPause, RATE_LIMIT_FALLBACK_MS } from "./github/rate-limit-pause";
import { linkedPr } from "./test/plugin-harness";
import type { PullRequestResult } from "./test/plugin-harness";

const MINUTE = 60_000;
const RATE_LIMIT_MESSAGE = "gh pr view failed: GraphQL: API rate limit already exceeded";

const setup = function setup(initial: PullRequestResult = linkedPr(7), rpcResult?: unknown) {
  let answer: () => Promise<PullRequestResult> = () => Promise.try(() => initial);
  const pullRequest = vi.fn((_request: { environmentId: string }) => answer());
  const refresh = vi.fn((_request: { environmentId: string }) =>
    Promise.try(() => ({ ok: true as const })),
  );
  const readRateLimitReset = vi.fn((_hostId: string): Promise<number | null> =>
    Promise.resolve(null),
  );
  const get = vi.fn((_request: { environmentId: string }) =>
    Promise.try(() => ({ hostId: "host-1" })),
  );
  const pause = createRateLimitPause();
  const callRpc = vi.fn(
    async ({
      input,
      method,
      outputSchema,
    }: {
      input: unknown;
      method: string;
      outputSchema: z.ZodType;
    }) => {
      if (method === "refresh") {
        const request = z.object({ environmentId: z.string() }).parse(input);
        return outputSchema.parse(await refresh(request));
      }
      const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
      return outputSchema.parse(
        rpcResult ??
          Object.fromEntries(
            await Promise.all(
              keys.map(async (environmentId) => [
                environmentId,
                await pullRequest({ environmentId }),
              ]),
            ),
          ),
      );
    },
  );
  const lookup = createPrLookup({
    lookupExplicitThreadPrs: () => Promise.resolve(new Map()),
    pause,
    primaryHostId: () => Promise.resolve("host-1"),
    readRateLimitReset,
    sdk: {
      environments: { get },
      plugins: { callRpc },
      threads: { get: () => Promise.try(() => ({ environmentId: "env_1" })) },
    } as unknown as Parameters<typeof createPrLookup>[0]["sdk"],
  });
  return {
    ...lookup,
    answer(next: PullRequestResult | (() => Promise<PullRequestResult>)) {
      answer = typeof next === "function" ? next : () => Promise.try(() => next);
    },
    callRpc,
    get,
    pause,
    pullRequest,
    readRateLimitReset,
    refresh,
  };
};

const unavailable = (message: string): PullRequestResult => ({ message, outcome: "unavailable" });

describe("createPrLookup", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-10-12T10:00:00Z"), toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());

  it("returns the PR target of the environment", async () => {
    const lookup = setup();
    expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
      kind: "pr",
      target: {
        hostId: "host-1",
        openOnBb: true,
        ref: { number: 7, owner: "collibra", repo: "frontend" },
      },
    });
  });

  it.each([
    ["missing environment key", {}],
    ["malformed PR", { env_1: { outcome: "available", pullRequest: { state: "unexpected" } } }],
  ])("returns an error for a %s in the PR status RPC", async (_name, response) => {
    const lookup = setup(linkedPr(7), response);
    expect(await lookup.resolveEnvironmentPr("env_1")).toMatchObject({ kind: "error" });
  });

  it.each([
    ["an open PR", 1, linkedPr(7, "open")],
    ["a draft PR", 1, linkedPr(7, "draft")],
    ["no PR", 5, { outcome: "absent" } as const],
    ["a closed PR", 15, linkedPr(7, "closed")],
    ["a merged PR", 60, linkedPr(7, "merged")],
  ])("reuses %s for %i minutes", async (_name, minutes, result) => {
    const lookup = setup(result);
    await lookup.resolveEnvironmentPr("env_1");

    vi.advanceTimersByTime(minutes * MINUTE - 1);
    await lookup.resolveEnvironmentPr("env_1");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await lookup.resolveEnvironmentPr("env_1");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(2);
  });

  it("reuses a lookup without git remotes as no PR", async () => {
    const lookup = setup(unavailable("gh pr view failed: no git remotes found"));
    expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
      kind: "no_pr",
      noGitRemote: true,
    });
    expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
      kind: "no_pr",
      noGitRemote: true,
    });
    expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
  });

  it("looks up again when asked to recheck a stored no PR", async () => {
    const lookup = setup({ outcome: "absent" });
    await lookup.resolveEnvironmentPr("env_1");
    lookup.answer(linkedPr(15));

    const result2 = await lookup.resolveEnvironmentPr("env_1", { recheckNoPr: true });
    expect(result2.kind).toBe("pr");
  });

  it("reuses a stored PR when asked to recheck no PR", async () => {
    const lookup = setup();
    await lookup.resolveEnvironmentPr("env_1");

    await lookup.resolveEnvironmentPr("env_1", { recheckNoPr: true });

    expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a failed lookup", async () => {
    const lookup = setup(unavailable("gh not logged in"));
    expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
      kind: "error",
      message: "gh not logged in",
    });
    await lookup.resolveEnvironmentPr("env_1");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(2);
  });

  it.each(["pullRequest", "get"] as const)(
    "returns an error for rejected environments.%s reads and retries without reusing stale results",
    async (method) => {
      const lookup = setup(linkedPr(7, "merged"));
      lookup[method].mockRejectedValueOnce(new Error("HTTP 409: Environment unavailable"));

      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "error",
        message: "HTTP 409: Environment unavailable",
      });
      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: false,
          ref: { number: 7, owner: "collibra", repo: "frontend" },
        },
      });

      lookup[method].mockRejectedValueOnce(new Error("HTTP 409: Environment unavailable"));
      expect(await lookup.resolveEnvironmentPr("env_1", { fresh: true })).toEqual({
        kind: "error",
        message: "HTTP 409: Environment unavailable",
      });
      lookup.answer(linkedPr(15));
      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: true,
          ref: { number: 15, owner: "collibra", repo: "frontend" },
        },
      });
    },
  );

  it("forgets the stored result when a later lookup fails", async () => {
    const lookup = setup(linkedPr(7, "merged"));
    await lookup.resolveEnvironmentPr("env_1");
    lookup.answer(unavailable("gh not logged in"));
    await lookup.resolveEnvironmentPr("env_1", { fresh: true });

    await lookup.resolveEnvironmentPr("env_1");

    expect(lookup.pullRequest).toHaveBeenCalledTimes(3);
  });

  it("does not let a lookup that never answers block later lookups", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const lookup = setup();
    lookup.answer(() => Promise.withResolvers<never>().promise);
    void lookup.resolveEnvironmentPr("env_1");
    lookup.answer(linkedPr(7));

    await vi.advanceTimersByTimeAsync(LOOKUP_SHARE_MS);

    const result3 = await lookup.resolveEnvironmentPr("env_1");
    expect(result3.kind).toBe("pr");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(2);
  });

  it("does not let a lookup that never answers block a fresh lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const lookup = setup();
    lookup.answer(() => Promise.withResolvers<never>().promise);
    void lookup.resolveEnvironmentPr("env_1");
    lookup.answer(linkedPr(7));

    const fresh = lookup.resolveEnvironmentPr("env_1", { fresh: true });
    await vi.advanceTimersByTimeAsync(LOOKUP_SHARE_MS);

    const result4 = await fresh;
    expect(result4.kind).toBe("pr");
  });

  it("keeps lookups of different environments apart", async () => {
    const lookup = setup();
    await lookup.resolveEnvironmentPr("env_1");
    await lookup.resolveEnvironmentPr("env_2");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(2);
  });

  it("resolves a thread through its environment's stored lookup", async () => {
    const lookup = setup();
    await lookup.resolveEnvironmentPr("env_1");
    const result5 = await lookup.resolvePr("thr_1");
    expect(result5.kind).toBe("pr");
    expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
  });

  it("shares one bb call between concurrent lookups of an environment", async () => {
    const lookup = setup();
    const [first, second] = await Promise.all([
      lookup.resolveEnvironmentPr("env_1"),
      lookup.resolveEnvironmentPr("env_1"),
    ]);
    expect(first).toEqual(second);
    expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
  });

  describe("fresh lookups", () => {
    it("ask bb even when a valid result is stored, and replace it", async () => {
      const lookup = setup({ outcome: "absent" });
      await lookup.resolveEnvironmentPr("env_1");
      lookup.answer(linkedPr(8));

      const fresh = await lookup.resolvePr("thr_1", { fresh: true });
      expect(fresh.kind === "pr" && fresh.target.ref.number).toBe(8);
      const reused = await lookup.resolveEnvironmentPr("env_1");
      expect(reused.kind === "pr" && reused.target.ref.number).toBe(8);
      expect(lookup.pullRequest).toHaveBeenCalledTimes(2);
    });

    it("see bb's answer from after a lookup that was already running", async () => {
      const lookup = setup({ outcome: "absent" });
      const running = lookup.resolveEnvironmentPr("env_1");
      lookup.answer(linkedPr(8));

      const fresh = await lookup.resolveEnvironmentPr("env_1", { fresh: true });

      expect(await running).toEqual({ kind: "no_pr" });
      expect(fresh.kind === "pr" && fresh.target.ref.number).toBe(8);
    });

    it("share one bb call when they arrive together", async () => {
      const lookup = setup();
      await Promise.all([
        lookup.resolveEnvironmentPr("env_1", { fresh: true }),
        lookup.resolveEnvironmentPr("env_1", { fresh: true }),
      ]);
      expect(lookup.refresh).toHaveBeenCalledTimes(1);
      expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
    });

    it("call refresh before pullRequests only for fresh lookups", async () => {
      const lookup = setup({ outcome: "absent" });
      await lookup.resolveEnvironmentPr("env_1");
      await lookup.resolveEnvironmentPr("env_1", { recheckNoPr: true });
      expect(lookup.refresh).not.toHaveBeenCalled();

      lookup.refresh.mockImplementationOnce(() => {
        lookup.answer(linkedPr(8));
        return Promise.try(() => ({ ok: true as const }));
      });
      const fresh = await lookup.resolveEnvironmentPr("env_1", { fresh: true });
      expect(fresh).toEqual({
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: true,
          ref: { number: 8, owner: "collibra", repo: "frontend" },
        },
      });
      expect(lookup.refresh).toHaveBeenCalledExactlyOnceWith({ environmentId: "env_1" });
    });

    it("fall back to pullRequests when refresh rejects", async () => {
      const lookup = setup(linkedPr(7));
      lookup.refresh.mockRejectedValueOnce(new Error("unknown_method"));

      expect(await lookup.resolveEnvironmentPr("env_1", { fresh: true })).toEqual({
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: true,
          ref: { number: 7, owner: "collibra", repo: "frontend" },
        },
      });
      expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe("rate limits", () => {
    it("pause until the GraphQL reset time of the environment's host", async () => {
      const lookup = setup(unavailable(RATE_LIMIT_MESSAGE));
      const resetAt = Date.now() + 12 * MINUTE;
      lookup.readRateLimitReset.mockResolvedValue(resetAt);

      await lookup.resolveEnvironmentPr("env_1");

      expect(lookup.readRateLimitReset).toHaveBeenCalledWith("host-1");
      expect(lookup.pause.pausedUntil()).toBe(resetAt);
    });

    it("pause for the fallback time when the reset time is unknown", async () => {
      const lookup = setup(unavailable(RATE_LIMIT_MESSAGE));
      lookup.readRateLimitReset.mockRejectedValue(new Error("host disconnected"));

      await lookup.resolveEnvironmentPr("env_1");

      expect(lookup.pause.pausedUntil()).toBe(Date.now() + RATE_LIMIT_FALLBACK_MS);
    });

    it("return the last known result when the lookup is rate limited", async () => {
      const lookup = setup();
      const known = await lookup.resolveEnvironmentPr("env_1");
      lookup.answer(unavailable(RATE_LIMIT_MESSAGE));

      expect(await lookup.resolveEnvironmentPr("env_1", { fresh: true })).toEqual(known);
    });

    it("fail with rate limited when the last known result is no PR", async () => {
      const lookup = setup({ outcome: "absent" });
      await lookup.resolveEnvironmentPr("env_1");
      lookup.answer(unavailable(RATE_LIMIT_MESSAGE));

      expect(await lookup.resolveEnvironmentPr("env_1", { fresh: true })).toEqual({
        kind: "error",
        message: "rate limited",
      });
    });

    it("fail with rate limited when no result is known", async () => {
      const lookup = setup(unavailable(RATE_LIMIT_MESSAGE));
      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "error",
        message: "rate limited",
      });
    });
  });

  describe("while paused", () => {
    it("returns an expired result without asking bb", async () => {
      const lookup = setup();
      const known = await lookup.resolveEnvironmentPr("env_1");
      vi.advanceTimersByTime(2 * MINUTE);
      lookup.pause.pauseUntilReset(null);

      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual(known);
      expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
    });

    it("fails with rate limited for an environment it never looked up", async () => {
      const lookup = setup();
      lookup.pause.pauseUntilReset(null);

      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "error",
        message: "rate limited",
      });
      expect(lookup.pullRequest).not.toHaveBeenCalled();
    });

    it("still asks bb for a fresh lookup", async () => {
      const lookup = setup();
      lookup.pause.pauseUntilReset(null);

      const result6 = await lookup.resolveEnvironmentPr("env_1", { fresh: true });
      expect(result6.kind).toBe("pr");
      expect(lookup.pullRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe("batched lookups", () => {
    it("batches uncached environments into one RPC and skips cached ones", async () => {
      const lookup = setup();
      await lookup.resolveEnvironmentPr("env_1");
      expect(lookup.callRpc).toHaveBeenCalledTimes(1);

      const results = await lookup.resolveEnvironmentPrs(["env_1", "env_2", "env_3", "env_2"]);
      expect(lookup.callRpc).toHaveBeenCalledTimes(2);
      const secondInput = lookup.callRpc.mock.calls[1]?.[0]?.input as
        | { keys: string[] }
        | undefined;
      expect(secondInput?.keys).toEqual(["env_2", "env_3"]);
      expect(results.get("env_1")?.kind).toBe("pr");
      expect(results.get("env_2")?.kind).toBe("pr");
      expect(results.get("env_3")?.kind).toBe("pr");
    });

    it("keeps a no-git-remotes result cached on recheckNoPr until TTL or fresh lookup", async () => {
      const lookup = setup(unavailable("gh pr view failed: no git remotes found"));
      expect(await lookup.resolveEnvironmentPr("env_1")).toEqual({
        kind: "no_pr",
        noGitRemote: true,
      });

      expect(await lookup.resolveEnvironmentPr("env_1", { recheckNoPr: true })).toEqual({
        kind: "no_pr",
        noGitRemote: true,
      });
      expect(lookup.callRpc).toHaveBeenCalledTimes(1);

      lookup.answer(linkedPr(9));
      expect(await lookup.resolveEnvironmentPr("env_1", { fresh: true })).toMatchObject({
        kind: "pr",
      });
    });

    it("batches fresh multi-environment lookups into one pullRequests RPC", async () => {
      const lookup = setup();
      await lookup.resolveEnvironmentPrs(["env_1", "env_2"], { fresh: true });
      expect(lookup.refresh).toHaveBeenCalledTimes(2);
      const pullRequestCalls = lookup.callRpc.mock.calls.filter(
        ([request]) => request.method === "pullRequests",
      );
      expect(pullRequestCalls).toHaveLength(1);
      const firstInput = pullRequestCalls[0]?.[0]?.input as { keys: string[] } | undefined;
      expect(firstInput?.keys).toEqual(["env_1", "env_2"]);
    });

    it("rechecks a cached merged PR when recheckSettled is requested", async () => {
      const lookup = setup(linkedPr(7, "merged"));
      await lookup.resolveEnvironmentPr("env_1");
      lookup.answer(linkedPr(8, "open"));

      const rechecked = await lookup.resolveEnvironmentPr("env_1", { recheckSettled: true });
      expect(rechecked).toMatchObject({ kind: "pr", target: { ref: { number: 8 } } });
      expect(lookup.callRpc).toHaveBeenCalledTimes(2);
    });
  });

  describe("closed PR replacement", () => {
    it("re-refreshes a newly closed PR once so bb discovers a replacement PR on the branch", async () => {
      const lookup = setup(linkedPr(417, "open"));
      await lookup.resolveEnvironmentPr("env_1");

      let refreshes = 0;
      lookup.refresh.mockImplementation(() => {
        refreshes += 1;
        lookup.answer(refreshes === 1 ? linkedPr(417, "closed") : linkedPr(420, "open"));
        return Promise.try(() => ({ ok: true as const }));
      });

      const resolved = await lookup.resolveEnvironmentPr("env_1", { fresh: true });
      expect(resolved).toEqual({
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: true,
          ref: { number: 420, owner: "collibra", repo: "frontend" },
        },
      });
      expect(lookup.refresh).toHaveBeenCalledTimes(2);
    });

    it("stops after one replacement refresh when no new PR exists and does not double-refresh settled closed PRs", async () => {
      const lookup = setup(linkedPr(417, "open"));
      await lookup.resolveEnvironmentPr("env_1");
      lookup.answer(linkedPr(417, "closed"));

      const closed = await lookup.resolveEnvironmentPr("env_1", { fresh: true });
      expect(closed).toEqual({
        closedOnBb: true,
        kind: "pr",
        target: {
          hostId: "host-1",
          openOnBb: false,
          ref: { number: 417, owner: "collibra", repo: "frontend" },
        },
      });
      expect(lookup.refresh).toHaveBeenCalledTimes(2);

      await lookup.resolveEnvironmentPr("env_1", { forceRefresh: true, recheckSettled: true });
      expect(lookup.refresh).toHaveBeenCalledTimes(3);
    });
  });
});
