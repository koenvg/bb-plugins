import { describe, expect, it } from "vitest";
import type { Blocker } from "./blockers";
import { buildMergeAction } from "./merge-action";
import type { MergeActionInput, MergeMethod } from "./merge-action";

const only = function only(method: MergeMethod): MergeActionInput["allowedMethods"] {
  return { MERGE: false, REBASE: false, SQUASH: false, [method]: true };
};

const input = function input(overrides: Partial<MergeActionInput> = {}): MergeActionInput {
  return {
    allowedMethods: { MERGE: true, REBASE: true, SQUASH: true },
    blockers: [],
    defaultMethod: "SQUASH",
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    prState: "open",
    ...overrides,
  };
};

describe("buildMergeAction", () => {
  it("merges a ready PR with the default method", () => {
    expect(buildMergeAction(input())).toEqual({ kind: "merge", method: "SQUASH" });
  });

  it.each(["MERGE", "SQUASH", "REBASE"] as const)(
    "merges with the default method %s when the repository allows it",
    (method) => {
      const action = buildMergeAction(
        input({ allowedMethods: only(method), defaultMethod: method }),
      );

      expect(action).toEqual({ kind: "merge", method });
    },
  );

  it.each(["merged", "closed", "draft"] as const)("gives no action for a %s PR", (prState) => {
    expect(buildMergeAction(input({ prState }))).toEqual({ kind: "none" });
  });

  it("gives no action when the PR has a blocker", () => {
    const blockers: Blocker[] = [{ code: "checks_failed", text: "1 check failed" }];

    expect(buildMergeAction(input({ blockers }))).toEqual({ kind: "none" });
  });

  it("gives no action when the repository does not allow the default method", () => {
    const action = buildMergeAction(
      input({ allowedMethods: { ...only("MERGE"), SQUASH: true }, defaultMethod: "REBASE" }),
    );

    expect(action).toEqual({ kind: "none" });
  });

  it("enqueues a ready PR when the base branch has a merge queue", () => {
    expect(buildMergeAction(input({ isMergeQueueEnabled: true }))).toEqual({ kind: "enqueue" });
  });

  it("enqueues even when the repository does not allow the default method", () => {
    const action = buildMergeAction(
      input({ allowedMethods: only("SQUASH"), defaultMethod: "REBASE", isMergeQueueEnabled: true }),
    );

    expect(action).toEqual({ kind: "enqueue" });
  });

  it("gives no action for a PR with a blocker on a merge queue branch", () => {
    const blockers: Blocker[] = [{ code: "checks_failed", text: "1 check failed" }];

    expect(buildMergeAction(input({ blockers, isMergeQueueEnabled: true }))).toEqual({
      kind: "none",
    });
  });

  it("shows a queued PR as queued while its checks still run", () => {
    const blockers: Blocker[] = [{ code: "checks_running", text: "2 checks running" }];

    const action = buildMergeAction(
      input({ blockers, isInMergeQueue: true, isMergeQueueEnabled: true }),
    );

    expect(action).toEqual({ kind: "queued" });
  });

  it.each(["merged", "closed"] as const)(
    "gives no action for a %s PR that was queued",
    (prState) => {
      expect(buildMergeAction(input({ isInMergeQueue: true, prState }))).toEqual({ kind: "none" });
    },
  );
});
