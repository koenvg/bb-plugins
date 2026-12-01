import { describe, expect, it } from "vitest";
import { buildReviewers } from "./reviewers";
import type { ReviewNode, ReviewRequestNode } from "./reviewers";

const teamRequest = function teamRequest(slug: string, asCodeOwner = true): ReviewRequestNode {
  return { asCodeOwner, requestedReviewer: { __typename: "Team", slug } };
};

const userRequest = function userRequest(login: string, asCodeOwner = false): ReviewRequestNode {
  return { asCodeOwner, requestedReviewer: { __typename: "User", login } };
};

const review = function review(
  login: string,
  state: ReviewNode["state"],
  typename: "User" | "Bot" = "User",
): ReviewNode {
  return { author: { __typename: typename, login }, state };
};

describe("buildReviewers", () => {
  it("lists a code owner team with an open request as pending", () => {
    expect(buildReviewers([teamRequest("ai-governance")], [])).toEqual([
      { codeOwner: true, kind: "team", name: "ai-governance", state: "pending" },
    ]);
  });

  it("lists a user with an approving review as approved", () => {
    expect(buildReviewers([], [review("alice", "APPROVED")])).toEqual([
      { codeOwner: false, kind: "user", name: "alice", state: "approved" },
    ]);
  });

  it("shows a re-requested reviewer as pending", () => {
    expect(buildReviewers([userRequest("bob")], [review("bob", "CHANGES_REQUESTED")])).toEqual([
      { codeOwner: false, kind: "user", name: "bob", state: "pending" },
    ]);
  });

  it("maps each review state", () => {
    const reviewers = buildReviewers(
      [],
      [
        review("a", "APPROVED"),
        review("b", "CHANGES_REQUESTED"),
        review("c", "COMMENTED"),
        review("d", "DISMISSED"),
      ],
    );

    expect(reviewers.map((reviewer) => reviewer.state)).toEqual([
      "approved",
      "changes_requested",
      "commented",
      "dismissed",
    ]);
  });

  it("marks bot reviewers as bots", () => {
    expect(buildReviewers([], [review("renovate", "APPROVED", "Bot")])).toEqual([
      { codeOwner: false, kind: "bot", name: "renovate", state: "approved" },
    ]);
  });

  it("drops requests and reviews without a visible reviewer", () => {
    expect(
      buildReviewers(
        [{ asCodeOwner: true, requestedReviewer: null }],
        [{ author: null, state: "APPROVED" }],
      ),
    ).toEqual([]);
  });

  it("drops pending reviews that are not submitted", () => {
    expect(buildReviewers([], [review("carol", "PENDING")])).toEqual([]);
  });
});
