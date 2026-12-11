import { videoResultSchema } from "./core/video-content";
import { imagePathSchema, imageSideSchema, imageResultSchema } from "./core/image-content";
import { prImageRefsSchema, prImageBasisSchema } from "./core/pr-image-basis";
import { repoFileSchema } from "./core/repo-file";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { draftsSchema } from "./core/drafts";
import { mergeMethodSchema } from "./core/merge-action";
import { prInsightSchema } from "./core/overview";
import { prSummarySchema } from "./core/summary";
import { reviewFileSchema } from "./core/pr-files";
import { viewedMarksSchema } from "./core/viewed-marks";
import { prHeadSchema } from "./core/pr-head";
import {
  commentDraftSchema,
  listedCommentDraftSchema,
  summaryDraftSchema,
} from "./core/review-drafts";
import { reviewPrSchema } from "./core/review-pr";
import { reviewEventSchema } from "./core/review-submit";
import { loadedReviewQueueSchema, reviewQueueResultSchema } from "./core/review-queue-view";
import { threadPlacementSchema } from "./core/thread-placement";
import { prDescriptionSchema, timelineEventSchema } from "./core/timeline";
import { ghFailureSchema } from "./github/gh-failure";

export type {
  LinkedQueuePr,
  LinkedThread,
  LoadedReviewQueue,
  NewActivity,
  QueueSection,
  ReviewQueueResult,
  ReviewQueueView,
  ReviewThreadStatus,
  ReturnedReason,
} from "./core/review-queue-view";

const prRequestFields = {
  number: z.number().int().positive(),
  owner: z.string().min(1),
  repo: z.string().min(1),
};

const prPageRequestSchema = z.object({ ...prRequestFields, after: z.string().nullable() }).strict();
export type PrPageRequest = z.infer<typeof prPageRequestSchema>;

const timelinePageRequestSchema = z
  .object({ ...prRequestFields, before: z.string().nullable() })
  .strict();
export type TimelinePageRequest = z.infer<typeof timelinePageRequestSchema>;

const teamPrPageRequestSchema = z
  .object({
    after: z.string().nullable(),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
    since: z.string().datetime(),
  })
  .strict();
export type TeamPrPageRequest = z.infer<typeof teamPrPageRequestSchema>;

const addCommentRequestSchema = z
  .object({ body: z.string().regex(/\S/u), subjectId: z.string().min(1) })
  .strict();
export type AddCommentRequest = z.infer<typeof addCommentRequestSchema>;

const checkRunDetailsRequestSchema = z.object({ ids: z.array(z.string().min(1)).min(1) }).strict();
export type CheckRunDetailsRequest = z.infer<typeof checkRunDetailsRequestSchema>;

const prFilesRequestSchema = z.object(prRequestFields).strict();
export type PrFilesRequest = z.infer<typeof prFilesRequestSchema>;

const prFilesPageRequestSchema = z
  .object({ ...prRequestFields, page: z.number().int().positive() })
  .strict();
export type PrFilesPageRequest = z.infer<typeof prFilesPageRequestSchema>;

const ghResultSchema = z.discriminatedUnion("ok", [
  z.object({ data: z.unknown(), ok: z.literal(true) }),
  z.object({ failure: ghFailureSchema, ok: z.literal(false) }),
]);
export type GhResult = z.infer<typeof ghResultSchema>;

const readTextFileRequestSchema = z
  .object({ cwd: z.string().nullable(), path: z.string().min(1) })
  .strict();
export type ReadTextFileRequest = z.infer<typeof readTextFileRequestSchema>;

const readTextFileResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string() }),
  z.object({ message: z.string(), ok: z.literal(false) }),
]);
export type ReadTextFileResult = z.infer<typeof readTextFileResultSchema>;

const uploadImageRequestSchema = z
  .object({
    cwd: z.string().nullable(),
    owner: prRequestFields.owner,
    path: z.string().min(1),
    repo: prRequestFields.repo,
  })
  .strict();
