import { describe, expect, it } from "vitest";
import { reviewBadge } from "./review-badge";
import type { LinkedQueuePr, QueueSection, ReviewQueueView } from "./review-queue-view";

const prs = function prs(count: number): LinkedQueuePr[] {
  return Array.from({ length: count }, (_, index) => ({ number: index + 1 }) as LinkedQueuePr);
};

const view = function view(
  needsReview: QueueSection,
  overrides: Partial<ReviewQueueView> = {},
): ReviewQueueView {
  return {
    hasReturned: false,
    hasUnseen: false,
    loadedAt: 1,
    needsReview,
    reviewed: [],
    truncated: false,
    ...overrides,
  };
};

describe("reviewBadge", () => {
  it("shows nothing before a list loaded", () => {
    expect(reviewBadge(null)).toBeNull();
  });

  it("shows nothing when nothing waits and no agent came back", () => {
    expect(reviewBadge(view([]))).toBeNull();
  });

  it("sums needs-review PRs across repositories and ignores reviewed PRs", () => {
    const badge = reviewBadge(
      view(
        [
          { prs: prs(10), repo: "acme/api" },
          { prs: prs(1), repo: "acme/web" },
        ],
        { reviewed: [{ prs: prs(3), repo: "acme/docs" }] },
      ),
    );

    expect(badge).toEqual({ count: "11", returned: false, unseen: false });
  });

  it("shows 50+ for a truncated list", () => {
    expect(reviewBadge(view([{ prs: prs(50), repo: "acme/api" }], { truncated: true }))).toEqual({
      count: "50+",
      returned: false,
      unseen: false,
    });
  });

  it("passes the unseen and returned state through", () => {
    expect(
      reviewBadge(
        view([{ prs: prs(2), repo: "acme/api" }], { hasReturned: true, hasUnseen: true }),
      ),
    ).toEqual({ count: "2", returned: true, unseen: true });
  });

  it("shows a returned agent without a count when nothing waits", () => {
    expect(reviewBadge(view([], { hasReturned: true }))).toEqual({
      count: null,
      returned: true,
      unseen: false,
    });
  });
});
