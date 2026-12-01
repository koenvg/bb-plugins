import { describe, expect, it } from "vitest";
import type { PrInsight } from "../core/overview";
import { GhFailureError } from "../github/gh-failure";
import type { CachedPr } from "../refresh/insight-service";
import { createPrWrites } from "./pr-writes";

const target = { hostId: "host-1", openOnBb: true, ref: { number: 7, owner: "o", repo: "r" } };
const HEAD = "2c850077d3529aa67c8178c80d09517377124ea9";

const insight: PrInsight = {
  autoMergeAction: { kind: "none" },
  blockers: [],
  canUpdateBranch: false,
  checks: [],
  mergeAction: { kind: "merge", method: "REBASE" },
  mergeQueue: null,
  pr: {
    additions: 1,
    author: "koenvg",
    baseRefName: "main",
    changedFiles: 1,
    deletions: 0,
    headOid: HEAD,
    headOwner: null,
    headRefName: "feature",
    isCrossRepository: false,
    number: 7,
    state: "open",
    title: "t",
    url: "https://github.com/o/r/pull/7",
  },
  reviewers: [],
};

const cached: CachedPr = { insight, kind: "cached", pullRequestId: "PR_7", target };

type Deps = Parameters<typeof createPrWrites>[0];

const writesWith = function writesWith(overrides: Partial<Deps> = {}) {
  const merges: unknown[][] = [];
  const enqueues: unknown[][] = [];
  const updates: unknown[][] = [];
  const autoMerges: unknown[][] = [];
  const refreshed: string[] = [];
  const warnings: string[] = [];
  const writes = createPrWrites({
    cachedPr: () => Promise.try(() => cached),
    disablePullRequestAutoMerge: (...args) =>
      Promise.try(() => {
        autoMerges.push(["disable", ...args]);
        return { data: {} };
      }),
    enablePullRequestAutoMerge: (...args) =>
      Promise.try(() => {
        autoMerges.push(["enable", ...args]);
        return { data: {} };
      }),
    enqueuePullRequest: (...args) =>
      Promise.try(() => {
        enqueues.push(args);
        return { data: {} };
      }),
    mergePullRequest: (...args) =>
      Promise.try(() => {
        merges.push(args);
        return { data: {} };
      }),
    refreshAfterWrite: (threadId) =>
      Promise.try(() => {
        refreshed.push(threadId);
      }),
    updatePullRequestBranch: (...args) =>
      Promise.try(() => {
        updates.push(args);
        return { data: {} };
      }),
    warn: (message) => warnings.push(message),
    ...overrides,
  });
  return { autoMerges, enqueues, merges, refreshed, updates, warnings, writes };
};

const request = { action: "merge", expectedHeadOid: HEAD, threadId: "thr_1" } as const;

describe("runPrAction", () => {
  it("merges with the cached PR id and method and the head commit the tab showed", async () => {
    const { writes, merges, refreshed } = writesWith();

    const result = await writes.runPrAction(request);

    expect(result).toEqual({ kind: "ok" });
    expect(merges).toEqual([
      [target, { expectedHeadOid: HEAD, mergeMethod: "REBASE", pullRequestId: "PR_7" }],
    ]);
    expect(refreshed).toEqual(["thr_1"]);
  });

  it("enqueues with the cached PR id and the head commit the tab showed", async () => {
    const { writes, merges, enqueues, refreshed } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({
          ...cached,
          insight: { ...insight, mergeAction: { kind: "enqueue" } },
        })),
    });

    const result = await writes.runPrAction({ ...request, action: "enqueue" });

    expect(result).toEqual({ kind: "ok" });
    expect(enqueues).toEqual([[target, { expectedHeadOid: HEAD, pullRequestId: "PR_7" }]]);
    expect(merges).toEqual([]);
    expect(refreshed).toEqual(["thr_1"]);
  });

  it("does not enqueue when the cached PR offers a merge", async () => {
    const { writes, merges, enqueues } = writesWith();

    const result = await writes.runPrAction({ ...request, action: "enqueue" });

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(enqueues).toEqual([]);
    expect(merges).toEqual([]);
  });

  it("does not enqueue a PR that is already queued", async () => {
    const { writes, enqueues } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({
          ...cached,
          insight: { ...insight, mergeAction: { kind: "queued" } },
        })),
    });

    const result = await writes.runPrAction({ ...request, action: "enqueue" });

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(enqueues).toEqual([]);
  });

  it.each<[CachedPr, string]>([
    [{ kind: "no_pr" }, "No pull request for this thread"],
    [{ kind: "error", message: "bb is down" }, "bb is down"],
    [{ kind: "not_cached" }, "Refresh the PR and try again."],
  ])("does not merge when the PR is %j", async (cachedPr, message) => {
    const { writes, merges } = writesWith({ cachedPr: () => Promise.try(() => cachedPr) });

    expect(await writes.runPrAction(request)).toEqual({ kind: "error", message });
    expect(merges).toEqual([]);
  });

  it("does not merge when the cached PR offers no merge", async () => {
    const { writes, merges } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({ ...cached, insight: { ...insight, mergeAction: { kind: "none" } } })),
    });

    const result = await writes.runPrAction(request);

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(merges).toEqual([]);
  });

  it("does not merge when the cached head commit differs from the one the tab showed", async () => {
    const { writes, merges } = writesWith();

    const result = await writes.runPrAction({ ...request, expectedHeadOid: "0000000" });

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(merges).toEqual([]);
  });

  it("gives the GitHub error text and does not refresh when GitHub rejects the merge", async () => {
    const { writes, refreshed } = writesWith({
      mergePullRequest: () =>
        Promise.try(() => {
          throw new GhFailureError({ kind: "failed", message: "Head branch was modified" });
        }),
    });

    const result = await writes.runPrAction(request);

    expect(result).toEqual({ kind: "error", message: "Head branch was modified" });
    expect(refreshed).toEqual([]);
  });

  it("reports the merge as done and only warns when the refresh after it fails", async () => {
    const { writes, warnings } = writesWith({
      refreshAfterWrite: () =>
        Promise.try(() => {
          throw new Error("host gone");
        }),
    });

    expect(await writes.runPrAction(request)).toEqual({ kind: "ok" });
    expect(warnings).toEqual([
      "Could not refresh the PR insight of thread thr_1: Error: host gone",
    ]);
  });
});

