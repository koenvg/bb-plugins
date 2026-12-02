import { z } from "zod";
import { reviewDecisionSchema } from "./blockers";
import { actorSchema, isOtherPerson } from "./actor";
import { othersPrComments, othersReviewTexts, postedAt } from "./new-comments";
import { githubReviewStateSchema, reviewVerdictSchema } from "./pr-head";
import type { ReviewVerdict } from "./pr-head";
import type { PullRequestRef } from "./pr-ref";

export const REVIEW_QUEUE_PAGE_SIZE = 50;
export const TEAM_PR_WINDOW_MS = 7 * 24 * 3_600_000;

// Preserve ASCII host and scheme matching; Unicode ignoreCase also folds ſ and K.
const githubHost = String.raw`[gG][iI][tT][hH][uU][bB]\.[cC][oO][mM]`;
const httpsPrefix = `[hH][tT][tT][pP][sS]://(?:[^@/]+@)?${githubHost}/`;
const sshHost = `[gG][iI][tT]@${githubHost}`;
const GITHUB_REMOTE = new RegExp(
  String.raw`^(?:${httpsPrefix}|[sS][sS][hH]://${sshHost}/|${sshHost}:)(?<owner>[^/]+)/(?<repository>[^/]+?)(?:\.[gG][iI][tT])?/?$`,
  "u",
);

export const parseGithubRepo = function parseGithubRepo(remoteUrl: string | null): string | null {
  if (remoteUrl === null) {
    return null;
  }
  const match = GITHUB_REMOTE.exec(remoteUrl.trim());
  if (match === null) {
    return null;
  }
  return `${match[1]}/${match[2]}`.toLowerCase();
};

export const prLabelSchema = z.object({ color: z.string(), name: z.string() });
export type PrLabel = z.infer<typeof prLabelSchema>;

const rollupStateSchema = z.enum(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]);

const prNodeSchema = z.object({
  author: z.object({ login: z.string() }).nullable(),
  closedAt: z.string().nullable(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z.object({ state: rollupStateSchema }).nullable(),
        }),
      }),
    ),
  }),
  createdAt: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  isDraft: z.boolean(),
  labels: z.object({ nodes: z.array(prLabelSchema) }).nullish(),
  latestOpinionatedReviews: z.object({
    nodes: z.array(
      z.object({
        author: z.object({ login: z.string() }).nullable(),
        state: githubReviewStateSchema,
      }),
    ),
  }),
  mergedAt: z.string().nullable(),
  number: z.number(),
  repository: z.object({ nameWithOwner: z.string() }),
  reviewDecision: reviewDecisionSchema,
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  title: z.string(),
  updatedAt: z.string(),
  url: z.string(),
  viewerLatestReview: z.object({ state: githubReviewStateSchema }).nullish(),
});
type PrNode = z.infer<typeof prNodeSchema>;

const trackedPrNodeSchema = prNodeSchema.extend({
  comments: z.object({
    nodes: z.array(z.object({ author: actorSchema, createdAt: z.string(), id: z.string() })),
  }),
  reviews: z.object({
    nodes: z.array(
      z.object({
        author: actorSchema,
        body: z.string(),
        comments: z.object({
          nodes: z.array(
            z.object({ createdAt: z.string(), id: z.string(), publishedAt: z.string().nullable() }),
          ),
        }),
        id: z.string(),
        submittedAt: z.string().nullable(),
      }),
    ),
  }),
  timelineItems: z.object({
    nodes: z.array(
      z.object({ createdAt: z.string().optional(), requestedReviewer: actorSchema.optional() }),
    ),
  }),
});
type ActivityNode = z.infer<typeof trackedPrNodeSchema>;

const searchSchema = z.object({ issueCount: z.number(), nodes: z.array(prNodeSchema) });
type Search = z.infer<typeof searchSchema>;

const batchResponsesSchema = z.array(z.object({ data: z.record(z.string(), z.unknown()) }));

const reviewQueueDataSchema = z
  .object({
    reviewRequests: searchSchema,
    viewer: z.object({ login: z.string() }),
  })
  .catchall(z.unknown());

const trackedNodeSchema = z
  .object({ pullRequest: trackedPrNodeSchema.nullable() })
  .nullable()
  .optional();

export const ciStateSchema = z.enum(["passed", "failed", "running", "none"]);
export type CiState = z.infer<typeof ciStateSchema>;

const CI_STATE: Record<z.infer<typeof rollupStateSchema>, CiState> = {
  ERROR: "failed",
  EXPECTED: "running",
  FAILURE: "failed",
  PENDING: "running",
  SUCCESS: "passed",
};

const PR_STATE = { CLOSED: "closed", MERGED: "merged", OPEN: "open" } as const;

export const prStateSchema = z.enum(["open", "merged", "closed"]);
export type PrState = z.infer<typeof prStateSchema>;

const postedCommentSchema = z.object({ id: z.string(), postedAt: z.string() });

const prActivitySchema = z.object({
  conversationComments: z.array(postedCommentSchema),
  inlineComments: z.array(postedCommentSchema),
  lastRequestedAt: z.string().nullable(),
});
export type PrActivity = z.infer<typeof prActivitySchema>;