export type UploadImageRequest = z.infer<typeof uploadImageRequestSchema>;

const uploadImageResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), url: z.string() }),
  z.object({ message: z.string(), ok: z.literal(false) }),
]);
export type UploadImageResult = z.infer<typeof uploadImageResultSchema>;

const renderMarkdownRequestSchema = z
  .object({ owner: prRequestFields.owner, repo: prRequestFields.repo, text: z.string() })
  .strict();
export type RenderMarkdownRequest = z.infer<typeof renderMarkdownRequestSchema>;

const renderMarkdownResultSchema = z.discriminatedUnion("ok", [
  z.object({ html: z.string(), ok: z.literal(true) }),
  z.object({ failure: ghFailureSchema, ok: z.literal(false) }),
]);
export type RenderMarkdownResult = z.infer<typeof renderMarkdownResultSchema>;

const localCommitsRequestSchema = z
  .object({ branch: z.string().min(1), path: z.string().min(1) })
  .strict();
export type LocalCommitsRequest = z.infer<typeof localCommitsRequestSchema>;

const localCommitsAheadSchema = z.discriminatedUnion("kind", [
  z.object({ count: z.number().int().nonnegative(), kind: z.literal("count") }),
  z.object({ kind: z.literal("unknown") }),
]);
export type LocalCommitsAhead = z.infer<typeof localCommitsAheadSchema>;

const replyToThreadRequestSchema = z
  .object({ body: z.string().min(1), threadId: z.string().min(1) })
  .strict();
export type ReplyToThreadRequest = z.infer<typeof replyToThreadRequestSchema>;

const setThreadResolvedRequestSchema = z
  .object({ resolved: z.boolean(), threadId: z.string().min(1) })
  .strict();
export type SetThreadResolvedRequest = z.infer<typeof setThreadResolvedRequestSchema>;

const mergePullRequestRequestSchema = z
  .object({
    expectedHeadOid: z.string().min(1),
    mergeMethod: mergeMethodSchema,
    pullRequestId: z.string().min(1),
  })
  .strict();
export type MergePullRequestRequest = z.infer<typeof mergePullRequestRequestSchema>;

const enqueuePullRequestRequestSchema = mergePullRequestRequestSchema.omit({ mergeMethod: true });
export type EnqueuePullRequestRequest = z.infer<typeof enqueuePullRequestRequestSchema>;

const updatePullRequestBranchRequestSchema = enqueuePullRequestRequestSchema
  .extend({ updateMethod: z.enum(["MERGE", "REBASE"]) })
  .strict();
export type UpdatePullRequestBranchRequest = z.infer<typeof updatePullRequestBranchRequestSchema>;

const enableAutoMergeRequestSchema = mergePullRequestRequestSchema;
export type EnableAutoMergeRequest = z.infer<typeof enableAutoMergeRequestSchema>;

const disableAutoMergeRequestSchema = z.object({ pullRequestId: z.string().min(1) }).strict();
export type DisableAutoMergeRequest = z.infer<typeof disableAutoMergeRequestSchema>;

const addPullRequestReviewRequestSchema = z
  .object({
    body: z.string(),
    commitOid: z.string().min(1),
    event: reviewEventSchema,
    pullRequestId: z.string().min(1),
    threads: z.array(
      commentDraftSchema
        .pick({ line: true, path: true, side: true, startLine: true })
        .extend({ body: z.string().min(1) })
        .strict(),
    ),
  })
  .strict();
export type AddPullRequestReviewRequest = z.infer<typeof addPullRequestReviewRequestSchema>;

