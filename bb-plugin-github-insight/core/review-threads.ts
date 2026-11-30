import { z } from "zod";
import { isOtherPerson } from "./actor";
import { postedAt } from "./new-comments";
import type { PostedComment } from "./new-comments";

export const MAX_THREAD_PAGES = 5;
export const MAX_COMMENT_BODY_CHARS = 4000;

const threadsPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(
            z.object({
              comments: z.object({
                nodes: z.array(
                  z.object({
                    author: z
                      .object({
                        __typename: z.string().optional(),
                        avatarUrl: z.string().optional(),
                        login: z.string(),
                      })
                      .nullable(),
                    body: z.string(),
                    bodyHTML: z.string(),
                    createdAt: z.string(),
                    diffHunk: z.string(),
                    id: z.string(),
                    publishedAt: z.string().nullable().optional(),
                    url: z.string(),
                  }),
                ),
                totalCount: z.number(),
              }),
              diffSide: z.enum(["LEFT", "RIGHT"]),
              id: z.string(),
              isOutdated: z.boolean(),
              isResolved: z.boolean(),
              line: z.number().nullable(),
              originalLine: z.number().nullable(),
              path: z.string(),
            }),
          ),
          pageInfo: z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() }),
        }),
      }),
    }),
    viewer: z.object({ login: z.string() }).optional(),
  }),
});
type ThreadsPage = z.infer<typeof threadsPageSchema>;

export const reviewCommentSchema = z.object({
  author: z.string(),
  avatarUrl: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
  diffHunk: z.string(),
  id: z.string(),
  url: z.string(),
});
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const reviewThreadSchema = z.object({
  comments: z.array(reviewCommentSchema),
  hasMoreComments: z.boolean(),
  id: z.string(),
  line: z.number().nullable(),
  originalLine: z.number().nullable(),
  outdated: z.boolean(),
  path: z.string(),
  resolved: z.boolean(),
  side: z.enum(["LEFT", "RIGHT"]),
});
export type ReviewThread = z.infer<typeof reviewThreadSchema>;

export const capCommentBody = function capCommentBody(body: string): string {
  if (body.length <= MAX_COMMENT_BODY_CHARS) {
    return body;
  }
  return `${body.slice(0, MAX_COMMENT_BODY_CHARS)}\n[cut at ${MAX_COMMENT_BODY_CHARS} characters]`;
};

const GHOST_AUTHOR = "ghost";

type ThreadNode =
  ThreadsPage["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"][number];

const toReviewThread = function toReviewThread(node: ThreadNode): ReviewThread {
  return {
    comments: node.comments.nodes.map(({ id, author, body, createdAt, url, diffHunk }) => ({
      author: author?.login ?? GHOST_AUTHOR,
      avatarUrl: author?.avatarUrl ?? null,
      body,
      createdAt,
      diffHunk,
      id,
      url,
    })),
    hasMoreComments: node.comments.totalCount > node.comments.nodes.length,
    id: node.id,
    line: node.line,
    originalLine: node.originalLine,
    outdated: node.isOutdated,
    path: node.path,
    resolved: node.isResolved,
    side: node.diffSide,
  };
};

const threadsOf = function threadsOf(page: ThreadsPage) {
  return page.data.repository.pullRequest.reviewThreads;
};

export const parseReviewThreads = function parseReviewThreads(pages: unknown[]): ReviewThread[] {
  return pages.flatMap((page) =>
    threadsOf(threadsPageSchema.parse(page)).nodes.map(toReviewThread),
  );
};

export interface CollectedReviewThreads {
  threads: ReviewThread[];
  othersComments: PostedComment[];
  bodyHtml: Map<string, string>;
  complete: boolean;
}

const othersCommentsOf = function othersCommentsOf(page: ThreadsPage): PostedComment[] {
  const viewer = page.data.viewer?.login;
  if (viewer === undefined) {
    return [];
  }
  return threadsOf(page).nodes.flatMap((thread) =>
    thread.comments.nodes
      .filter((comment) => isOtherPerson(comment.author, viewer))
      .map((comment) => ({ id: comment.id, postedAt: postedAt(comment) })),
  );
};

export const collectReviewThreads = async function collectReviewThreads(
  fetchPage: (after: string | null) => Promise<unknown>,
): Promise<CollectedReviewThreads> {
  const pages: ThreadsPage[] = [];
  const collect = async function collect(after: string | null): Promise<boolean> {
    const page = threadsPageSchema.parse(await fetchPage(after));
    pages.push(page);
    const { pageInfo } = threadsOf(page);
    const next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    return next !== null && pages.length < MAX_THREAD_PAGES ? collect(next) : next === null;
  };
  const complete = await collect(null);
  return {
    bodyHtml: new Map(
      pages.flatMap((page) =>
        threadsOf(page).nodes.flatMap((thread) =>
          thread.comments.nodes.map(({ id, bodyHTML }) => [id, bodyHTML] as const),
        ),
      ),
    ),
    complete,
    othersComments: pages.flatMap(othersCommentsOf),
    threads: pages.flatMap((page) => threadsOf(page).nodes.map(toReviewThread)),
  };
};
