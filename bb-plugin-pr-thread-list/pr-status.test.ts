import { describe, expect, it } from "vitest";
import { presentPullRequest } from "./pr-status";
import type { BlockerCode, PrState, PrSummary } from "./pr-insight";

const pr = (
  state: PrState,
  blockers: BlockerCode[] = [],
  overrides: Partial<PrSummary> = {},
): PrSummary => ({
  blockers,
  failedChecks: 0,
  failedNames: [],
  mergeQueue: null,
  number: 42,
  passedChecks: 0,
  pendingNames: [],
  pendingReviews: 0,
  runningChecks: 0,
  state,
  url: "https://example.com/pull/42",
  waitingChecks: 0,
  ...overrides,
});

const icons = (view: ReturnType<typeof presentPullRequest>) => view.marks.map((mark) => mark.icon);

describe("pull request presentation", () => {
  it.each([
    ["draft", [], "GitPullRequestDraft", [], null, "draft"],
    ["open", ["behind"], "GitPullRequest", [], null, "branch out of date"],
    ["open", ["checks_running"], "GitPullRequest", ["Spinner"], null, "checks running"],
    ["open", ["checks_failed"], "GitPullRequest", ["CircleX"], "Checks failed", "checks failed"],
    ["open", ["review_required"], "GitPullRequest", ["Eye"], null, "awaiting review"],
    [
      "open",
      ["changes_requested"],
      "GitPullRequest",
      ["Edit"],
      "Changes requested",
      "changes requested",
    ],
    [
      "open",
      ["unresolved_threads"],
      "GitPullRequest",
      ["MessageSquare"],
      null,
      "unresolved comments",
    ],
    ["open", ["conflicts"], "GitPullRequest", ["AlertCircle"], "Conflicts", "merge conflicts"],
    ["open", ["blocked"], "GitPullRequest", ["Lock"], "Blocked", "merge blocked"],
    ["open", [], "GitPullRequest", [], "Ready", "ready to merge"],
    ["merged", [], "GitMerge", [], "Merged", "merged"],
    ["closed", [], "GitPullRequestClosed", [], null, "closed"],
  ] as const)(
    "maps %s with blockers %j to its icons and words",
    (state, blockers, lead, marks, word, status) => {
      const view = presentPullRequest(pr(state, [...blockers]));
      expect(view).toMatchObject({ label: `PR #42: ${status}`, lead, word });
      expect(icons(view)).toEqual(marks);
    },
  );
  it.each([
    [{ passedChecks: 4 }, "passed", "PR #42\nAll checks passed"],
    [{ passedChecks: 4, runningChecks: 1 }, "running", "PR #42\nChecks running"],
    [{ failedChecks: 1, passedChecks: 4 }, "failed", "PR #42\nChecks failed"],
    [{ passedChecks: 5, waitingChecks: 1 }, "waiting", "PR #42\nChecks waiting for you"],
    [{}, "unknown", "PR #42"],
  ] as const)("colours the PR icon for counts %j as checks %s", (counts, checks, leadTitle) => {
    expect(presentPullRequest(pr("open", [], counts))).toMatchObject({ checks, leadTitle });
  });
  it("does not colour checks for a merged or closed PR", () => {
    expect(presentPullRequest(pr("merged", [], { failedChecks: 2 })).checks).toBe("unknown");
    expect(presentPullRequest(pr("closed", ["checks_failed"])).lead).toBe("GitPullRequestClosed");
  });
  it("shows a check that waits for the user with a still mark after failed checks", () => {
    const view = presentPullRequest(
      pr("open", ["review_required", "checks_waiting", "checks_failed"], {
        failedChecks: 1,
        pendingReviews: 1,
        waitingChecks: 1,
      }),
    );
    expect(view.label).toBe("PR #42: 1 failed check, 1 check waiting for you, 1 review pending");
    expect(view.marks[1]).toEqual({
      count: 1,
      icon: "UserRound",
      spin: false,
      title: "1 check waiting for you",
      tone: "waiting",
    });
  });
  it("shows every blocker, problems first, each with its own tooltip", () => {
    const view = presentPullRequest(
      pr("open", ["behind", "review_required", "checks_running", "conflicts"], {
        pendingNames: ["ana", "core-team (team)"],
        pendingReviews: 2,
        runningChecks: 6,
      }),
    );
    expect(view).toMatchObject({
      label: "PR #42: merge conflicts, 6 checks running, 2 reviews pending, branch out of date",
      tone: "problem",
      word: "Conflicts",
    });
    expect(view.marks).toEqual([
      { count: null, icon: "AlertCircle", spin: false, title: "Merge conflicts", tone: "problem" },
      { count: 6, icon: "Spinner", spin: true, title: "6 checks running", tone: "waiting" },
      {
        count: 2,
        icon: "Eye",
        spin: false,
        title: "2 reviews pending\nWaiting on: ana, core-team (team)",
        tone: "waiting",
      },
    ]);
  });
  it.each([
    ["queued", "Queued #3", "waiting", [], "queued #3"],
    ["awaiting_checks", "Queued #3", "waiting", ["Spinner"], "queue checks running #3"],
    ["merging", "Merging", "ready", [], "merging"],
    ["failed", "Queue failed", "problem", ["CircleX"], "merge queue failed"],
  ] as const)(
    "maps merge queue state %s to its word, tone, and marks",
    (state, word, tone, marks, status) => {
      const view = presentPullRequest(
        pr("open", [], { mergeQueue: { position: 3, state }, passedChecks: 4 }),
      );
      expect(view).toMatchObject({
        label: `PR #42: ${status}`,
        lead: "GitPullRequest",
        tone,
        word,
      });
      expect(icons(view)).toEqual(marks);
    },
  );
  it("gives the queue marks their tooltips", () => {
    const running = presentPullRequest(
      pr("open", [], { mergeQueue: { position: 3, state: "awaiting_checks" } }),
    );
    const failed = presentPullRequest(
      pr("open", [], { mergeQueue: { position: 3, state: "failed" } }),
    );
    expect(running.marks).toEqual([
      {
        count: null,
        icon: "Spinner",
        spin: true,
        title: "Queue checks running #3",
        tone: "waiting",
      },
    ]);
    expect(failed.marks).toEqual([
      { count: null, icon: "CircleX", spin: false, title: "Merge queue failed", tone: "problem" },
    ]);
  });
  it("shows a queued PR as queued, not ready or blocked", () => {
    const view = presentPullRequest(
      pr("open", ["blocked", "review_required"], { mergeQueue: { position: 1, state: "queued" } }),
    );
    expect(view).toMatchObject({
      label: "PR #42: queued #1",
      marks: [],
      tone: "waiting",
      word: "Queued #1",
    });
  });
  it("counts failed checks and lists their names", () => {
    const failed = presentPullRequest(
      pr("open", ["checks_failed"], { failedChecks: 2, failedNames: ["lint", "e2e"] }),
    );
    expect(failed.marks).toEqual([
      {
        count: 2,
        icon: "CircleX",
        spin: false,
        title: "2 failed checks\nFailed: lint, e2e",
        tone: "problem",
      },
    ]);
    expect(failed.label).toBe("PR #42: 2 failed checks");
  });
});
