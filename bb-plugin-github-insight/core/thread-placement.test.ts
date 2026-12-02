import { describe, expect, it } from "vitest";
import recordedFiles from "../test/fixtures/pr-25259-files.json";
import recordedThreads from "../test/fixtures/pr-25259-review-threads.json";
import { parsePrFiles } from "./pr-files";
import type { ReviewFile } from "./pr-files";
import { parseReviewThreads } from "./review-threads";
import type { ReviewThread } from "./review-threads";
import { commentHolders, openThreadCounts, placeThreads, visibleThreads } from "./thread-placement";

const file: ReviewFile = {
  patch: ["@@ -10,3 +10,4 @@", " keep", "-old", "+new", "+added", " tail"].join("\n"),
  path: "src/a.ts",
  previousPath: null,
  status: "modified",
};

const thread = function thread(fields: Partial<ReviewThread>): ReviewThread {
  return {
    comments: [],
    hasMoreComments: false,
    id: "t1",
    line: 11,
    originalLine: 11,
    outdated: false,
    path: "src/a.ts",
    resolved: false,
    side: "RIGHT",
    ...fields,
  };
};

describe("placeThreads", () => {
  it("puts a RIGHT thread on the additions side of its line", () => {
    const placement = placeThreads([file], [thread({ line: 12, side: "RIGHT" })]);

    expect(placement.placed).toEqual([
      { lineNumber: 12, side: "additions", thread: expect.objectContaining({ id: "t1" }) },
    ]);
    expect(placement.outdated).toEqual([]);
  });

  it("puts a LEFT thread on the deletions side of its line", () => {
    const placement = placeThreads([file], [thread({ line: 11, side: "LEFT" })]);

    expect(placement.placed).toEqual([
      expect.objectContaining({ lineNumber: 11, side: "deletions" }),
    ]);
  });

  it("places a thread on a context line from either side", () => {
    const placement = placeThreads(
      [file],
      [
        thread({ id: "right", line: 13, side: "RIGHT" }),
        thread({ id: "left", line: 12, side: "LEFT" }),
      ],
    );

    expect(placement.placed.map(({ thread: { id } }) => id)).toEqual(["right", "left"]);
  });

  it("moves a thread that GitHub marks outdated to outdated", () => {
    const placement = placeThreads([file], [thread({ line: 11, outdated: true })]);

    expect(placement.placed).toEqual([]);
    expect(placement.outdated.map(({ id }) => id)).toEqual(["t1"]);
  });

  it("moves a thread without a line to outdated", () => {
    expect(placeThreads([file], [thread({ line: null })]).outdated).toHaveLength(1);
  });

  it("moves a thread whose line is outside the hunks to outdated", () => {
    const placement = placeThreads(
      [file],
      [
        thread({ id: "after", line: 14, side: "RIGHT" }),
        thread({ id: "before", line: 9, side: "LEFT" }),
      ],
    );

    expect(placement.outdated.map(({ id }) => id)).toEqual(["after", "before"]);
  });

  it("does not place a RIGHT thread on a line that only the old side has", () => {
    const deletionsOnly: ReviewFile = { ...file, patch: "@@ -20,2 +20,0 @@\n-a\n-b" };

    expect(
      placeThreads([deletionsOnly], [thread({ line: 21, side: "RIGHT" })]).outdated,
    ).toHaveLength(1);
  });

  it("moves a thread on a file that is not in the PR to outdated", () => {
    expect(placeThreads([file], [thread({ path: "src/gone.ts" })]).outdated).toHaveLength(1);
  });

  it("moves a thread on a file without a patch to outdated", () => {
    expect(placeThreads([{ ...file, patch: null }], [thread({})]).outdated).toHaveLength(1);
  });

  it("places the recorded threads as GitHub does", () => {
    const placement = placeThreads(
      parsePrFiles(recordedFiles),
      parseReviewThreads([recordedThreads]),
    );

    expect(
      placement.placed.map(({ thread: { id }, side, lineNumber }) => [id, side, lineNumber]),
    ).toEqual([
      ["PRRT_kwDOHI7l-86jxqt3", "additions", 151],
      ["PRRT_kwDOHI7l-86jxula", "additions", 46],
    ]);
    expect(placement.outdated.map(({ id }) => id)).toEqual([
      "PRRT_kwDOHI7l-86jvKxS",
      "PRRT_kwDOHI7l-86jx0SN",
    ]);
  });
});

describe("openThreadCounts", () => {
  it("counts unresolved threads, and the unresolved outdated ones apart", () => {
    const counts = openThreadCounts({
      outdated: [
        thread({ id: "outdated", outdated: true }),
        thread({ id: "gone", resolved: true }),
      ],
      placed: [
        { lineNumber: 11, side: "additions", thread: thread({ id: "open" }) },
        { lineNumber: 11, side: "additions", thread: thread({ id: "resolved", resolved: true }) },
      ],
    });

    expect(counts).toEqual({ open: 2, outdated: 1 });
  });
});

const ids = (threads: ReturnType<typeof visibleThreads>) => [
  ...threads.placed.map(({ thread: placedThread }) => placedThread.id),
  ...threads.outdated.map(({ id }) => id),
];

describe("visibleThreads", () => {
  const placement = placeThreads(
    parsePrFiles(recordedFiles),
    parseReviewThreads([recordedThreads]),
  );
  const resolved = "PRRT_kwDOHI7l-86jvKxS";
  it("hides a resolved thread when show resolved is off", () => {
    expect(ids(visibleThreads(placement, false, new Set()))).not.toContain(resolved);
  });

  it("shows a revealed resolved thread when show resolved is off", () => {
    expect(ids(visibleThreads(placement, false, new Set([resolved])))).toContain(resolved);
  });
});

describe("commentHolders", () => {
  const placement = placeThreads(
    parsePrFiles(recordedFiles),
    parseReviewThreads([recordedThreads]),
  );

  it("names the threads and files that hold the comments", () => {
    const holders = commentHolders(
      placement,
      new Set(["PRRC_kwDOHI7l-87xSFQS", "PRRC_kwDOHI7l-87xNizU"]),
    );

    expect(holders.threadIds).toEqual(new Set(["PRRT_kwDOHI7l-86jxula", "PRRT_kwDOHI7l-86jvKxS"]));
    expect(holders.paths).toEqual(
      new Set([
        "apps/shell/e2e/catalog/integrations/components/asset/generic-configuration/createDatabricksOutboundSyncConfigurationComponent.ts",
      ]),
    );
  });
});
