import { z } from "zod";
import { prStateSchema } from "./review-submit";

export const githubReviewStateSchema = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);

const latestReviewSchema = z
  .object({
    commit: z.object({ oid: z.string() }).nullable(),
    state: githubReviewStateSchema,
    submittedAt: z.string().nullable(),
  })
  .nullish();

const prHeadResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: z.string(),
        id: z.string(),
        state: prStateSchema,
        viewerDidAuthor: z.boolean(),
        viewerLatestReview: latestReviewSchema,
      }),
    }),
  }),
});

export const reviewVerdictSchema = githubReviewStateSchema.exclude(["PENDING"]);
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

export const viewerReviewSchema = z.object({
  commitOid: z.string().nullable(),
  state: reviewVerdictSchema,
  submittedAt: z.string(),
});
export type ViewerReview = z.infer<typeof viewerReviewSchema>;

export const prHeadSchema = z.object({
  oid: z.string(),
  prNodeId: z.string(),
  state: prStateSchema,
  viewerIsAuthor: z.boolean(),
  viewerReview: viewerReviewSchema.nullable(),
});
export type PrHead = z.infer<typeof prHeadSchema>;

export function parsePrHead(response: unknown): PrHead {
  const { id, headRefOid, state, viewerDidAuthor, viewerLatestReview } =
    prHeadResponseSchema.parse(response).data.repository.pullRequest;
  return {
    oid: headRefOid,
    prNodeId: id,
    state,
    viewerIsAuthor: viewerDidAuthor,
    viewerReview: submittedReview(viewerLatestReview),
  };
}

function submittedReview(review: z.infer<typeof latestReviewSchema>): ViewerReview | null {
  if (!review || review.state === "PENDING" || review.submittedAt === null) {
    return null;
  }
  return {
    commitOid: review.commit?.oid ?? null,
    state: review.state,
    submittedAt: review.submittedAt,
  };
}

const changedFilesSchema = z.object({
  data: z.object({
    repository: z.object({ pullRequest: z.object({ changedFiles: z.number().int() }) }),
  }),
});

export function changedFilesOf(response: unknown): number | null {
  const parsed = changedFilesSchema.safeParse(response);
  return parsed.success ? parsed.data.data.repository.pullRequest.changedFiles : null;
}
