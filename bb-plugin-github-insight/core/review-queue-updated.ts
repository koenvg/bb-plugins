import { loadedReviewQueueSchema } from "./review-queue-view";
import type { LoadedReviewQueue } from "./review-queue-view";

export const REVIEW_QUEUE_UPDATED_CHANNEL = "review-queue.updated";

export const readReviewQueueUpdate = function readReviewQueueUpdate(
  payload: unknown,
): LoadedReviewQueue | null {
  const parsed = loadedReviewQueueSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
};