export const hostContract = defineRpcContract({
  addComment: {
    input: addCommentRequestSchema,
    output: ghResultSchema,
  },
  countLocalCommitsAhead: {
    input: localCommitsRequestSchema,
    output: localCommitsAheadSchema,
  },
  disablePullRequestAutoMerge: {
    input: disableAutoMergeRequestSchema,
    output: ghResultSchema,
  },
  enablePullRequestAutoMerge: {
    input: enableAutoMergeRequestSchema,
    output: ghResultSchema,
  },
  enqueuePullRequest: {
    input: enqueuePullRequestRequestSchema,
    output: ghResultSchema,
  },
  fetchCheckRunDetails: {
    input: checkRunDetailsRequestSchema,
    output: ghResultSchema,
  },
  fetchImageMergeBase: { input: prImageRefsSchema, output: ghResultSchema },
  fetchOverviewPage: {
    input: prPageRequestSchema,
    output: ghResultSchema,
  },
  fetchPrFiles: {
    input: prFilesPageRequestSchema,
    output: ghResultSchema,
  },
  fetchPrHead: {
    input: prFilesRequestSchema,
    output: ghResultSchema,
  },
  fetchReviewQueue: {
    input: z.object({ tracked: z.array(z.object(prRequestFields).strict()) }).strict(),
    output: ghResultSchema,
  },
  fetchReviewThreads: {
    input: prPageRequestSchema,
    output: ghResultSchema,
  },
  fetchTeamPrPage: {
    input: teamPrPageRequestSchema,
    output: ghResultSchema,
  },
  fetchTimeline: {
    input: timelinePageRequestSchema,
    output: ghResultSchema,
  },
  fetchViewerTeams: {
    input: z.object({}).strict(),
    output: ghResultSchema,
  },
  mergePullRequest: {
    input: mergePullRequestRequestSchema,
    output: ghResultSchema,
  },
  readPrImage: { input: repoFileSchema, output: imageResultSchema },
  readPrVideo: { input: repoFileSchema, output: videoResultSchema },
  readRateLimitReset: {
    input: z.object({}).strict(),
    output: z.object({ resetAt: z.number().nullable() }).strict(),
  },
  readTextFile: {
    input: readTextFileRequestSchema,
    output: readTextFileResultSchema,
  },
  renderMarkdown: {
    input: renderMarkdownRequestSchema,
    output: renderMarkdownResultSchema,
  },
  replyToThread: {
    input: replyToThreadRequestSchema,
    output: ghResultSchema,
  },
  setThreadResolved: {
    input: setThreadResolvedRequestSchema,
    output: ghResultSchema,
  },
  submitReview: {
    input: addPullRequestReviewRequestSchema,
    output: ghResultSchema,
  },
  updatePullRequestBranch: {
    input: updatePullRequestBranchRequestSchema,
    output: ghResultSchema,
  },
  uploadImage: {
    input: uploadImageRequestSchema,
    output: uploadImageResultSchema,
  },
});

export const insightResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({
    error: z.string().nullable(),
    insight: prInsightSchema,
    kind: z.literal("ok"),
    refreshedAt: z.number(),
  }),
]);
export type InsightResult = z.infer<typeof insightResultSchema>;

const reviewDraftsSchema = z.object({
  commentDrafts: z.array(listedCommentDraftSchema),
  drafts: draftsSchema,
  summaryDraft: summaryDraftSchema.nullable(),
});
export type ReviewDrafts = z.infer<typeof reviewDraftsSchema>;

const displayedDraftsSchema = reviewDraftsSchema.extend({
  draftMedia: z.record(z.string(), z.string()),
});
export type DisplayedDrafts = z.infer<typeof displayedDraftsSchema>;

export const reviewResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  displayedDraftsSchema.extend({
    files: z.array(reviewFileSchema),
    head: prHeadSchema,
    imageBasis: prImageBasisSchema.nullable().optional(),
    kind: z.literal("ok"),
    newCommentIds: z.array(z.string()),
    threads: threadPlacementSchema,
    viewedMarks: viewedMarksSchema,
  }),
]);
export type ReviewResult = z.infer<typeof reviewResultSchema>;

export const draftsResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  displayedDraftsSchema.extend({ kind: z.literal("ok") }),
]);
export type DraftsResult = z.infer<typeof draftsResultSchema>;

