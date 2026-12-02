import { readPrVideo } from "./github/pr-video-content";
import { imageMergeBaseArgs, readPrImage } from "./github/pr-image-content";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract";
import type { GhResult, RenderMarkdownResult } from "./contract";
import {
  disableAutoMergeArgs,
  enableAutoMergeArgs,
  updatePullRequestBranchArgs,
} from "./github/branch-mutations";
import { checkRunDetailsArgs } from "./github/check-run-details-query";
import { addCommentArgs } from "./github/comment-mutation";
import {
  classifyGhFailure,
  ghProcessError,
  isGithubTimeout,
  parseGraphqlRateLimitReset,
  RATE_LIMIT_ARGS,
} from "./github/gh-failure";
import { createGhApi, rateLimitResetOf } from "./github/gh-api-client";
import { enqueuePullRequestArgs, mergePullRequestArgs } from "./github/merge-mutations";
import { readNotFoundPartial } from "./github/not-found-partial";
import { overviewPageArgs } from "./github/overview-query";
import { fitPrFilesPage, prFilesPageArgs } from "./github/pr-files-query";
import { prHeadArgs } from "./github/pr-head-query";
import { reviewQueueBatchArgs } from "./github/review-queue-query";
import { ADD_REVIEW_ARGS, addPullRequestReviewInput } from "./github/review-mutations";
import { teamPrPageArgs, VIEWER_TEAMS_ARGS } from "./github/team-prs-query";
import { replyToThreadArgs, setThreadResolvedArgs } from "./github/review-thread-mutations";
import { reviewThreadsPageArgs } from "./github/review-threads-query";
import { timelinePageArgs } from "./github/timeline-query";
import { countLocalCommitsAhead } from "./local-commits";
import { readTextFile } from "./read-text-file";
import { uploadImage } from "./github/upload-image";

const execFileAsync = promisify(execFile);

const spawnGh = async function spawnGh(
  args: string[],
  signal?: AbortSignal,
  stdin?: string,
): Promise<string> {
  const run = execFileAsync("gh", args, {
    maxBuffer: 64 * 1024 * 1024,
    signal,
  });
  run.child.stdin?.end(stdin);
  const { stdout } = await run;
  return stdout;
};

const ghText = createGhApi({ fetch: globalThis.fetch, runGh: spawnGh });
const stdoutOf = function stdoutOf(error: unknown): string {
  return typeof error === "object" && error !== null && "stdout" in error
    ? String(error.stdout)
    : "";
};

const gh = async function gh(
  args: string[],
  signal: AbortSignal,
  stdin?: string,
): Promise<unknown> {
  return JSON.parse(await ghText(args, signal, stdin)) as unknown;
};

// GitHub does not count `gh api rate_limit` against the rate limit.
const readRateLimitReset = async function readRateLimitReset(
  signal: AbortSignal,
): Promise<number | null> {
  try {
    return parseGraphqlRateLimitReset(await gh(RATE_LIMIT_ARGS, signal));
  } catch {
    return null;
  }
};

const ghFailureResult = async function ghFailureResult(
  error: unknown,
  signal: AbortSignal,
): Promise<Extract<GhResult, { ok: false }>> {
  const failure = classifyGhFailure(ghProcessError(error));
  if (failure.kind !== "rate_limited") {
    return { failure, ok: false };
  }
  return {
    failure: { ...failure, resetAt: rateLimitResetOf(error) ?? (await readRateLimitReset(signal)) },
    ok: false,
  };
};

const runGhJson = async function runGhJson(
  args: string[],
  signal: AbortSignal,
  stdin?: string,
): Promise<GhResult> {
  try {
    return { data: await gh(args, signal, stdin), ok: true };
  } catch (error) {
    return ghFailureResult(error, signal);
  }
};

// gh exits non-zero when GitHub returns data with errors, e.g. a tracked PR that no longer exists.
const runGhJsonAllowingNotFound = async function runGhJsonAllowingNotFound(
  args: string[],
  signal: AbortSignal,
): Promise<GhResult> {
  try {
    return { data: await gh(args, signal), ok: true };
  } catch (error) {
    const partial = readNotFoundPartial(stdoutOf(error));
    return partial === null ? ghFailureResult(error, signal) : { data: partial, ok: true };
  }
};

