import { describe, expect, it } from "vitest";
import { readSummary } from "./pr-insight";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const TWO_HOURS_AGO = "2026-10-01T10:00:00.000Z";

const summary = function summary(
  overrides: Record<string, unknown> = {},
  pr: Record<string, unknown> = {},
) {
  return {
    blockers: ["checks_failed", "review_required"],
    checks: { cancelled: 0, failed: 1, failedNames: ["lint"], passed: 5, running: 2, skipped: 0 },
    error: null,
    pr: { number: 42, state: "open", url: "https://example.com/pull/42", ...pr },
    reviewers: { approved: 0, changesRequested: 0, pending: 1, pendingNames: ["ana"] },
    updatedAt: "2026-10-01T11:50:00.000Z",
    version: 1,
    ...overrides,
  };
};

describe("github-insight PR summary", () => {
  it("reads the PR, counts, names and blockers", () => {
    expect(readSummary(summary(), NOW)).toEqual({
      blockers: ["checks_failed", "review_required"],
      failedChecks: 1,
      failedNames: ["lint"],
      mergeQueue: null,
      number: 42,
      passedChecks: 5,
      pendingNames: ["ana"],
      pendingReviews: 1,
      runningChecks: 2,
      skippedChecks: 0,
      state: "open",
      url: "https://example.com/pull/42",
      waitingChecks: 0,
    });
  });
  it("reads the waiting and skipped check counts", () => {
    const checks = { cancelled: 0, failed: 0, passed: 5, running: 0, skipped: 3, waiting: 1 };
    expect(
      readSummary(
        summary({ blockers: ["checks_waiting"], checks: { ...checks, failedNames: [] } }),
        NOW,
      ),
    ).toMatchObject({
      blockers: ["checks_waiting"],
      runningChecks: 0,
      skippedChecks: 3,
      waitingChecks: 1,
    });
  });
  it("rejects an open or draft summary older than one hour", () => {
    expect(readSummary(summary({ updatedAt: TWO_HOURS_AGO }), NOW)).toBeNull();
    expect(readSummary(summary({ updatedAt: TWO_HOURS_AGO }, { state: "draft" }), NOW)).toBeNull();
  });
  it("keeps a merged or closed summary at any age", () => {
    expect(
      readSummary(summary({ updatedAt: TWO_HOURS_AGO }, { state: "merged" }), NOW)?.state,
    ).toBe("merged");
    expect(
      readSummary(summary({ updatedAt: TWO_HOURS_AGO }, { state: "closed" }), NOW)?.state,
    ).toBe("closed");
  });
  it("rejects a wrong version, an unknown shape, or bad counts", () => {
    expect(readSummary(summary({ version: 2 }), NOW)).toBeNull();
    expect(readSummary({ version: 1 }, NOW)).toBeNull();
    expect(readSummary(undefined, NOW)).toBeNull();
    expect(readSummary(summary({}, { state: "queued" }), NOW)).toBeNull();
    expect(readSummary(summary({}, { number: "42" }), NOW)).toBeNull();
    expect(readSummary(summary({ checks: { failed: -1, passed: 0, running: 0 } }), NOW)).toBeNull();
    expect(readSummary(summary({ reviewers: { pending: 1.5 } }), NOW)).toBeNull();
  });
  it("reads the merge queue entry", () => {
    expect(
      readSummary(
        summary({ blockers: [], mergeQueue: { position: 3, state: "awaiting_checks" } }),
        NOW,
      )?.mergeQueue,
    ).toEqual({ position: 3, state: "awaiting_checks" });
  });
  it.each([
    ["missing", undefined],
    ["null", null],
    ["bad state", { position: 3, state: "stuck" }],
    ["bad position", { position: "3", state: "queued" }],
    ["non-object", "queued"],
  ])("reads a %s merge queue entry as not queued", (_name, mergeQueue) => {
    expect(readSummary(summary({ mergeQueue }), NOW)?.mergeQueue).toBeNull();
  });
  it("drops the merge queue entry of a merged PR", () => {
    expect(
      readSummary(
        summary({ mergeQueue: { position: 1, state: "merging" } }, { state: "merged" }),
        NOW,
      )?.mergeQueue,
    ).toBeNull();
  });
  it("skips blocker codes it does not know", () => {
    expect(
      readSummary(summary({ blockers: ["future", "review_required"] }), NOW)?.blockers,
    ).toEqual(["review_required"]);
  });
});
