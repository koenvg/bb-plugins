import { describe, expect, it } from "vitest";
import { overviewPageArgs } from "./overview-query";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const pr = { number: 25_337, owner: "collibra", repo: "frontend" };

const queryOf = function queryOf(args: string[]): string {
  return requireFixtureValue(args.find((arg) => arg.startsWith("query=")));
};

describe("overviewPageArgs", () => {
  it("asks the review state only on the first page", () => {
    expect(overviewPageArgs({ ...pr, after: null })).toContain("firstPage=true");
    expect(overviewPageArgs({ ...pr, after: "MTAw" })).toEqual(
      expect.arrayContaining(["firstPage=false", "after=MTAw"]),
    );
  });

  it("asks the merge queue entry on the first page", () => {
    const query = overviewPageArgs({ ...pr, after: null }).find((arg) => arg.startsWith("query="));

    expect(query).toMatch(
      /@include\(if: \$firstPage\) \{[^}]*mergeQueueEntry \{ position state \}/u,
    );
  });

  it.each([
    "viewerDefaultMergeMethod",
    "mergeCommitAllowed",
    "squashMergeAllowed",
    "rebaseMergeAllowed",
    "id",
    "headRefOid",
    "isMergeQueueEnabled",
  ])("asks %s only on the first page", (field) => {
    const firstPageBlocks = queryOf(overviewPageArgs({ ...pr, after: null }))
      .split("... @include(if: $firstPage) {")
      .slice(1)
      .map((block) => block.slice(0, block.indexOf("}")));

    expect(firstPageBlocks.some((block) => new RegExp(`^\\s*${field}$`, "mu").test(block))).toBe(
      true,
    );
  });

  it.each([
    "autoMergeAllowed",
    "headRefName",
    "baseRefName",
    "isCrossRepository",
    "headRepositoryOwner { login }",
    "author { login }",
    "additions",
    "deletions",
    "changedFiles",
    "autoMergeRequest { mergeMethod }",
  ])("asks %s on the first page", (field) => {
    const query = queryOf(overviewPageArgs({ ...pr, after: null }));
    const firstPage = query.slice(
      query.indexOf("@include(if: $firstPage)"),
      query.indexOf("commits(last: 1)"),
    );

    expect(firstPage).toMatch(new RegExp(`^\\s*${field.replaceAll(/[{}]/gu, "\\$&")}$`, "mu"));
  });

  it("asks if each check context is required for this PR", () => {
    const query = queryOf(overviewPageArgs({ ...pr, after: "MTAw" }));

    expect(query.match(/isRequired\(pullRequestNumber: \$number\)/gu)).toHaveLength(2);
  });
});
