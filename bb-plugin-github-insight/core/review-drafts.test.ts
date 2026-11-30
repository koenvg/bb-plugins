import { describe, expect, it } from "vitest";
import {
  commentDraftEntry,
  readCommentDraft,
  readSummaryDraft,
  summaryDraftEntry,
} from "./review-drafts";
import type { CommentDraft, SummaryDraft } from "./review-drafts";

const comment: CommentDraft = {
  body: "Null check missing",
  commitOid: "abc123",
  line: 42,
  path: "src/a.ts",
  side: "RIGHT",
  source: "agent",
  startLine: 40,
  updatedAt: 1_000,
};

const summary: SummaryDraft = { body: "Looks good", source: "agent", updatedAt: 2_000 };

describe("comment draft entries", () => {
  it("writes a version 1 entry", () => {
    expect(commentDraftEntry(comment)).toEqual({ v: 1, ...comment });
  });

  it("reads back the entry it writes", () => {
    expect(readCommentDraft(commentDraftEntry(comment))).toEqual(comment);
  });

  it.each([
    ["no entry", undefined],
    ["an entry that is not an object", "draft"],
    ["an entry without a version", comment],
    ["an entry of another version", { ...comment, v: 2 }],
    ["an entry with an unknown side", { ...comment, side: "BOTH", v: 1 }],
    ["an entry with a text line", { ...comment, line: "42", v: 1 }],
    ["an entry without a commit", { ...comment, commitOid: undefined, v: 1 }],
  ])("reads %s as no draft", (_, entry) => {
    expect(readCommentDraft(entry)).toBeNull();
  });
});

describe("summary draft entries", () => {
  it("writes a version 1 entry", () => {
    expect(summaryDraftEntry(summary)).toEqual({ v: 1, ...summary });
  });

  it("reads back the entry it writes", () => {
    expect(readSummaryDraft(summaryDraftEntry(summary))).toEqual(summary);
  });

  it.each([
    ["no entry", undefined],
    ["an entry without a version", summary],
    ["an entry of another version", { ...summary, v: 2 }],
    ["an entry without a body", { ...summary, body: undefined, v: 1 }],
    ["an entry with an unknown source", { ...summary, source: "bot", v: 1 }],
  ])("reads %s as no draft", (_, entry) => {
    expect(readSummaryDraft(entry)).toBeNull();
  });
});
