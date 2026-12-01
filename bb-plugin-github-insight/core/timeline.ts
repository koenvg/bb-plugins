import { z } from "zod";
import { actorSchema } from "./actor";
import type { SignMedia } from "./signed-media";
import { othersPrComments, othersReviewTexts } from "./new-comments";
import type { PostedComment } from "./new-comments";

const loginSchema = z.object({ login: z.string() }).nullable();

const lifecycleNode = <T extends string>(typename: T) =>
  z.object({
    __typename: z.literal(typename),
    actor: loginSchema,
    createdAt: z.string(),
    id: z.string(),
  });

const nodeSchema = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("IssueComment"),
    author: actorSchema,
    body: z.string(),
    bodyHTML: z.string(),
    createdAt: z.string(),
    id: z.string(),
    url: z.string(),
  }),
  z.object({
    __typename: z.literal("PullRequestReview"),
    author: actorSchema,
    body: z.string(),
    bodyHTML: z.string(),
    comments: z.object({
      nodes: z.array(z.object({ id: z.string() })),
      totalCount: z.number(),
    }),
    id: z.string(),
    state: z.enum(["PENDING", "COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"]),
    submittedAt: z.string().nullable(),
    url: z.string(),
  }),
  z.object({
    __typename: z.literal("PullRequestCommit"),
    commit: z.object({
      author: z.object({ name: z.string().nullable(), user: loginSchema }).nullable(),
      committedDate: z.string(),
      messageHeadline: z.string(),
      oid: z.string(),
    }),
    id: z.string(),
  }),
  lifecycleNode("ReadyForReviewEvent"),
  lifecycleNode("ClosedEvent"),
  lifecycleNode("ReopenedEvent"),
  lifecycleNode("MergedEvent"),
]);

const timelinePageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        author: loginSchema,
        body: z.string(),
        bodyHTML: z.string(),
        createdAt: z.string(),
        id: z.string(),
        locked: z.boolean(),
        timelineItems: z.object({
          nodes: z.array(nodeSchema),
          pageInfo: z.object({
            hasPreviousPage: z.boolean(),
            startCursor: z.string().nullable(),
          }),
        }),
        viewerCanUpdate: z.boolean(),
      }),
    }),
    viewer: z.object({ login: z.string() }),
  }),
});

const reviewStateSchema = z.enum(["commented", "approved", "changes_requested", "dismissed"]);
const lifecycleKindSchema = z.enum(["ready_for_review", "closed", "reopened", "merged"]);

const eventBase = { actor: z.string().nullable(), at: z.string(), id: z.string() };

export const timelineEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("comment"), ...eventBase, body: z.string(), url: z.string() }),
  z.object({
    kind: z.literal("review"),
    ...eventBase,
    body: z.string(),
    inlineCommentIds: z.array(z.string()),
    inlineCount: z.number(),
    state: reviewStateSchema,
    url: z.string(),
  }),
  z.object({ kind: z.literal("commit"), ...eventBase, headline: z.string(), oid: z.string() }),
  ...lifecycleKindSchema.options.map((kind) => z.object({ kind: z.literal(kind), ...eventBase })),
]);

export type TimelineEvent = z.infer<typeof timelineEventSchema>;
type CommitEvent = Extract<TimelineEvent, { kind: "commit" }>;

export type TimelineEntry =
  | Exclude<TimelineEvent, CommitEvent>
  | { kind: "commits"; id: string; actor: string | null; at: string; commits: CommitEvent[] };

export const prDescriptionSchema = z.object({
  at: z.string(),
  author: z.string().nullable(),
  body: z.string(),
});
export type PrDescription = z.infer<typeof prDescriptionSchema>;

export interface TimelinePage {
  prNodeId: string;
  description: PrDescription;
  locked: boolean;
  viewerCanUpdate: boolean;
  events: TimelineEvent[];
  othersComments: PostedComment[];
  ownPrRepliedAt: number | null;
  olderCursor: string | null;
}

type Node = z.infer<typeof nodeSchema>;

const LIFECYCLE_KIND = {
  ClosedEvent: "closed",
  MergedEvent: "merged",
  ReadyForReviewEvent: "ready_for_review",
  ReopenedEvent: "reopened",
} as const;

