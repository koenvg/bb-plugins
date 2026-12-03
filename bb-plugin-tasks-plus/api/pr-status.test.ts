import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError, z } from "zod";
import { mockPrStatusRpc } from "../test-fixtures.js";
import {
  createPrStatusLookup,
  lookupPullRequest,
  lookupPullRequests,
  PR_STATUS_TTL_MS,
} from "./pr-status.js";
import type { PullRequestPlugins, PullRequestResult } from "./pr-status.js";

afterEach(() => {
  vi.useRealTimers();
});

const samplePr = (state: "open" | "draft" | "closed" | "merged" = "open"): PullRequestResult => ({
  outcome: "available",
  pullRequest: {
    number: 321,
    state,
    title: `PR ${state}`,
    updatedAt: "2026-10-19T10:00:00.000Z",
    url: "https://github.com/acme/bb/pull/321",
  },
});

describe("lookupPullRequest", () => {
  it("preserves available PR metadata for the requested environment", async () => {
    const result = await lookupPullRequest(
      {
        callRpc: mockPrStatusRpc((input) =>
          Promise.try(
            ({ environmentId }) => ({
              outcome: "available",
              pullRequest: {
                checks: { state: "passing", totalCount: 1 },
                headRefName: "fix/completion",
                number: 321,
                state: "open",
                title: environmentId,
                updatedAt: "2026-10-19T10:00:00.000Z",
                url: "https://github.com/acme/bb/pull/321",
              },
            }),
            input,
          ),
        ),
      },
      "env_work",
    );

    expect(result).toEqual({
      outcome: "available",
      pullRequest: {
        checks: { state: "passing", totalCount: 1 },
        headRefName: "fix/completion",
        number: 321,
        state: "open",
        title: "env_work",
        updatedAt: "2026-10-19T10:00:00.000Z",
        url: "https://github.com/acme/bb/pull/321",
      },
    });
  });

  it.each([{ outcome: "absent" }, { message: "GitHub offline", outcome: "unavailable" }])(
    "returns the $outcome outcome",
    async (response) => {
      expect(
        await lookupPullRequest(
          { callRpc: mockPrStatusRpc(() => Promise.try(() => response)) },
          "env_work",
        ),
      ).toEqual(response);
    },
  );

  it("reports unavailable when the response omits the requested environment", async () => {
    expect(
      await lookupPullRequest(
        { callRpc: (input) => Promise.try(({ outputSchema }) => outputSchema.parse({}), input) },
        "env_missing",
      ),
    ).toEqual({
      message: "No pull request status returned for environment env_missing",
      outcome: "unavailable",
    });
  });

  it("rejects malformed PR data through the RPC output schema", async () => {
    await expect(
      lookupPullRequest(
        {
          callRpc: mockPrStatusRpc(() =>
            Promise.resolve({
              outcome: "available",
              pullRequest: { state: "unexpected" },
            }),
          ),
        },
        "env_work",
      ),
    ).rejects.toBeInstanceOf(ZodError);
  });
});

describe("createPrStatusLookup", () => {
  it("batches lookupMany into one RPC, shares in-flight reads, and reuses cached entries within TTL", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-19T10:00:00.000Z"), toFake: ["Date"] });
    const responses: Record<string, PullRequestResult> = {
      env_absent: { outcome: "absent" },
      env_closed: samplePr("closed"),
      env_merged: samplePr("merged"),
      env_open: samplePr("open"),
      env_unavailable: { message: "offline", outcome: "unavailable" },
    };
    const calls: string[][] = [];
    const rpc = mockPrStatusRpc(({ environmentId }) =>
      Promise.resolve(responses[environmentId] ?? { outcome: "absent" }),
    );
    const plugins: PullRequestPlugins = {
      callRpc(args) {
        const { keys } = z.object({ keys: z.array(z.string()) }).parse(args.input);
        calls.push(keys);
        return rpc(args);
      },
    };
    const client = createPrStatusLookup(plugins);

    try {
      const [first, joined] = await Promise.all([
        client.lookupMany([
          "env_open",
          "env_open",
          "env_absent",
          "env_closed",
          "env_merged",
          "env_unavailable",
        ]),
        client.lookup("env_open"),
      ]);
      expect(calls).toHaveLength(1);
      expect(first.get("env_open")).toEqual(responses.env_open);
      expect(joined).toEqual(responses.env_open);

      vi.advanceTimersByTime(PR_STATUS_TTL_MS.open - 1);
      await client.lookupMany(["env_open", "env_absent", "env_closed", "env_merged"]);
      expect(calls).toHaveLength(1);

      await client.lookup("env_unavailable");
      expect(calls).toHaveLength(2);

      vi.advanceTimersByTime(1);
      await client.lookupMany(["env_open", "env_absent", "env_closed", "env_merged"]);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toEqual(["env_open"]);

      vi.advanceTimersByTime(PR_STATUS_TTL_MS.absent);
      await client.lookupMany(["env_absent", "env_closed", "env_merged"]);
      expect(calls).toHaveLength(4);
      expect(calls[3]).toEqual(["env_absent"]);

      await client.lookup("env_merged", { fresh: true });
      expect(calls).toHaveLength(5);
    } finally {
      client.dispose();
    }
  });

  it("maps a failed batch RPC directly to unavailable without per-key retry storms", async () => {
    let callCount = 0;
    const plugins: PullRequestPlugins = {
      callRpc() {
        callCount += 1;
        return Promise.reject(new Error("plugin unavailable"));
      },
    };

    const results = await lookupPullRequests(plugins, ["env_a", "env_b", "env_c"]);
    expect(callCount).toBe(1);
    expect(results.get("env_a")).toEqual({
      message: "plugin unavailable",
      outcome: "unavailable",
    });
    expect(results.get("env_b")).toEqual({
      message: "plugin unavailable",
      outcome: "unavailable",
    });
    expect(results.get("env_c")).toEqual({
      message: "plugin unavailable",
      outcome: "unavailable",
    });
  });

  it("unblocks awaiting fresh lookups when disposed during a hung RPC", async () => {
    const plugins: PullRequestPlugins = {
      callRpc: () => Promise.withResolvers<never>().promise,
    };
    const client = createPrStatusLookup(plugins);
    void client.lookup("env_hung");
    const fresh = client.lookup("env_hung", { fresh: true });

    client.dispose();

    expect(await fresh).toEqual({
      message: "Pull request status lookup disposed",
      outcome: "unavailable",
    });
  });
});
