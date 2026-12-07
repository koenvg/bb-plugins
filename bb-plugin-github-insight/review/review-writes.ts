import type {
  ActionResult,
  AddPullRequestReviewRequest,
  CreateCommentDraftRequest,
  CreateCommentDraftResult,
  DeleteCommentDraftRequest,
  DiscardDraftRequest,
  ReplyRequest,
  ReplyResult,
  SaveCommentDraftRequest,
  SaveDraftRequest,
  SaveSummaryDraftRequest,
  SetResolvedRequest,
  SubmitReviewRequest,
  SubmitReviewResult,
} from "../contract";
import { draftsCommit } from "../core/draft-commits";
import { pullRequestUrl } from "../core/pr-ref";
import type { PullRequestRef } from "../core/pr-ref";
import { hasText } from "../core/review-drafts";
import { closedReason, submitRules } from "../core/review-submit";
import type { ReviewEvent } from "../core/review-submit";
import type { ReviewUpdated } from "../core/review-updated";
import { write } from "../github/gh-write";
import type { Written } from "../github/gh-write";
import { submitReviewError } from "../github/review-mutations";
import { isPendingReply } from "../github/review-thread-mutations";
import { RECHECK_NO_PR } from "../pr-lookup";
import type { LookupOptions, PrResolution, PrTarget } from "../pr-lookup";
import type { DraftStore } from "./draft-store";
import type { BasisLoad, PrReview, ReviewLoad, ReviewService } from "./review-service";

interface ReviewWritesDeps {
  resolvePr: (threadId: string, options?: LookupOptions) => Promise<PrResolution>;
  replyToThread: (target: PrTarget, reviewThreadId: string, body: string) => Promise<unknown>;
  setThreadResolved: (
    target: PrTarget,
    reviewThreadId: string,
    resolved: boolean,
  ) => Promise<unknown>;
  loadReview: (threadId: string) => Promise<ReviewLoad>;
  loadBasis: (threadId: string) => Promise<BasisLoad>;
  submitReview: (target: PrTarget, request: AddPullRequestReviewRequest) => Promise<unknown>;
  drafts: DraftStore;
  publish: (update: ReviewUpdated) => void;
  publishDrafts: (update: ReviewUpdated) => void;
  refreshAfterWrite: (threadId: string) => Promise<void>;
  rereadReview: (target: PrTarget) => Promise<void>;
  markReviewed: (ref: PullRequestRef, commitOid: string) => Promise<ActionResult>;
  now: () => number;
  createLocalCommentDraft: ReviewService["createCommentDraft"];
  warn: (message: string) => void;
}

const NO_PR_MESSAGE = "No pull request for this thread";
const OWN_PR_MESSAGE = "On your own pull request you can only comment";

const reviewInput = function reviewInput(
  { head, commentDrafts }: PrReview,
  event: ReviewEvent,
  body: string,
): Written<AddPullRequestReviewRequest> {
  const { viewerIsAuthor, state } = head;
  const comments = commentDrafts.filter((draft) => hasText(draft.body));
  const rule = submitRules({
    body,
    commentCount: comments.length,
    state,
    viewerIsAuthor,
  }).find((candidate) => candidate.event === event);
  if (rule === undefined) {
    return { message: OWN_PR_MESSAGE, ok: false };
  }
  if (rule.disabledReason !== null) {
    return { message: rule.disabledReason, ok: false };
  }
  const commit = draftsCommit(commentDrafts, head.oid);
  if (!commit.ok) {
    return commit;
  }
  return {
    ok: true,
    value: {
      body,
      commitOid: commit.value,
      event,
      pullRequestId: head.prNodeId,
      threads: comments.map(({ path, side, line, startLine, body: commentBody }) => ({
        body: commentBody,
        line,
        path,
        side,
        startLine,
      })),
    },
  };
};

