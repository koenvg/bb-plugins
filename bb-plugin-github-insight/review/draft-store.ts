import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { draftSchema } from "../core/drafts";
import type { Draft, Drafts } from "../core/drafts";
import { prKey } from "../core/pr-ref";
import type { PullRequestRef } from "../core/pr-ref";
import {
  commentDraftEntry,
  readCommentDraft,
  readSummaryDraft,
  summaryDraftEntry,
} from "../core/review-drafts";
import type { CommentDraft, ListedCommentDraft, SummaryDraft } from "../core/review-drafts";
import type { CollectedReviewThreads } from "../core/review-threads";

export type DraftStore = ReturnType<typeof createDraftStore>;
export type CommentEdit = Pick<CommentDraft, "body" | "updatedAt" | "source">;

const prefixOf = function prefixOf(pr: PullRequestRef): string {
  return `draft:${prKey(pr)}:`;
};

const commentPrefixOf = function commentPrefixOf(pr: PullRequestRef): string {
  return `comment:${prKey(pr)}:`;
};

const summaryKeyOf = function summaryKeyOf(pr: PullRequestRef): string {
  return `summary:${prKey(pr)}`;
};

const byPosition = function byPosition(a: ListedCommentDraft, b: ListedCommentDraft): number {
  return a.path.localeCompare(b.path) || a.line - b.line || a.id.localeCompare(b.id);
};

const draftRows = async function draftRows(kv: PluginKvStorage, pr: PullRequestRef) {
  const prefix = prefixOf(pr);
  const result = await kv.list(prefix);
  return Promise.all(
    result.map(async (key) => ({
      draft: draftSchema.safeParse(await kv.get(key)),
      key,
      reviewThreadId: key.slice(prefix.length),
    })),
  );
};

const splitDrafts = function splitDrafts(
  rows: Awaited<ReturnType<typeof draftRows>>,
  { threads, complete }: CollectedReviewThreads,
) {
  const resolvedById = new Map(threads.map((thread) => [thread.id, thread.resolved]));
  const drafts: Drafts = {};
  const staleKeys: string[] = [];
  for (const { key, reviewThreadId, draft } of rows) {
    const resolved = resolvedById.get(reviewThreadId);
    if (!draft.success || resolved === true || (resolved === undefined && complete)) {
      staleKeys.push(key);
    } else if (resolved === false) {
      drafts[reviewThreadId] = draft.data;
    }
  }
  return { drafts, staleKeys };
};

export const createDraftStore = function createDraftStore(kv: PluginKvStorage) {
  return {
    comment: async (pr: PullRequestRef, draftId: string) =>
      readCommentDraft(await kv.get(commentPrefixOf(pr) + draftId)),

    async comments(pr: PullRequestRef): Promise<ListedCommentDraft[]> {
      const prefix = commentPrefixOf(pr);
      const result2 = await kv.list(prefix);
      const listed = await Promise.all(
        result2.map(async (key) => {
          const draft = readCommentDraft(await kv.get(key));
          return draft === null ? null : { id: key.slice(prefix.length), ...draft };
        }),
      );
      return listed.filter((draft) => draft !== null).toSorted(byPosition);
    },

    delete: (pr: PullRequestRef, reviewThreadId: string) =>
      kv.delete(prefixOf(pr) + reviewThreadId),

    deleteComment: (pr: PullRequestRef, draftId: string) =>
      kv.delete(commentPrefixOf(pr) + draftId),

    async deleteReviewDrafts(pr: PullRequestRef) {
      const keys = [...(await kv.list(commentPrefixOf(pr))), summaryKeyOf(pr)];
      await Promise.all(keys.map((key) => kv.delete(key)));
    },

    async editComment(pr: PullRequestRef, draftId: string, edit: CommentEdit): Promise<boolean> {
      const key = commentPrefixOf(pr) + draftId;
      const draft = readCommentDraft(await kv.get(key));
      if (draft === null) {
        return false;
      }
      await kv.set(key, commentDraftEntry({ ...draft, ...edit }));
      return true;
    },

    knownDrafts: async (pr: PullRequestRef, collected: CollectedReviewThreads) =>
      splitDrafts(await draftRows(kv, pr), collected).drafts,

    async liveDrafts(pr: PullRequestRef, collected: CollectedReviewThreads): Promise<Drafts> {
      const { drafts, staleKeys } = splitDrafts(await draftRows(kv, pr), collected);
      await Promise.all(staleKeys.map((key) => kv.delete(key)));
      return drafts;
    },

    save: (pr: PullRequestRef, reviewThreadId: string, draft: Draft) =>
      kv.set(prefixOf(pr) + reviewThreadId, draft),

    saveComment: (pr: PullRequestRef, draftId: string, draft: CommentDraft) =>
      kv.set(commentPrefixOf(pr) + draftId, commentDraftEntry(draft)),

    saveSummary: (pr: PullRequestRef, draft: SummaryDraft) =>
      kv.set(summaryKeyOf(pr), summaryDraftEntry(draft)),

    summary: async (pr: PullRequestRef) => readSummaryDraft(await kv.get(summaryKeyOf(pr))),
  };
};
