import { z } from "zod";
import { queuePrSchema } from "./review-queue";
import { reviewStateSchema } from "./review-state";

export const reviewThreadStatusSchema = z.enum(["running", "needs_you", "idle", "error"]);
export type ReviewThreadStatus = z.infer<typeof reviewThreadStatusSchema>;

export const returnedReasonSchema = z.enum(["finished", "failed", "needs_you"]);
export type ReturnedReason = z.infer<typeof returnedReasonSchema>;

const linkedThreadSchema = z.object({
  id: z.string(),
  isReviewThread: z.boolean(),
  returned: returnedReasonSchema.nullable().default(null),
  status: reviewThreadStatusSchema,
});
export type LinkedThread = z.infer<typeof linkedThreadSchema>;

export const newActivitySchema = z.enum(["new_comments", "requested_again"]);
export type NewActivity = z.infer<typeof newActivitySchema>;

export const queueRowSchema = queuePrSchema.extend({ requested: z.boolean() });
export type QueueRow = z.infer<typeof queueRowSchema>;

const linkedQueuePrSchema = queueRowSchema.extend({
  newActivity: z.array(newActivitySchema).default([]),
  projectIds: z.array(z.string()),
  review: reviewStateSchema,
  thread: linkedThreadSchema.nullable(),
});
export type LinkedQueuePr = z.infer<typeof linkedQueuePrSchema>;

export const isReviewed = function isReviewed(pr: LinkedQueuePr): boolean {
  return pr.review === "reviewed" && pr.newActivity.length === 0;
};

const queueSectionSchema = z.array(
  z.object({ prs: z.array(linkedQueuePrSchema), repo: z.string() }),
);
export type QueueSection = z.infer<typeof queueSectionSchema>;

export const reviewQueueViewSchema = z.object({
  hasReturned: z.boolean().default(false),
  hasUnseen: z.boolean().default(false),
  loadedAt: z.number(),
  needsReview: queueSectionSchema,
  reviewed: queueSectionSchema,
  truncated: z.boolean(),
});
export type ReviewQueueView = z.infer<typeof reviewQueueViewSchema>;

export const loadedReviewQueueSchema = z.discriminatedUnion("kind", [
  reviewQueueViewSchema.extend({ kind: z.literal("ok") }),
  z.object({
    kind: z.literal("error"),
    lastGood: reviewQueueViewSchema.nullable(),
    message: z.string(),
  }),
]);
export type LoadedReviewQueue = z.infer<typeof loadedReviewQueueSchema>;

export const reviewQueueResultSchema = z.union([
  loadedReviewQueueSchema,
  z.object({ kind: z.literal("loading") }),
]);
export type ReviewQueueResult = z.infer<typeof reviewQueueResultSchema>;

export type AttentionReason = NewActivity | "updated_since_review";

export const ATTENTION_TEXT = {
  new_comments: "New comments",
  requested_again: "Review requested again",
  updated_since_review: "New commits",
} as const satisfies Record<AttentionReason, string>;

export const attentionReasons = function attentionReasons(pr: LinkedQueuePr): AttentionReason[] {
  const reasons = pr.review === "updated_since_review" ? ["updated_since_review" as const] : [];
  return [...reasons, ...pr.newActivity];
};

export type AgentState = "running" | "needs_you" | "finished" | "failed" | "idle";

const THREAD_STATUS_STATE: Record<ReviewThreadStatus, AgentState> = {
  error: "failed",
  idle: "idle",
  needs_you: "needs_you",
  running: "running",
};

const RETURNED_STATE: Record<ReturnedReason, AgentState> = {
  failed: "failed",
  finished: "finished",
  needs_you: "needs_you",
};

export const agentStateOf = function agentStateOf(thread: LinkedThread): AgentState {
  return thread.returned === null
    ? THREAD_STATUS_STATE[thread.status]
    : RETURNED_STATE[thread.returned];
};