export const createReviewWrites = function createReviewWrites(deps: ReviewWritesDeps) {
  const targetOf = async function targetOf(threadId: string): Promise<Written<PrTarget>> {
    const resolution = await deps.resolvePr(threadId, RECHECK_NO_PR);
    if (resolution.kind === "pr") {
      return { ok: true, value: resolution.target };
    }
    return { message: resolution.kind === "error" ? resolution.message : NO_PR_MESSAGE, ok: false };
  };

  const refreshAfterWrite = async function refreshAfterWrite(threadId: string) {
    await deps.refreshAfterWrite(threadId).catch((error: unknown) => {
      deps.warn(`Could not refresh the PR insight of thread ${threadId}: ${String(error)}`);
    });
  };

  const rereadReview = async function rereadReview(target: PrTarget) {
    await deps.rereadReview(target).catch((error: unknown) => {
      deps.warn(`Could not reread the review of ${pullRequestUrl(target.ref)}: ${String(error)}`);
    });
  };

  const reply = async function reply({
    threadId,
    reviewThreadId,
    body,
    resolve,
  }: ReplyRequest): Promise<ReplyResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "post_failed", message: target.message };
    }
    const posted = await write(() => deps.replyToThread(target.value, reviewThreadId, body));
    if (!posted.ok) {
      return { kind: "post_failed", message: posted.message };
    }
    await deps.drafts.delete(target.value.ref, reviewThreadId).catch((error: unknown) => {
      deps.warn(
        `Posted a reply to ${reviewThreadId}, but could not delete its draft: ${String(error)}`,
      );
    });
    const pendingReviewUrl = isPendingReply(posted.value) ? pullRequestUrl(target.value.ref) : null;
    if (!resolve) {
      await rereadReview(target.value);
      return { kind: "posted", pendingReviewUrl, resolveError: null };
    }
    const resolved = await write(() => deps.setThreadResolved(target.value, reviewThreadId, true));
    await rereadReview(target.value);
    if (resolved.ok) {
      await refreshAfterWrite(threadId);
    }
    return {
      kind: "posted",
      pendingReviewUrl,
      resolveError: resolved.ok ? null : resolved.message,
    };
  };

  const setResolved = async function setResolved({
    threadId,
    reviewThreadId,
    resolved,
  }: SetResolvedRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    const written = await write(() =>
      deps.setThreadResolved(target.value, reviewThreadId, resolved),
    );
    if (written.ok) {
      await rereadReview(target.value);
      await refreshAfterWrite(threadId);
    }
    return written.ok ? { kind: "ok" } : { kind: "error", message: written.message };
  };

  const saveDraft = async function saveDraft({
    threadId,
    reviewThreadId,
    body,
  }: SaveDraftRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    await deps.drafts.save(target.value.ref, reviewThreadId, {
      body,
      source: "user",
      updatedAt: deps.now(),
    });
    return { kind: "ok" };
  };

  const discardDraft = async function discardDraft({
    threadId,
    reviewThreadId,
  }: DiscardDraftRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    await deps.drafts.delete(target.value.ref, reviewThreadId);
    deps.publishDrafts({ threadId });
    return { kind: "ok" };
  };

  const createCommentDraft = async function createCommentDraft({
    threadId,
    path,
    side,
    line,
  }: CreateCommentDraftRequest): Promise<CreateCommentDraftResult> {
    const loaded = await deps.loadBasis(threadId);
    if (loaded.kind !== "ok") {
      return { kind: "error", message: loaded.kind === "error" ? loaded.message : NO_PR_MESSAGE };
    }
    const { basis, target } = loaded;
    const closed = closedReason(basis.head.state);
    if (closed !== null) {
      return { kind: "error", message: closed };
    }
    const created = await deps.createLocalCommentDraft(threadId, target.ref, basis, {
      anchor: { line, path, side, startLine: null },
      source: "user",
    });
    return created.kind === "error" ? { kind: "error", message: created.message } : created;
  };

  const saveCommentDraft = async function saveCommentDraft({
    threadId,
    draftId,
    body,
  }: SaveCommentDraftRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    const edited = await deps.drafts.editComment(target.value.ref, draftId, {
      body,
      source: "user",
      updatedAt: deps.now(),
    });
    return edited ? { kind: "ok" } : { kind: "error", message: `Comment draft ${draftId} is gone` };
  };

  const deleteCommentDraft = async function deleteCommentDraft({
    threadId,
    draftId,
  }: DeleteCommentDraftRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    await deps.drafts.deleteComment(target.value.ref, draftId);
    deps.publishDrafts({ threadId });
    return { kind: "ok" };
  };

  const saveSummaryDraft = async function saveSummaryDraft({
    threadId,
    body,
  }: SaveSummaryDraftRequest): Promise<ActionResult> {
    const target = await targetOf(threadId);
    if (!target.ok) {
      return { kind: "error", message: target.message };
    }
    await deps.drafts.saveSummary(target.value.ref, {
      body,
      source: "user",
      updatedAt: deps.now(),
    });
    return { kind: "ok" };
  };

  const submitReview = async function submitReview({
    threadId,
    event,
    body,
  }: SubmitReviewRequest): Promise<SubmitReviewResult> {
    const loaded = await deps.loadReview(threadId);
    if (loaded.kind !== "ok") {
      return {
        kind: "error",
        message: loaded.kind === "error" ? loaded.message : NO_PR_MESSAGE,
        url: null,
      };
    }
    const input = reviewInput(loaded.review, event, body);
    if (!input.ok) {
      return { kind: "error", message: input.message, url: null };
    }
    const { ref } = loaded.target;
    const submitted = await write(() => deps.submitReview(loaded.target, input.value));
    if (!submitted.ok) {
      return { kind: "error", ...submitReviewError(submitted.message, pullRequestUrl(ref)) };
    }
    await deps.drafts.deleteReviewDrafts(ref).catch((error: unknown) => {
      deps.warn(
        `Submitted a review on thread ${threadId}, but could not delete its drafts: ${String(error)}`,
      );
    });
    await rereadReview(loaded.target);
    deps.publish({ threadId });
    await refreshAfterWrite(threadId);
    if (loaded.review.head.viewerIsAuthor) {
      return { kind: "submitted" };
    }
    const marked = await deps.markReviewed(ref, input.value.commitOid);
    return marked.kind === "error"
      ? { kind: "submitted", markError: marked.message }
      : { kind: "submitted" };
  };

  return {
    createCommentDraft,
    deleteCommentDraft,
    discardDraft,
    reply,
    saveCommentDraft,
    saveDraft,
    saveSummaryDraft,
    setResolved,
    submitReview,
  };
};
