import { describe, expect, it } from "vitest";
import type { AddPullRequestReviewRequest } from "../contract";
import { ADD_REVIEW_ARGS, addPullRequestReviewInput, submitReviewError } from "./review-mutations";

const request: AddPullRequestReviewRequest = {
  body: "Two problems",
  commitOid: "04b72695435c99fa6191dabebcd37de55730d7c1",
  event: "REQUEST_CHANGES",
  pullRequestId: "PR_kwDOUoz3mM8AAAABGSCovQ",
  threads: [
    { body: "Null check missing", line: 42, path: "src/a.ts", side: "RIGHT", startLine: null },
    { body: "Extract a helper", line: 50, path: "src/a.ts", side: "RIGHT", startLine: 45 },
    { body: "Why remove this?", line: 7, path: "src/b.ts", side: "LEFT", startLine: null },
  ],
};

describe("addPullRequestReviewInput", () => {
  it("builds the query and variables for 3 comments with one range", () => {
    const { query, variables } = JSON.parse(addPullRequestReviewInput(request));

    expect(query).toContain("addPullRequestReview(");
    expect(variables).toEqual({
      body: "Two problems",
      commitOID: request.commitOid,
      event: "REQUEST_CHANGES",
      pullRequestId: request.pullRequestId,
      threads: [
        { body: "Null check missing", line: 42, path: "src/a.ts", side: "RIGHT" },
        {
          body: "Extract a helper",
          line: 50,
          path: "src/a.ts",
          side: "RIGHT",
          startLine: 45,
          startSide: "RIGHT",
        },
        { body: "Why remove this?", line: 7, path: "src/b.ts", side: "LEFT" },
      ],
    });
  });

  it("keeps the values out of the query text", () => {
    const { query } = JSON.parse(addPullRequestReviewInput(request));

    expect(query).not.toContain(request.pullRequestId);
    expect(query).not.toContain("Null check missing");
  });

  it("leaves out an empty body", () => {
    const { variables } = JSON.parse(
      addPullRequestReviewInput({ ...request, body: "", event: "APPROVE", threads: [] }),
    );

    expect(variables).toEqual({
      commitOID: request.commitOid,
      event: "APPROVE",
      pullRequestId: request.pullRequestId,
      threads: [],
    });
  });
});

describe("ADD_REVIEW_ARGS", () => {
  it("reads the request body from stdin", () => {
    expect(ADD_REVIEW_ARGS).toEqual(["api", "graphql", "--input", "-"]);
  });
});

describe("submitReviewError", () => {
  const prUrl = "https://github.com/koenvg/bb-plugins/pull/43";

  it("links the PR when the user already has a pending review", () => {
    expect(
      submitReviewError(
        "GraphQL: User can only have one pending review per pull request (addPullRequestReview)",
        prUrl,
      ),
    ).toEqual({
      message: "You have a pending review on GitHub. Submit or delete it there, then submit again.",
      url: prUrl,
    });
  });

  it("keeps other errors as they are, without a link", () => {
    expect(submitReviewError("gh not logged in", prUrl)).toEqual({
      message: "gh not logged in",
      url: null,
    });
  });
});
