import { z } from "zod";

const loginActorSchema = z.object({
  __typename: z.enum(["User", "Bot", "Mannequin"]),
  login: z.string(),
});

export const reviewRequestNodeSchema = z.object({
  asCodeOwner: z.boolean(),
  requestedReviewer: z
    .discriminatedUnion("__typename", [
      loginActorSchema,
      z.object({ __typename: z.literal("Team"), slug: z.string() }),
    ])
    .nullable(),
});
export type ReviewRequestNode = z.infer<typeof reviewRequestNodeSchema>;

export const reviewNodeSchema = z.object({
  author: loginActorSchema.nullable(),
  state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
});
export type ReviewNode = z.infer<typeof reviewNodeSchema>;

export const reviewerSchema = z.object({
  codeOwner: z.boolean(),
  kind: z.enum(["user", "team", "bot"]),
  name: z.string(),
  state: z.enum(["pending", "approved", "changes_requested", "commented", "dismissed"]),
});
export type Reviewer = z.infer<typeof reviewerSchema>;

export const reviewerKey = function reviewerKey(reviewer: Pick<Reviewer, "kind" | "name">): string {
  return `${reviewer.kind}:${reviewer.name}`;
};

const REVIEW_STATE: Record<Exclude<ReviewNode["state"], "PENDING">, Reviewer["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

const actorKind = function actorKind(actor: z.infer<typeof loginActorSchema>): Reviewer["kind"] {
  return actor.__typename === "Bot" ? "bot" : "user";
};

const requestedReviewer = function requestedReviewer(request: ReviewRequestNode): Reviewer | null {
  const reviewer = request.requestedReviewer;
  if (reviewer === null) {
    return null;
  }
  const identity =
    reviewer.__typename === "Team"
      ? { kind: "team" as const, name: reviewer.slug }
      : { kind: actorKind(reviewer), name: reviewer.login };
  return { ...identity, codeOwner: request.asCodeOwner, state: "pending" };
};

const reviewedReviewer = function reviewedReviewer(review: ReviewNode): Reviewer | null {
  if (review.author === null || review.state === "PENDING") {
    return null;
  }
  return {
    codeOwner: false,
    kind: actorKind(review.author),
    name: review.author.login,
    state: REVIEW_STATE[review.state],
  };
};

export const buildReviewers = function buildReviewers(
  requests: readonly ReviewRequestNode[],
  reviews: readonly ReviewNode[],
): Reviewer[] {
  const byKey = new Map<string, Reviewer>();
  const candidates = [...requests.map(requestedReviewer), ...reviews.map(reviewedReviewer)];
  for (const reviewer of candidates) {
    if (reviewer === null) {
      continue;
    }
    const key = reviewerKey(reviewer);
    if (!byKey.has(key)) {
      byKey.set(key, reviewer);
    }
  }
  return [...byKey.values()];
};
