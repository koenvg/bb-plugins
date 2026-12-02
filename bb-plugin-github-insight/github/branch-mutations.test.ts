import { describe, expect, it } from "vitest";
import {
  disableAutoMergeArgs,
  enableAutoMergeArgs,
  updatePullRequestBranchArgs,
} from "./branch-mutations";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const pullRequestId = "PR_kwDOHI7l-88AAAABEiddXg";
const expectedHeadOid = "2c850077d3529aa67c8178c80d09517377124ea9";

const queryOf = function queryOf(args: string[]): string {
  return requireFixtureValue(args.find((arg) => arg.startsWith("query=")));
};

describe("updatePullRequestBranchArgs", () => {
  it.each(["MERGE", "REBASE"] as const)(
    "passes the PR id, head commit, and %s as raw GraphQL variables",
    (updateMethod) => {
      const args = updatePullRequestBranchArgs({ expectedHeadOid, pullRequestId, updateMethod });

      expect(args).toEqual([
        "api",
        "graphql",
        "-f",
        expect.stringMatching(/^query=/u),
        "-f",
        `pullRequestId=${pullRequestId}`,
        "-f",
        `expectedHeadOid=${expectedHeadOid}`,
        "-f",
        `updateMethod=${updateMethod}`,
      ]);
      expect(queryOf(args)).toContain("updatePullRequestBranch(");
      expect(queryOf(args)).not.toContain(pullRequestId);
    },
  );
});

describe("enableAutoMergeArgs", () => {
  it("passes the PR id, method, and head commit as raw GraphQL variables", () => {
    const args = enableAutoMergeArgs({ expectedHeadOid, mergeMethod: "SQUASH", pullRequestId });

    expect(args).toEqual([
      "api",
      "graphql",
      "-f",
      expect.stringMatching(/^query=/u),
      "-f",
      `pullRequestId=${pullRequestId}`,
      "-f",
      "mergeMethod=SQUASH",
      "-f",
      `expectedHeadOid=${expectedHeadOid}`,
    ]);
    expect(queryOf(args)).toContain("enablePullRequestAutoMerge(");
    expect(queryOf(args)).not.toContain("SQUASH");
  });
});

describe("disableAutoMergeArgs", () => {
  it("passes the PR id as a raw GraphQL variable", () => {
    const args = disableAutoMergeArgs({ pullRequestId });

    expect(args).toEqual([
      "api",
      "graphql",
      "-f",
      expect.stringMatching(/^query=/u),
      "-f",
      `pullRequestId=${pullRequestId}`,
    ]);
    expect(queryOf(args)).toContain("disablePullRequestAutoMerge(");
  });
});
