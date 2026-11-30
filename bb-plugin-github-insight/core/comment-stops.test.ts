import { describe, expect, it } from "vitest";
import { commentStops } from "./comment-stops";
import type { ListedCommentDraft } from "./review-drafts";
import type { ReviewThread } from "./review-threads";
import type { ThreadPlacement } from "./thread-placement";

const files = [{ path: "a.ts" }, { path: "b.ts" }];

const thread = function thread(id: string, fields: Partial<ReviewThread> = {}): ReviewThread {
  return {
    comments: [],
    hasMoreComments: false,
    id,
    line: 1,
    originalLine: 1,
    outdated: false,
    path: "a.ts",
    resolved: false,
    side: "RIGHT",
    ...fields,
  };
};

const placed = function placed(
  id: string,
  path: string,
  lineNumber: number,
  side: "additions" | "deletions" = "additions",
  fields: Partial<ReviewThread> = {},
): ThreadPlacement["placed"][number] {
  return { lineNumber, side, thread: thread(id, { path, ...fields }) };
};

const draft = function draft(
  id: string,
  path: string,
  line: number,
  side: "LEFT" | "RIGHT" = "RIGHT",
): ListedCommentDraft {
  return {
    body: "",
    commitOid: "head",
    id,
    line,
    path,
    side,
    source: "agent",
    startLine: null,
    updatedAt: 0,
  };
};

const none = { outdated: [], placed: [] } satisfies ThreadPlacement;
const noIds: ReadonlySet<string> = new Set();

describe("commentStops", () => {
  it("orders outdated threads first, then each file in file order by line", () => {
    const stops = commentStops({
      drafts: [draft("a12", "a.ts", 12)],
      files,
      olderDrafts: [],
      revealedThreadIds: noIds,
      showResolved: false,
      threads: {
        outdated: [thread("old")],
        placed: [placed("b7", "b.ts", 7), placed("a40", "a.ts", 40)],
      },
    });

    expect(stops).toEqual([
      { filePath: null, id: "old", kind: "thread" },
      { filePath: "a.ts", id: "a12", kind: "draft" },
      { filePath: "a.ts", id: "a40", kind: "thread" },
      { filePath: "b.ts", id: "b7", kind: "thread" },
    ]);
  });

  it("puts older drafts before outdated threads", () => {
    const stops = commentStops({
      drafts: [],
      files,
      olderDrafts: [draft("stale", "a.ts", 3)],
      revealedThreadIds: noIds,
      showResolved: false,
      threads: { outdated: [thread("old")], placed: [] },
    });

    expect(stops.map(({ id }) => id)).toEqual(["stale", "old"]);
    expect(stops[0]).toEqual({ filePath: null, id: "stale", kind: "draft" });
  });

  it("puts the old side before the new side, and threads before drafts, on one line", () => {
    const stops = commentStops({
      drafts: [draft("new-draft", "a.ts", 5, "RIGHT"), draft("old-draft", "a.ts", 5, "LEFT")],
      files,
      olderDrafts: [],
      revealedThreadIds: noIds,
      showResolved: false,
      threads: {
        outdated: [],
        placed: [
          placed("new-thread", "a.ts", 5, "additions"),
          placed("old-thread", "a.ts", 5, "deletions"),
        ],
      },
    });

    expect(stops.map(({ id }) => id)).toEqual([
      "old-thread",
      "old-draft",
      "new-thread",
      "new-draft",
    ]);
  });

  it("leaves out resolved threads unless show resolved is on", () => {
    const threads: ThreadPlacement = {
      outdated: [thread("done-old", { resolved: true })],
      placed: [
        placed("open", "a.ts", 1),
        placed("done", "a.ts", 2, "additions", { resolved: true }),
      ],
    };
    const input = { drafts: [], files, olderDrafts: [], revealedThreadIds: noIds, threads };

    expect(commentStops({ ...input, showResolved: false }).map(({ id }) => id)).toEqual(["open"]);
    expect(commentStops({ ...input, showResolved: true }).map(({ id }) => id)).toEqual([
      "done-old",
      "open",
      "done",
    ]);
  });

  it("keeps a resolved thread with a new comment when show resolved is off", () => {
    const threads: ThreadPlacement = {
      outdated: [],
      placed: [
        placed("open", "a.ts", 1),
        placed("done", "a.ts", 2, "additions", { resolved: true }),
      ],
    };

    expect(
      commentStops({
        drafts: [],
        files,
        olderDrafts: [],
        revealedThreadIds: new Set(["done"]),
        showResolved: false,
        threads,
      }).map(({ id }) => id),
    ).toEqual(["open", "done"]);
  });

  it("leaves out drafts on a file that is not in the PR", () => {
    const stops = commentStops({
      drafts: [draft("gone", "c.ts", 1)],
      files,
      olderDrafts: [],
      revealedThreadIds: noIds,
      showResolved: false,
      threads: none,
    });

    expect(stops).toEqual([]);
  });
});
