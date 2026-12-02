import { draftAttachments } from "./attachments";
import type { Attachment } from "./attachments";
import type { Drafts } from "./drafts";
import type { ListedCommentDraft, SummaryDraft } from "./review-drafts";
import { capCommentBody } from "./review-threads";
import { openThreads } from "./thread-placement";
import type { ThreadPlacement } from "./thread-placement";

export interface ReviewListComment {
  author: string;
  createdAt: string;
  body: string;
  url: string;
}

export interface ReviewListEntry {
  id: string;
  path: string;
  line: number | null;
  outdated: boolean;
  hasDraft: boolean;
  hasMoreComments: boolean;
  comments: ReviewListComment[];
}

export const reviewListEntries = function reviewListEntries(
  placement: ThreadPlacement,
  drafts: Drafts,
): ReviewListEntry[] {
  return openThreads(placement).map(({ thread, line, outdated }) => ({
    comments: thread.comments.map(({ author, createdAt, body, url }) => ({
      author,
      body: capCommentBody(body),
      createdAt,
      url,
    })),
    hasDraft: thread.id in drafts,
    hasMoreComments: thread.hasMoreComments,
    id: thread.id,
    line,
    outdated,
    path: thread.path,
  }));
};

const formatEntry = function formatEntry(entry: ReviewListEntry): string {
  const tags = [entry.outdated && "[outdated]", entry.hasDraft && "[draft]"]
    .filter(Boolean)
    .join(" ");
  const heading = `${entry.id}  ${entry.path}:${entry.line ?? "?"}`;
  const lines = [tags === "" ? heading : `${heading}  ${tags}`];
  for (const comment of entry.comments) {
    lines.push(
      `  ${comment.author}, ${comment.createdAt}:`,
      ...comment.body.split("\n").map((text) => `    ${text}`),
    );
  }
  if (entry.hasMoreComments) {
    lines.push("  More comments on GitHub");
  }
  return `${lines.join("\n")}\n`;
};

export const formatReviewList = function formatReviewList(
  entries: readonly ReviewListEntry[],
): string {
  if (entries.length === 0) {
    return "No unresolved review threads\n";
  }
  return entries.map(formatEntry).join("\n");
};

export type ReviewCommentEntry = Omit<ListedCommentDraft, "updatedAt" | "source"> & {
  attachments: Attachment[];
};

export const reviewCommentEntries = function reviewCommentEntries(
  drafts: readonly ListedCommentDraft[],
): ReviewCommentEntry[] {
  return drafts.map((draft) => {
    const { updatedAt: _updatedAt, source: _source, ...entry } = draft;
    return {
      ...entry,
      attachments: draftAttachments(entry.body),
    };
  });
};

const indented = function indented(body: string): string[] {
  return body.split("\n").map((text) => `    ${text}`);
};

export const formatReviewDrafts = function formatReviewDrafts(
  comments: readonly Pick<
    ListedCommentDraft,
    "id" | "path" | "side" | "line" | "startLine" | "body"
  >[],
  summary: SummaryDraft | null,
): string {
  const sections: string[] = [];
  if (comments.length > 0) {
    const lines = ["Comment drafts:"];
    for (const { id, path, side, line, startLine, body } of comments) {
      lines.push(
        `${id}  ${path}:${startLine === null ? line : `${startLine}-${line}`}  ${side}`,
        ...indented(body),
      );
    }
    sections.push(`${lines.join("\n")}\n`);
  }
  if (summary !== null) {
    sections.push(`${["Summary draft:", ...indented(summary.body)].join("\n")}\n`);
  }
  return sections.join("\n");
};
