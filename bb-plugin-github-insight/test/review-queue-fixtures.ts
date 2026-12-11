import { buildReviewPrompt } from "../core/review-prompt";
import { isReviewed } from "../core/review-queue-view";
import type {
  ActionResult,
  InsightResult,
  LinkedQueuePr,
  LoadedReviewQueue,
  QueueSection,
  ReviewQueueResult,
  ReviewPrompts,
  ReviewQueueView,
} from "../contract";

export const queuePr = function queuePr(overrides: Partial<LinkedQueuePr> = {}): LinkedQueuePr {
  return {
    activity: null,
    author: "alice",
    ci: "passed",
    closedAt: null,
    createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    draft: false,
    headOid: "head-15",
    headRefName: "rate-limits",
    labels: [],
    newActivity: [],
    number: 15,
    projectIds: ["prj_api", "prj_api_old"],
    repo: "acme/api",
    requested: true,
    review: "needs_review",
    reviewDecision: "REVIEW_REQUIRED",
    state: "open",
    thread: null,
    title: "Add rate limits",
    updatedAt: new Date().toISOString(),
    url: "https://github.com/acme/api/pull/15",
    yourReview: null,
    ...overrides,
  };
};

export const section = function section(prs: LinkedQueuePr[]): QueueSection {
  return [...new Set(prs.map((pr) => pr.repo))].map((repo) => ({
    prs: prs.filter((pr) => pr.repo === repo),
    repo,
  }));
};

const LOADED_AT = Date.parse("2026-10-02T09:30:00Z");

export const view = function view(prs: LinkedQueuePr[], truncated = false): ReviewQueueView {
  return {
    hasReturned: false,
    hasUnseen: false,
    loadedAt: LOADED_AT,
    needsReview: section(prs.filter((pr) => !isReviewed(pr))),
    reviewed: section(prs.filter(isReviewed)),
    truncated,
  };
};

export const reviewThread = {
  id: "thr_review",
  isReviewThread: true,
  returned: null,
  status: "running",
} as const;

export const ok = function ok(queueView: ReviewQueueView): LoadedReviewQueue {
  return { kind: "ok", ...queueView };
};

export const unusedRpc = {
  addPrComment: () => ({ kind: "error" as const, message: "unused" }),
  createCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  deleteCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  discardDraft: () => ({ kind: "error" as const, message: "unused" }),
  getDrafts: () => ({ kind: "no_pr" as const }),
  getInsight: () => ({ kind: "no_pr" as const }),
  getPrBodyImage: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getPrImage: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getPrInsight: () => ({ kind: "no_pr" as const }),
  getPrSummary: () => ({ kind: "no_pr" as const }),
  getPrVideo: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getReview: () => ({ kind: "no_pr" as const }),
  getTimeline: () => ({ kind: "no_pr" as const }),
  listReviewPrompts: () => ({ defaultPrompt: "", projects: [] }),
  localCommitsAhead: () => ({ kind: "unknown" as const }),
  markCommentsSeen: () => ({ kind: "error" as const, message: "unused" }),
  prefetchPr: () => ({}),
  refresh: () => ({ kind: "no_pr" as const }),
  refreshPrInsight: () => ({ kind: "no_pr" as const }),
  reply: () => ({ kind: "post_failed" as const, message: "unused" }),
  runPrAction: () => ({ kind: "error" as const, message: "unused" }),
  saveCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  saveDraft: () => ({ kind: "error" as const, message: "unused" }),
  saveReviewPrompt: () => ({ defaultPrompt: "", projects: [] }),
  saveSummaryDraft: () => ({ kind: "error" as const, message: "unused" }),
  sendToAgent: () => ({ kind: "error" as const, message: "unused" }),
  setResolved: () => ({ kind: "error" as const, message: "unused" }),
  submitReview: () => ({ kind: "error" as const, message: "unused", url: null }),
  updateViewed: () => ({ kind: "error" as const, message: "unused" }),
};

export type QueueHandler = () => ReviewQueueResult | Promise<ReviewQueueResult>;

export interface PanelRpc {
  refreshReviewQueue: () => LoadedReviewQueue | Promise<LoadedReviewQueue>;
  startReview: () => { threadId: string } | Promise<{ threadId: string }>;
  getPrimaryHost: () => { hostId: string | null } | Promise<{ hostId: string | null }>;
  getReviewPrompt: (pr: {
    number: number;
    projectId: string;
    title: string;
    url: string;
  }) => { prompt: string } | Promise<{ prompt: string }>;
  listReviewPrompts: () => ReviewPrompts | Promise<ReviewPrompts>;
  saveReviewPrompt: (request: {
    projectId: string;
    prompt: string | null;
  }) => ReviewPrompts | Promise<ReviewPrompts>;
  archiveReview: () => ActionResult | Promise<ActionResult>;
  markReviewed: () => ActionResult | Promise<ActionResult>;
  markNeedsReview: () => ActionResult | Promise<ActionResult>;
  markQueueSeen: () => ActionResult | Promise<ActionResult>;
  markThreadOpened: () => ActionResult | Promise<ActionResult>;
  getPrInsight: () => InsightResult | Promise<InsightResult>;
  refreshPrInsight: () => InsightResult | Promise<InsightResult>;
}

export const panelRpc = function panelRpc(
  getReviewQueue: QueueHandler,
  rpc: Partial<PanelRpc> = {},
) {
  return {
    ...unusedRpc,
    archiveReview: () => ({ kind: "ok" as const }),
    getPrimaryHost: () => ({ hostId: "host-1" }),
    getReviewPrompt: (pr: { number: number; title: string; url: string }) => ({
      prompt: buildReviewPrompt(pr),
    }),
    getReviewQueue,
    markNeedsReview: () => ({ kind: "ok" as const }),
    markQueueSeen: () => ({ kind: "ok" as const }),
    markReviewed: () => ({ kind: "ok" as const }),
    markThreadOpened: () => ({ kind: "ok" as const }),
    refreshReviewQueue: async () => {
      const result = await getReviewQueue();
      if (result.kind === "loading") {
        throw new Error("unexpected loading");
      }
      return result;
    },
    startReview: () => ({ threadId: "thr_new" }),
    ...rpc,
  };
};
