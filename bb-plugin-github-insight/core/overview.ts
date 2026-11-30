import { z } from "zod";
import {
  checkRunNodeSchema,
  checkSchema,
  failingCheckRunIds,
  latestCheckCandidates,
  markWaitingStatuses,
  statusContextNodeSchema,
  toCheck,
} from "./checks";
import type { Check } from "./checks";
import {
  blockerSchema,
  buildBlockers,
  mergeableSchema,
  mergeStateStatusSchema,
  reviewDecisionSchema,
} from "./blockers";
import type { Blocker } from "./blockers";
import { autoMergeActionSchema, buildAutoMergeAction } from "./auto-merge";
import type { AutoMergeAction } from "./auto-merge";
import { canUpdateBranch } from "./branch-update";
import { parseFailureAnnotations } from "./failure";
import type { Annotation } from "./failure";
import { mergeQueueEntrySchema, mergeQueueSchema, toMergeQueue } from "./merge-queue";
import { buildMergeAction, mergeActionSchema, mergeMethodSchema } from "./merge-action";
import type { MergeAction } from "./merge-action";
import {
  buildReviewers,
  reviewerSchema,
  reviewNodeSchema,
  reviewRequestNodeSchema,
} from "./reviewers";

export const MAX_CONTEXT_PAGES = 5;

const overviewPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        commits: z.object({
          nodes: z.array(
            z.object({
              commit: z.object({
                statusCheckRollup: z
                  .object({
                    contexts: z.object({
                      nodes: z.array(
                        z.discriminatedUnion("__typename", [
                          checkRunNodeSchema,
                          statusContextNodeSchema,
                        ]),
                      ),
                      pageInfo: z.object({
                        endCursor: z.string().nullable(),
                        hasNextPage: z.boolean(),
                      }),
                    }),
                  })
                  .nullable(),
              }),
            }),
          ),
        }),
        isDraft: z.boolean(),
        number: z.number(),
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        title: z.string(),
        url: z.string(),
      }),
    }),
  }),
});
type OverviewPage = z.infer<typeof overviewPageSchema>;

const firstPageSchema = z.object({
  data: z.object({
    repository: z.object({
      autoMergeAllowed: z.boolean(),
      mergeCommitAllowed: z.boolean(),
      pullRequest: z.object({
        additions: z.number(),
        author: z.object({ login: z.string() }).nullable(),
        autoMergeRequest: z.object({ mergeMethod: mergeMethodSchema }).nullable(),
        baseRefName: z.string(),
        changedFiles: z.number(),
        deletions: z.number(),
        headRefName: z.string(),
        headRefOid: z.string(),
        headRepositoryOwner: z.object({ login: z.string() }).nullable(),
        id: z.string(),
        isCrossRepository: z.boolean(),
        isMergeQueueEnabled: z.boolean(),
        latestOpinionatedReviews: z.object({ nodes: z.array(reviewNodeSchema) }),
        mergeQueueEntry: mergeQueueEntrySchema,
        mergeStateStatus: mergeStateStatusSchema,
        mergeable: mergeableSchema,
        reviewDecision: reviewDecisionSchema,
        reviewRequests: z.object({ nodes: z.array(reviewRequestNodeSchema) }),
        reviewThreads: z.object({
          nodes: z.array(z.object({ isResolved: z.boolean() })),
        }),
      }),
      rebaseMergeAllowed: z.boolean(),
      squashMergeAllowed: z.boolean(),
      viewerDefaultMergeMethod: mergeMethodSchema,
    }),
  }),
});
type FirstPageRepository = z.infer<typeof firstPageSchema>["data"]["repository"];
type ReviewState = FirstPageRepository["pullRequest"];
type MergeSettings = Omit<FirstPageRepository, "pullRequest">;

const prStateSchema = z.enum(["open", "draft", "closed", "merged"]);
type PrState = z.infer<typeof prStateSchema>;

const PR_STATE: Record<OverviewPage["data"]["repository"]["pullRequest"]["state"], PrState> = {
  CLOSED: "closed",
  MERGED: "merged",
  OPEN: "open",
};

export const prInsightSchema = z.object({
  autoMergeAction: autoMergeActionSchema,
  blockers: z.array(blockerSchema),
  canUpdateBranch: z.boolean(),
  checks: z.array(checkSchema),
  mergeAction: mergeActionSchema,
  mergeQueue: mergeQueueSchema,
  pr: z.object({
    additions: z.number(),
    author: z.string().nullable(),
    baseRefName: z.string(),
    changedFiles: z.number(),
    deletions: z.number(),
    headOid: z.string(),
    headOwner: z.string().nullable(),
    headRefName: z.string(),
    isCrossRepository: z.boolean(),
    number: z.number(),
    state: prStateSchema,
    title: z.string(),
    url: z.string(),
  }),
  reviewers: z.array(reviewerSchema),
});
export type PrInsight = z.infer<typeof prInsightSchema>;

export interface PrReading {
  insight: PrInsight;
  pullRequestId: string;
}

const contextsOf = function contextsOf(page: OverviewPage) {
  const [head] = page.data.repository.pullRequest.commits.nodes;
  return head?.commit.statusCheckRollup?.contexts ?? null;
};

const nextContextsCursor = function nextContextsCursor(page: OverviewPage): string | null {
  const contexts = contextsOf(page);
  if (contexts === null || !contexts.pageInfo.hasNextPage) {
    return null;
  }
  return contexts.pageInfo.endCursor;
};

export interface GitHubReader {
  fetchOverviewPage: (after: string | null) => Promise<unknown>;
  fetchCheckRunDetails: (ids: string[]) => Promise<unknown>;
}