const threadRequestSchema = z.object({ threadId: z.string().min(1) }).strict();
const reviewRequestSchema = threadRequestSchema.extend({ fresh: z.boolean().optional() }).strict();

const prInsightRequestSchema = z.object(prRequestFields).strict();
export type PrInsightRequest = z.infer<typeof prInsightRequestSchema>;

const prSummaryRequestSchema = z
  .object({ ...prRequestFields, fresh: z.boolean().optional() })
  .strict();
export type PrSummaryRequest = z.infer<typeof prSummaryRequestSchema>;

export const prSummaryResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({
    kind: z.literal("ok"),
    summary: prSummarySchema,
    title: z.string(),
  }),
]);
export type PrSummaryResult = z.infer<typeof prSummaryResultSchema>;

const sendToAgentRequestSchema = z
  .object({ reviewThreadIds: z.array(z.string().min(1)).min(1), threadId: z.string().min(1) })
  .strict();

export const sendToAgentResultSchema = z.discriminatedUnion("kind", [
  z.object({
    delivery: z.enum(["sent", "queued"]),
    kind: z.literal("sent"),
    threadCount: z.number(),
  }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type SendToAgentResult = z.infer<typeof sendToAgentResultSchema>;

const replyRequestSchema = z
  .object({
    body: z.string().regex(/\S/u),
    resolve: z.boolean(),
    reviewThreadId: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();
export type ReplyRequest = z.infer<typeof replyRequestSchema>;

export const replyResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("posted"),
    pendingReviewUrl: z.string().nullable(),
    resolveError: z.string().nullable(),
  }),
  z.object({ kind: z.literal("post_failed"), message: z.string() }),
]);
export type ReplyResult = z.infer<typeof replyResultSchema>;

const setResolvedRequestSchema = z
  .object({
    resolved: z.boolean(),
    reviewThreadId: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();
export type SetResolvedRequest = z.infer<typeof setResolvedRequestSchema>;

export const actionResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type ActionResult = z.infer<typeof actionResultSchema>;

const timelineRequestSchema = z
  .object({
    before: z.string().nullable(),
    fresh: z.boolean().optional(),
    threadId: z.string().min(1),
  })
  .strict();

export const timelineResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_pr") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({
    description: prDescriptionSchema,
    events: z.array(timelineEventSchema),
    kind: z.literal("ok"),
    locked: z.boolean(),
    newCommentIds: z.array(z.string()),
    olderCursor: z.string().nullable(),
    prNodeId: z.string(),
    viewerCanUpdate: z.boolean(),
  }),
]);
export type TimelineResult = z.infer<typeof timelineResultSchema>;