const toEvent = function toEvent(node: Node, signMedia: SignMedia): TimelineEvent | null {
  switch (node.__typename) {
    case "IssueComment": {
      return {
        actor: node.author?.login ?? null,
        at: node.createdAt,
        body: signMedia(node.body, node.bodyHTML),
        id: node.id,
        kind: "comment",
        url: node.url,
      };
    }
    case "PullRequestReview": {
      if (node.state === "PENDING" || node.submittedAt === null) {
        return null;
      }
      return {
        actor: node.author?.login ?? null,
        at: node.submittedAt,
        body: signMedia(node.body, node.bodyHTML),
        id: node.id,
        inlineCommentIds: node.comments.nodes.map(({ id }) => id),
        inlineCount: node.comments.totalCount,
        kind: "review",
        state: reviewStateSchema.parse(node.state.toLowerCase()),
        url: node.url,
      };
    }
    case "PullRequestCommit": {
      const { author } = node.commit;
      return {
        actor: author?.user?.login ?? author?.name ?? null,
        at: node.commit.committedDate,
        headline: node.commit.messageHeadline,
        id: node.id,
        kind: "commit",
        oid: node.commit.oid,
      };
    }
    default: {
      return {
        actor: node.actor?.login ?? null,
        at: node.createdAt,
        id: node.id,
        kind: LIFECYCLE_KIND[node.__typename],
      };
    }
  }
};

const isMergeClose = function isMergeClose(node: Node, nodes: readonly Node[]): boolean {
  return (
    node.__typename === "ClosedEvent" &&
    nodes.some((other) => other.__typename === "MergedEvent" && other.createdAt === node.createdAt)
  );
};

type NodeOf<T extends Node["__typename"]> = Extract<Node, { __typename: T }>;

const othersCommentsOf = function othersCommentsOf(
  nodes: readonly Node[],
  viewer: string,
): PostedComment[] {
  const comments = nodes.filter(
    (node): node is NodeOf<"IssueComment"> => node.__typename === "IssueComment",
  );
  const reviews = nodes.filter(
    (node): node is NodeOf<"PullRequestReview"> => node.__typename === "PullRequestReview",
  );
  return [...othersPrComments(comments, viewer), ...othersReviewTexts(reviews, viewer)];
};

const viewerRepliedAt = function viewerRepliedAt(nodes: readonly Node[], viewer: string): number {
  const times = nodes.flatMap((node) => {
    if (node.__typename === "IssueComment" && node.author?.login === viewer) {
      return [Date.parse(node.createdAt)];
    }
    if (
      node.__typename === "PullRequestReview" &&
      node.submittedAt !== null &&
      node.author?.login === viewer
    ) {
      return [Date.parse(node.submittedAt)];
    }
    return [];
  });
  return Math.max(0, ...times);
};

export const parseTimelinePage = function parseTimelinePage(
  response: unknown,
  signMedia: SignMedia,
): TimelinePage {
  const { viewer, repository } = timelinePageSchema.parse(response).data;
  const { pullRequest } = repository;
  const { nodes, pageInfo } = pullRequest.timelineItems;
  return {
    description: {
      at: pullRequest.createdAt,
      author: pullRequest.author?.login ?? null,
      body: signMedia(pullRequest.body, pullRequest.bodyHTML),
    },
    events: nodes.flatMap((node) => {
      if (isMergeClose(node, nodes)) {
        return [];
      }
      const event = toEvent(node, signMedia);
      return event === null ? [] : [event];
    }),
    locked: pullRequest.locked,
    olderCursor: pageInfo.hasPreviousPage ? pageInfo.startCursor : null,
    othersComments: othersCommentsOf(nodes, viewer.login),
    ownPrRepliedAt:
      pullRequest.author?.login === viewer.login ? viewerRepliedAt(nodes, viewer.login) : null,
    prNodeId: pullRequest.id,
    viewerCanUpdate: pullRequest.viewerCanUpdate,
  };
};

export const groupTimeline = function groupTimeline(
  events: readonly TimelineEvent[],
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const event of events) {
    const last = entries.at(-1);
    if (event.kind !== "commit") {
      entries.push(event);
    } else if (last?.kind === "commits") {
      last.commits.push(event);
      last.at = event.at;
    } else {
      entries.push({
        actor: event.actor,
        at: event.at,
        commits: [event],
        id: event.id,
        kind: "commits",
      });
    }
  }
  return entries;
};

export const mergeEvents = function mergeEvents(
  earlier: readonly TimelineEvent[],
  later: readonly TimelineEvent[],
): TimelineEvent[] {
  const latest = new Map(later.map((event) => [event.id, event]));
  const known = new Set(earlier.map(({ id }) => id));
  return [
    ...earlier.map((event) => latest.get(event.id) ?? event),
    ...later.filter(({ id }) => !known.has(id)),
  ];
};