const readOverviewPages = async function readOverviewPages(
  fetchOverviewPage: GitHubReader["fetchOverviewPage"],
): Promise<{
  pages: [OverviewPage, ...OverviewPage[]];
  reviewState: ReviewState;
  mergeSettings: MergeSettings;
}> {
  const firstResponse = await fetchOverviewPage(null);
  const first = overviewPageSchema.parse(firstResponse);
  const { pullRequest: reviewState, ...mergeSettings } =
    firstPageSchema.parse(firstResponse).data.repository;
  const pages: [OverviewPage, ...OverviewPage[]] = [first];
  const collectContexts = async function collectContexts(after: string | null): Promise<void> {
    if (after === null || pages.length >= MAX_CONTEXT_PAGES) {
      return;
    }
    const page = overviewPageSchema.parse(await fetchOverviewPage(after));
    pages.push(page);
    await collectContexts(nextContextsCursor(page));
  };
  await collectContexts(nextContextsCursor(first));
  return { mergeSettings, pages, reviewState };
};

const readFailureAnnotations = async function readFailureAnnotations(
  fetchCheckRunDetails: GitHubReader["fetchCheckRunDetails"],
  ids: string[],
): Promise<Map<string, Annotation[]>> {
  if (ids.length === 0) {
    return new Map();
  }
  return parseFailureAnnotations(await fetchCheckRunDetails(ids));
};

const prHeader = function prHeader(page: OverviewPage, reviewState: ReviewState): PrInsight["pr"] {
  const pr = page.data.repository.pullRequest;
  const state = pr.isDraft && pr.state === "OPEN" ? "draft" : PR_STATE[pr.state];
  return {
    additions: reviewState.additions,
    author: reviewState.author?.login ?? null,
    baseRefName: reviewState.baseRefName,
    changedFiles: reviewState.changedFiles,
    deletions: reviewState.deletions,
    headOid: reviewState.headRefOid,
    headOwner: reviewState.isCrossRepository
      ? (reviewState.headRepositoryOwner?.login ?? null)
      : null,
    headRefName: reviewState.headRefName,
    isCrossRepository: reviewState.isCrossRepository,
    number: pr.number,
    state,
    title: pr.title,
    url: pr.url,
  };
};

const blockers = function blockers(
  reviewState: ReviewState,
  prState: PrInsight["pr"]["state"],
  checks: readonly Check[],
  mergeQueue: PrInsight["mergeQueue"],
): Blocker[] {
  return buildBlockers({
    checks,
    mergeQueue,
    mergeStateStatus: reviewState.mergeStateStatus,
    mergeable: reviewState.mergeable,
    prState,
    reviewDecision: reviewState.reviewDecision,
    unresolvedThreads: reviewState.reviewThreads.nodes.filter((thread) => !thread.isResolved)
      .length,
  });
};

const allowedMethods = function allowedMethods(settings: MergeSettings) {
  return {
    MERGE: settings.mergeCommitAllowed,
    REBASE: settings.rebaseMergeAllowed,
    SQUASH: settings.squashMergeAllowed,
  };
};

const mergeAction = function mergeAction(
  reviewState: ReviewState,
  settings: MergeSettings,
  prState: PrInsight["pr"]["state"],
  prBlockers: readonly Blocker[],
  mergeQueue: PrInsight["mergeQueue"],
): MergeAction {
  return buildMergeAction({
    allowedMethods: allowedMethods(settings),
    blockers: prBlockers,
    defaultMethod: settings.viewerDefaultMergeMethod,
    isInMergeQueue: mergeQueue !== null,
    isMergeQueueEnabled: reviewState.isMergeQueueEnabled,
    prState,
  });
};

const autoMergeAction = function autoMergeAction(
  reviewState: ReviewState,
  settings: MergeSettings,
  prState: PrInsight["pr"]["state"],
  prBlockers: readonly Blocker[],
): AutoMergeAction {
  return buildAutoMergeAction({
    allowedMethods: allowedMethods(settings),
    autoMergeAllowed: settings.autoMergeAllowed,
    autoMergeMethod: reviewState.autoMergeRequest?.mergeMethod ?? null,
    blockers: prBlockers,
    defaultMethod: settings.viewerDefaultMergeMethod,
    isMergeQueueEnabled: reviewState.isMergeQueueEnabled,
    prState,
  });
};

export const collectInsight = async function collectInsight(
  github: GitHubReader,
  now: number = Date.now(),
): Promise<PrReading> {
  const { pages, reviewState, mergeSettings } = await readOverviewPages(github.fetchOverviewPage);
  const latest = markWaitingStatuses(
    latestCheckCandidates(pages.flatMap((page) => contextsOf(page)?.nodes ?? [])),
    now,
  );
  const annotations = await readFailureAnnotations(
    github.fetchCheckRunDetails,
    failingCheckRunIds(latest),
  );
  const pr = prHeader(pages[0], reviewState);
  const checks = latest.map((candidate) => toCheck(candidate, annotations));
  const mergeQueue = toMergeQueue(reviewState.mergeQueueEntry);
  const prBlockers = blockers(reviewState, pr.state, checks, mergeQueue);
  return {
    insight: {
      autoMergeAction: autoMergeAction(reviewState, mergeSettings, pr.state, prBlockers),
      blockers: prBlockers,
      canUpdateBranch: canUpdateBranch({
        mergeQueue,
        mergeStateStatus: reviewState.mergeStateStatus,
        mergeable: reviewState.mergeable,
        prState: pr.state,
      }),
      checks,
      mergeAction: mergeAction(reviewState, mergeSettings, pr.state, prBlockers, mergeQueue),
      mergeQueue,
      pr,
      reviewers: buildReviewers(
        reviewState.reviewRequests.nodes,
        reviewState.latestOpinionatedReviews.nodes,
      ),
    },
    pullRequestId: reviewState.id,
  };
};
