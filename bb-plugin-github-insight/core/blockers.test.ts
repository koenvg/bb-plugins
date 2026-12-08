import { describe, expect, it } from "vitest";
import { buildBlockers } from "./blockers";
import type { BlockerInput } from "./blockers";
import type { Check } from "./checks";

const input = function input(overrides: Partial<BlockerInput> = {}): BlockerInput {
  return {
    checks: [],
    mergeQueue: null,
    mergeStateStatus: "BLOCKED",
    mergeable: "MERGEABLE",
    prState: "open",
    reviewDecision: null,
    unresolvedThreads: 0,
    ...overrides,
  };
};

const codes = function codes(overrides: Partial<BlockerInput>) {
  return buildBlockers(input(overrides)).map((blocker) => blocker.code);
};

const check = (name: string, status: Check["status"]) => ({ name, status });
const checks = [
  check("lint", "failed"),
  check("e2e", "failed"),
  check("build", "running"),
  check("unit", "passed"),
];

describe("buildBlockers", () => {
  it("gives review_required without blocked when a review is required", () => {
    expect(codes({ reviewDecision: "REVIEW_REQUIRED" })).toEqual(["review_required"]);
  });

  it("gives behind when the branch is out of date", () => {
    expect(buildBlockers(input({ mergeStateStatus: "BEHIND" }))).toEqual([
      { code: "behind", text: "Branch out of date" },
    ]);
  });

  it("gives an empty list for a PR that is ready to merge", () => {
    expect(codes({ mergeStateStatus: "CLEAN", unresolvedThreads: 2 })).toEqual([]);
  });

  it("gives an empty list for a merged or closed PR", () => {
    expect(codes({ mergeStateStatus: "DIRTY", prState: "merged" })).toEqual([]);
    expect(codes({ mergeStateStatus: "DIRTY", prState: "closed" })).toEqual([]);
  });

  it("gives an empty list for a queued PR that GitHub reports as blocked", () => {
    expect(
      codes({
        mergeQueue: { position: 1, state: "queued" },
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
      }),
    ).toEqual([]);
  });

  it("gives an empty list for a failed queue entry", () => {
    expect(
      codes({
        checks,
        mergeQueue: { position: 1, state: "failed" },
        mergeable: "CONFLICTING",
      }),
    ).toEqual([]);
  });

  it("gives blocked only when no other code explains it", () => {
    expect(buildBlockers(input())).toEqual([{ code: "blocked", text: "Blocked by branch rules" }]);
  });

  it("does not give blocked when GitHub is still computing the merge state", () => {
    expect(codes({ mergeStateStatus: "UNKNOWN" })).toEqual([]);
  });

  it("orders all codes from most to least important", () => {
    expect(
      codes({
        checks,
        mergeStateStatus: "BEHIND",
        mergeable: "CONFLICTING",
        prState: "draft",
        reviewDecision: "CHANGES_REQUESTED",
        unresolvedThreads: 3,
      }),
    ).toEqual([
      "conflicts",
      "checks_failed",
      "changes_requested",
      "behind",
      "unresolved_threads",
      "checks_running",
      "draft",
    ]);
    expect(codes({ checks, reviewDecision: "REVIEW_REQUIRED", unresolvedThreads: 1 })).toEqual([
      "checks_failed",
      "review_required",
      "unresolved_threads",
      "checks_running",
    ]);
  });

  it("counts failed checks, running checks, and unresolved threads in the text", () => {
    expect(
      buildBlockers(input({ checks, unresolvedThreads: 1 })).map((blocker) => blocker.text),
    ).toEqual(["2 checks failed", "1 unresolved thread", "1 check running"]);
  });

  it("names a single waiting check and does not count it as running", () => {
    expect(buildBlockers(input({ checks: [check("UI Review", "waiting")] }))).toEqual([
      { code: "checks_waiting", text: "UI Review waiting for you" },
    ]);
  });

  it("counts several waiting checks in the text", () => {
    const waiting = [check("UI Review", "waiting"), check("Visual QA", "waiting")];
    expect(buildBlockers(input({ checks: waiting })).map((blocker) => blocker.text)).toEqual([
      "2 checks waiting for you",
    ]);
  });

  it("puts waiting checks directly after failed checks", () => {
    const mixed = [check("lint", "failed"), check("UI Review", "waiting"), check("e2e", "running")];
    expect(codes({ checks: mixed, reviewDecision: "CHANGES_REQUESTED" })).toEqual([
      "checks_failed",
      "checks_waiting",
      "changes_requested",
      "checks_running",
    ]);
  });

  it("gives a neutral checks_cancelled, not checks_failed, when the only problem checks are cancelled", () => {
    expect(
      buildBlockers(input({ checks: [check("e2e", "cancelled"), check("unit", "passed")] })),
    ).toEqual([{ code: "checks_cancelled", text: "1 check cancelled" }]);
  });

  it("gives checks_failed for a failed check", () => {
    expect(buildBlockers(input({ checks: [check("lint", "failed")] }))).toEqual([
      { code: "checks_failed", text: "1 check failed" },
    ]);
  });

  it("gives checks_failed naming both counts when a check failed and another was cancelled", () => {
    const mixed = [check("lint", "failed"), check("e2e", "cancelled"), check("p0", "cancelled")];
    expect(buildBlockers(input({ checks: mixed }))).toEqual([
      { code: "checks_failed", text: "1 check failed, 2 checks cancelled" },
    ]);
  });

  it("keeps a cancelled check blocking a PR GitHub reports as clean", () => {
    expect(codes({ checks: [check("e2e", "cancelled")], mergeStateStatus: "CLEAN" })).toEqual([
      "checks_cancelled",
    ]);
  });

  it("gives conflicts when GitHub reports the merge state as dirty", () => {
    expect(codes({ mergeStateStatus: "DIRTY", mergeable: "UNKNOWN" })).toEqual(["conflicts"]);
  });
});
