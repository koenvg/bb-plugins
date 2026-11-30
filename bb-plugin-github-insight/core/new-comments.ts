import { isOtherPerson } from "./actor";

type Author = Parameters<typeof isOtherPerson>[0];

export interface PostedComment {
  id: string;
  postedAt: string;
}

export const postedAt = function postedAt(comment: {
  createdAt: string;
  publishedAt?: string | null;
}): string {
  return comment.publishedAt ?? comment.createdAt;
};

export const othersPrComments = function othersPrComments(
  comments: readonly { id: string; createdAt: string; author: Author }[],
  viewer: string,
): PostedComment[] {
  return comments
    .filter((comment) => isOtherPerson(comment.author, viewer))
    .map((comment) => ({ id: comment.id, postedAt: comment.createdAt }));
};

export const othersReviewTexts = function othersReviewTexts(
  reviews: readonly { id: string; submittedAt: string | null; body: string; author: Author }[],
  viewer: string,
): PostedComment[] {
  return reviews.flatMap(({ id, submittedAt, body, author }) =>
    submittedAt !== null && body !== "" && isOtherPerson(author, viewer)
      ? [{ id, postedAt: submittedAt }]
      : [],
  );
};

export const newCommentIds = function newCommentIds(
  comments: readonly PostedComment[],
  since: number | null,
  seen: ReadonlySet<string>,
): string[] {
  if (since === null) {
    return [];
  }
  return comments
    .filter((comment) => Date.parse(comment.postedAt) > since && !seen.has(comment.id))
    .map((comment) => comment.id);
};