export const queuePrSchema = z.object({
  activity: prActivitySchema.nullable().default(null),
  author: z.string().nullable(),
  ci: ciStateSchema,
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  draft: z.boolean(),
  headOid: z.string(),
  headRefName: z.string(),
  labels: z.array(prLabelSchema).default([]),
  number: z.number(),
  repo: z.string(),
  reviewDecision: reviewDecisionSchema,
  state: prStateSchema,
  title: z.string(),
  updatedAt: z.string(),
  url: z.string(),
  yourReview: reviewVerdictSchema.nullable(),
});
export type QueuePr = z.infer<typeof queuePrSchema>;

export const queueListSchema = z.object({
  groups: z.array(z.object({ prs: z.array(queuePrSchema), repo: z.string() })),
  truncated: z.boolean(),
});
export type QueueList = z.infer<typeof queueListSchema>;

export const trackedAlias = function trackedAlias(index: number): string {
  return `t${index}`;
};

export interface FetchedQueue {
  requests: QueueList;
  tracked: QueuePr[];
  gone: PullRequestRef[];
}

const isViewer = function isViewer(login: string | undefined, viewer: string): boolean {
  return login?.toLowerCase() === viewer.toLowerCase();
};

const yourReviewOf = function yourReviewOf(node: PrNode, viewer: string): ReviewVerdict | null {
  // A later comment does not cancel an approval, so the opinionated review wins over the latest one.
  const opinion = node.latestOpinionatedReviews.nodes.find((review) =>
    isViewer(review.author?.login, viewer),
  )?.state;
  if (opinion === "APPROVED" || opinion === "CHANGES_REQUESTED") {
    return opinion;
  }
  const latestState = node.viewerLatestReview?.state;
  return latestState === "DISMISSED" || latestState === "COMMENTED" ? latestState : null;
};

const toQueuePr = function toQueuePr(node: PrNode, viewer: string): QueuePr {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup ?? null;
  return {
    activity: null,
    author: node.author?.login ?? null,
    ci: rollup === null ? "none" : CI_STATE[rollup.state],
    closedAt: node.mergedAt ?? node.closedAt,
    createdAt: node.createdAt,
    draft: node.isDraft,
    headOid: node.headRefOid,
    headRefName: node.headRefName,
    labels: node.labels?.nodes ?? [],
    number: node.number,
    repo: node.repository.nameWithOwner,
    reviewDecision: node.reviewDecision,
    state: PR_STATE[node.state],
    title: node.title,
    updatedAt: node.updatedAt,
    url: node.url,
    yourReview: yourReviewOf(node, viewer),
  };
};

const toQueueList = function toQueueList(search: Search, viewer: string): QueueList {
  const byRepo = new Map<string, QueuePr[]>();
  for (const pr of search.nodes.map((node) => toQueuePr(node, viewer))) {
    byRepo.set(pr.repo, [...(byRepo.get(pr.repo) ?? []), pr]);
  }
  const groups = [...byRepo]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([repo, prs]) => ({
      prs: prs.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      repo,
    }));
  return { groups, truncated: search.issueCount > REVIEW_QUEUE_PAGE_SIZE };
};

const latest = function latest(times: string[]): string | null {
  let newest: string | null = null;
  for (const at of times) {
    if (newest === null || Date.parse(at) > Date.parse(newest)) {
      newest = at;
    }
  }
  return newest;
};

const activityOf = function activityOf(node: ActivityNode, viewer: string): PrActivity {
  const reviews = node.reviews.nodes.filter(
    (review) => review.submittedAt !== null && isOtherPerson(review.author, viewer),
  );
  const inlineComments = reviews.flatMap((review) =>
    review.comments.nodes.map((comment) => ({ id: comment.id, postedAt: postedAt(comment) })),
  );
  const requestTimes = node.timelineItems.nodes.flatMap(({ createdAt, requestedReviewer }) =>
    createdAt !== undefined &&
    requestedReviewer?.__typename === "User" &&
    requestedReviewer.login === viewer
      ? [createdAt]
      : [],
  );
  return {
    conversationComments: [
      ...othersPrComments(node.comments.nodes, viewer),
      ...othersReviewTexts(node.reviews.nodes, viewer),
    ],
    inlineComments,
    lastRequestedAt: latest(requestTimes),
  };
};

const closedBefore = function closedBefore(node: PrNode, at: number): boolean {
  const closedAt = node.mergedAt ?? node.closedAt;
  return node.state !== "OPEN" && (closedAt === null || Date.parse(closedAt) < at);
};

const isAuthor = function isAuthor(node: PrNode, viewer: string): boolean {
  return isViewer(node.author?.login, viewer);
};

export const parseReviewQueue = function parseReviewQueue(
  batchResponses: unknown,
  trackedRefs: readonly PullRequestRef[],
  now: number,
): FetchedQueue {
  const batches = batchResponsesSchema.parse(batchResponses);
  const data = reviewQueueDataSchema.parse(
    Object.assign({}, ...batches.map((batch) => batch.data)),
  );
  const viewer = data.viewer.login;
  const tracked: QueuePr[] = [];
  const gone: PullRequestRef[] = [];
  for (const [index, ref] of trackedRefs.entries()) {
    const node = trackedNodeSchema.parse(data[trackedAlias(index)])?.pullRequest ?? null;
    if (node === null || closedBefore(node, now - TEAM_PR_WINDOW_MS) || isAuthor(node, viewer)) {
      gone.push(ref);
    } else {
      tracked.push({ ...toQueuePr(node, viewer), activity: activityOf(node, viewer) });
    }
  }
  return { gone, requests: toQueueList(data.reviewRequests, viewer), tracked };
};