const runGhJsonRetryingTimeout = async function runGhJsonRetryingTimeout(
  args: string[],
  signal: AbortSignal,
): Promise<GhResult> {
  const result = await runGhJsonAllowingNotFound(args, signal);
  return !result.ok && isGithubTimeout(result.failure)
    ? runGhJsonAllowingNotFound(args, signal)
    : result;
};

const fetchReviewQueue = async function fetchReviewQueue(
  batches: string[][],
  signal: AbortSignal,
): Promise<GhResult> {
  const results = await Promise.all(batches.map((args) => runGhJsonRetryingTimeout(args, signal)));
  const failures = results.filter((result) => !result.ok);
  const failure =
    failures.find(({ failure: kindFailure }) => kindFailure.kind !== "failed") ?? failures[0];
  if (failure !== undefined) {
    return failure;
  }
  return { data: results.filter((result) => result.ok).map(({ data }) => data), ok: true };
};

const RENDER_MARKDOWN_ARGS = ["api", "markdown", "--input", "-"];

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    addComment: (request, context) => runGhJson(addCommentArgs(request), context.signal),
    countLocalCommitsAhead: (request) => countLocalCommitsAhead(request),
    disablePullRequestAutoMerge: (request, context) =>
      runGhJson(disableAutoMergeArgs(request), context.signal),
    enablePullRequestAutoMerge: (request, context) =>
      runGhJson(enableAutoMergeArgs(request), context.signal),
    enqueuePullRequest: (request, context) =>
      runGhJson(enqueuePullRequestArgs(request), context.signal),
    fetchCheckRunDetails: (request, context) =>
      runGhJson(checkRunDetailsArgs(request), context.signal),
    fetchImageMergeBase: (request, context) =>
      runGhJson(imageMergeBaseArgs(request), context.signal),
    fetchOverviewPage: (request, context) => runGhJson(overviewPageArgs(request), context.signal),
    fetchPrFiles: async (request, context): Promise<GhResult> => {
      const result = await runGhJson(prFilesPageArgs(request), context.signal);
      return result.ok ? { data: fitPrFilesPage(result.data), ok: true } : result;
    },
    fetchPrHead: (request, context) => runGhJson(prHeadArgs(request), context.signal),
    fetchReviewQueue: ({ tracked }, context) =>
      fetchReviewQueue(reviewQueueBatchArgs(tracked), context.signal),
    fetchReviewThreads: (request, context) =>
      runGhJson(reviewThreadsPageArgs(request), context.signal),
    fetchTeamPrPage: (request, context) => runGhJson(teamPrPageArgs(request), context.signal),
    fetchTimeline: (request, context) => runGhJson(timelinePageArgs(request), context.signal),
    fetchViewerTeams: (_request, context) => runGhJson(VIEWER_TEAMS_ARGS, context.signal),
    mergePullRequest: (request, context) =>
      runGhJson(mergePullRequestArgs(request), context.signal),
    readPrImage: (request, context) => readPrImage(request, context.signal),
    readPrVideo: (request, context) => readPrVideo(request, context.signal),
    readRateLimitReset: async (_request, context) => ({
      resetAt: await readRateLimitReset(context.signal),
    }),
    readTextFile: (request) => readTextFile(request),
    renderMarkdown: async ({ owner, repo, text }, context): Promise<RenderMarkdownResult> => {
      const input = JSON.stringify({ context: `${owner}/${repo}`, mode: "gfm", text });
      try {
        return { html: await ghText(RENDER_MARKDOWN_ARGS, context.signal, input), ok: true };
      } catch (error) {
        return ghFailureResult(error, context.signal);
      }
    },
    replyToThread: (request, context) => runGhJson(replyToThreadArgs(request), context.signal),
    setThreadResolved: (request, context) =>
      runGhJson(setThreadResolvedArgs(request), context.signal),
    submitReview: (request, context) =>
      runGhJson(ADD_REVIEW_ARGS, context.signal, addPullRequestReviewInput(request)),
    updatePullRequestBranch: (request, context) =>
      runGhJson(updatePullRequestBranchArgs(request), context.signal),
    uploadImage: (request, context) =>
      uploadImage(request, context.signal, { fetch: globalThis.fetch, gh: ghText }),
  },
});