const addPrCommentRequestSchema = z
  .object({
    body: z.string().regex(/\S/u),
    prNodeId: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();
export type AddPrCommentRequest = z.infer<typeof addPrCommentRequestSchema>;

const saveDraftRequestSchema = z
  .object({ body: z.string(), reviewThreadId: z.string().min(1), threadId: z.string().min(1) })
  .strict();
export type SaveDraftRequest = z.infer<typeof saveDraftRequestSchema>;

const updateViewedRequestSchema = z
  .object({
    remove: z.array(z.string().min(1)),
    set: viewedMarksSchema,
    threadId: z.string().min(1),
  })
  .strict();
export type UpdateViewedRequest = z.infer<typeof updateViewedRequestSchema>;

const markCommentsSeenRequestSchema = z
  .object({ commentIds: z.array(z.string().min(1)).min(1), threadId: z.string().min(1) })
  .strict();
export type MarkCommentsSeenRequest = z.infer<typeof markCommentsSeenRequestSchema>;

const discardDraftRequestSchema = z
  .object({ reviewThreadId: z.string().min(1), threadId: z.string().min(1) })
  .strict();
export type DiscardDraftRequest = z.infer<typeof discardDraftRequestSchema>;

const createCommentDraftRequestSchema = z
  .object({
    line: z.number().int().positive(),
    path: z.string().min(1),
    side: z.enum(["LEFT", "RIGHT"]),
    threadId: z.string().min(1),
  })
  .strict();
export type CreateCommentDraftRequest = z.infer<typeof createCommentDraftRequestSchema>;

export const createCommentDraftResultSchema = z.discriminatedUnion("kind", [
  z.object({ draftId: z.string(), kind: z.literal("created") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type CreateCommentDraftResult = z.infer<typeof createCommentDraftResultSchema>;

const saveCommentDraftRequestSchema = z
  .object({ body: z.string(), draftId: z.string().min(1), threadId: z.string().min(1) })
  .strict();
export type SaveCommentDraftRequest = z.infer<typeof saveCommentDraftRequestSchema>;

const deleteCommentDraftRequestSchema = z
  .object({ draftId: z.string().min(1), threadId: z.string().min(1) })
  .strict();
export type DeleteCommentDraftRequest = z.infer<typeof deleteCommentDraftRequestSchema>;

const saveSummaryDraftRequestSchema = z
  .object({ body: z.string(), threadId: z.string().min(1) })
  .strict();
export type SaveSummaryDraftRequest = z.infer<typeof saveSummaryDraftRequestSchema>;

const submitReviewRequestSchema = z
  .object({ body: z.string(), event: reviewEventSchema, threadId: z.string().min(1) })
  .strict();
export type SubmitReviewRequest = z.infer<typeof submitReviewRequestSchema>;

export const submitReviewResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("submitted"), markError: z.string().optional() }),
  z.object({ kind: z.literal("error"), message: z.string(), url: z.string().nullable() }),
]);
export type SubmitReviewResult = z.infer<typeof submitReviewResultSchema>;

const prRefRequestSchema = z
  .object({ number: z.number().int().positive(), repo: z.string().min(1) })
  .strict();

const markNeedsReviewRequestSchema = prRefRequestSchema;
export type MarkNeedsReviewRequest = z.infer<typeof markNeedsReviewRequestSchema>;

const markReviewedRequestSchema = prRefRequestSchema
  .extend({ headOid: z.string().min(1) })
  .strict();
export type MarkReviewedRequest = z.infer<typeof markReviewedRequestSchema>;

const markQueueSeenRequestSchema = z.object({ prs: z.array(prRefRequestSchema) }).strict();
export type MarkQueueSeenRequest = z.infer<typeof markQueueSeenRequestSchema>;

const newThreadRequestSchema = z.custom<NewThreadRequest>(
  (value) => typeof value === "object" && value !== null,
);

const startReviewRequestSchema = z
  .object({ pr: reviewPrSchema, request: newThreadRequestSchema })
  .strict();
export type StartReviewRequest = z.infer<typeof startReviewRequestSchema>;

export const startReviewResultSchema = z.object({ threadId: z.string() });
export type StartReviewResult = z.infer<typeof startReviewResultSchema>;
const primaryHostSchema = z.object({ hostId: z.string().nullable() });
const reviewPromptRequestSchema = reviewPrSchema
  .pick({ number: true, title: true, url: true })
  .extend({ projectId: z.string().min(1) })
  .strict();
const reviewPromptSchema = z.object({ prompt: z.string() });
export const projectReviewPromptSchema = z.object({
  id: z.string(),
  name: z.string(),
  prompt: z.string().nullable(),
});
export type ProjectReviewPrompt = z.infer<typeof projectReviewPromptSchema>;
const reviewPromptsSchema = z.object({
  defaultPrompt: z.string(),
  projects: z.array(projectReviewPromptSchema),
});
export type ReviewPrompts = z.infer<typeof reviewPromptsSchema>;
const saveReviewPromptRequestSchema = z
  .object({ projectId: z.string().min(1), prompt: z.string().nullable() })
  .strict();

export const prActionSchema = z.enum([
  "merge",
  "enqueue",
  "update-merge",
  "update-rebase",
  "enable-auto-merge",
  "disable-auto-merge",
]);
export type PrAction = z.infer<typeof prActionSchema>;

const runPrActionRequestSchema = z
  .object({
    action: prActionSchema,
    expectedHeadOid: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();
export type RunPrActionRequest = z.infer<typeof runPrActionRequestSchema>;

export const rpcContract = defineRpcContract({
  addPrComment: { input: addPrCommentRequestSchema, output: actionResultSchema },
  archiveReview: { input: threadRequestSchema, output: actionResultSchema },
  createCommentDraft: {
    input: createCommentDraftRequestSchema,
    output: createCommentDraftResultSchema,
  },
  deleteCommentDraft: { input: deleteCommentDraftRequestSchema, output: actionResultSchema },
  discardDraft: { input: discardDraftRequestSchema, output: actionResultSchema },
  getDrafts: { input: threadRequestSchema, output: draftsResultSchema },
  getInsight: { input: threadRequestSchema, output: insightResultSchema },
  getPrBodyImage: {
    input: repoFileSchema.extend({ threadId: z.string().min(1) }).strict(),
    output: imageResultSchema,
  },
  getPrImage: {
    input: z
      .object({
        expectedBasisKey: z.string(),
        path: imagePathSchema,
        side: imageSideSchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: imageResultSchema,
  },
  getPrInsight: { input: prInsightRequestSchema, output: insightResultSchema },
  getPrSummary: { input: prSummaryRequestSchema, output: prSummaryResultSchema },
  getPrVideo: {
    input: z
      .object({
        expectedBasisKey: z.string(),
        path: imagePathSchema,
        side: imageSideSchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: videoResultSchema,
  },
  getPrimaryHost: { input: z.object({}).strict(), output: primaryHostSchema },
  getReview: { input: reviewRequestSchema, output: reviewResultSchema },
  getReviewPrompt: { input: reviewPromptRequestSchema, output: reviewPromptSchema },
  getReviewQueue: { input: z.object({}).strict(), output: reviewQueueResultSchema },
  getTimeline: { input: timelineRequestSchema, output: timelineResultSchema },
  listReviewPrompts: { input: z.object({}).strict(), output: reviewPromptsSchema },
  localCommitsAhead: { input: threadRequestSchema, output: localCommitsAheadSchema },
  markCommentsSeen: { input: markCommentsSeenRequestSchema, output: actionResultSchema },
  markNeedsReview: { input: markNeedsReviewRequestSchema, output: actionResultSchema },
  markQueueSeen: { input: markQueueSeenRequestSchema, output: actionResultSchema },
  markReviewed: { input: markReviewedRequestSchema, output: actionResultSchema },
  markThreadOpened: { input: threadRequestSchema, output: actionResultSchema },
  prefetchPr: { input: threadRequestSchema, output: z.object({}).strict() },
  refresh: { input: threadRequestSchema, output: insightResultSchema },
  refreshPrInsight: { input: prInsightRequestSchema, output: insightResultSchema },
  refreshReviewQueue: { input: z.object({}).strict(), output: loadedReviewQueueSchema },
  reply: { input: replyRequestSchema, output: replyResultSchema },
  runPrAction: { input: runPrActionRequestSchema, output: actionResultSchema },
  saveCommentDraft: { input: saveCommentDraftRequestSchema, output: actionResultSchema },
  saveDraft: { input: saveDraftRequestSchema, output: actionResultSchema },
  saveReviewPrompt: { input: saveReviewPromptRequestSchema, output: reviewPromptsSchema },
  saveSummaryDraft: { input: saveSummaryDraftRequestSchema, output: actionResultSchema },
  sendToAgent: { input: sendToAgentRequestSchema, output: sendToAgentResultSchema },
  setResolved: { input: setResolvedRequestSchema, output: actionResultSchema },
  startReview: { input: startReviewRequestSchema, output: startReviewResultSchema },
  submitReview: { input: submitReviewRequestSchema, output: submitReviewResultSchema },
  updateViewed: { input: updateViewedRequestSchema, output: actionResultSchema },
});