describe("runPrAction branch update and auto-merge", () => {
  const behind: CachedPr = { ...cached, insight: { ...insight, canUpdateBranch: true } };

  it.each([
    ["update-merge", "MERGE"],
    ["update-rebase", "REBASE"],
  ] as const)(
    "updates the branch for %s with the head commit the tab showed",
    async (action, updateMethod) => {
      const { writes, updates, refreshed } = writesWith({
        cachedPr: () => Promise.try(() => behind),
      });

      const result = await writes.runPrAction({ ...request, action });

      expect(result).toEqual({ kind: "ok" });
      expect(updates).toEqual([
        [target, { expectedHeadOid: HEAD, pullRequestId: "PR_7", updateMethod }],
      ]);
      expect(refreshed).toEqual(["thr_1"]);
    },
  );

  it("does not update a branch that is not behind", async () => {
    const { writes, updates } = writesWith();

    const result = await writes.runPrAction({ ...request, action: "update-merge" });

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(updates).toEqual([]);
  });

  it("does not update the branch after a new head commit", async () => {
    const { writes, updates } = writesWith({ cachedPr: () => Promise.try(() => behind) });

    const result = await writes.runPrAction({
      ...request,
      action: "update-merge",
      expectedHeadOid: "other",
    });

    expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
    expect(updates).toEqual([]);
  });

  it("enables auto-merge with the offered method and the head commit the tab showed", async () => {
    const { writes, autoMerges } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({
          ...cached,
          insight: { ...insight, autoMergeAction: { kind: "enable", method: "SQUASH" } },
        })),
    });

    const result = await writes.runPrAction({ ...request, action: "enable-auto-merge" });

    expect(result).toEqual({ kind: "ok" });
    expect(autoMerges).toEqual([
      ["enable", target, { expectedHeadOid: HEAD, mergeMethod: "SQUASH", pullRequestId: "PR_7" }],
    ]);
  });

  it("disables auto-merge that is on", async () => {
    const { writes, autoMerges } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({
          ...cached,
          insight: { ...insight, autoMergeAction: { kind: "disable", method: "SQUASH" } },
        })),
    });

    const result = await writes.runPrAction({ ...request, action: "disable-auto-merge" });

    expect(result).toEqual({ kind: "ok" });
    expect(autoMerges).toEqual([["disable", target, { pullRequestId: "PR_7" }]]);
  });

  it("disables auto-merge also after a new head commit", async () => {
    const { writes, autoMerges } = writesWith({
      cachedPr: () =>
        Promise.try(() => ({
          ...cached,
          insight: { ...insight, autoMergeAction: { kind: "disable", method: "SQUASH" } },
        })),
    });

    const result = await writes.runPrAction({
      ...request,
      action: "disable-auto-merge",
      expectedHeadOid: "older",
    });

    expect(result).toEqual({ kind: "ok" });
    expect(autoMerges).toEqual([["disable", target, { pullRequestId: "PR_7" }]]);
  });

  it.each(["enable-auto-merge", "disable-auto-merge"] as const)(
    "does not %s when the PR does not offer it",
    async (action) => {
      const { writes, autoMerges } = writesWith();

      const result = await writes.runPrAction({ ...request, action });

      expect(result).toEqual({ kind: "error", message: "The PR changed. Refresh and try again." });
      expect(autoMerges).toEqual([]);
    },
  );
});
