import type {
  ActionResult,
  DisableAutoMergeRequest,
  EnableAutoMergeRequest,
  EnqueuePullRequestRequest,
  MergePullRequestRequest,
  RunPrActionRequest,
  UpdatePullRequestBranchRequest,
} from "../contract";
import { write } from "../github/gh-write";
import type { Written } from "../github/gh-write";
import type { CachedPr } from "../refresh/insight-service";
import type { PrTarget } from "../pr-lookup";

interface PrWritesDeps {
  cachedPr: (threadId: string) => Promise<CachedPr>;
  mergePullRequest: (target: PrTarget, request: MergePullRequestRequest) => Promise<unknown>;
  enqueuePullRequest: (target: PrTarget, request: EnqueuePullRequestRequest) => Promise<unknown>;
  updatePullRequestBranch: (
    target: PrTarget,
    request: UpdatePullRequestBranchRequest,
  ) => Promise<unknown>;
  enablePullRequestAutoMerge: (
    target: PrTarget,
    request: EnableAutoMergeRequest,
  ) => Promise<unknown>;
  disablePullRequestAutoMerge: (
    target: PrTarget,
    request: DisableAutoMergeRequest,
  ) => Promise<unknown>;
  refreshAfterWrite: (threadId: string) => Promise<void>;
  warn: (message: string) => void;
}

type GitHubWrite = (deps: PrWritesDeps) => Promise<unknown>;

const NO_PR_MESSAGE = "No pull request for this thread";
const NOT_READ_MESSAGE = "Refresh the PR and try again.";
const STALE: Written<never> = { message: "The PR changed. Refresh and try again.", ok: false };

type Cached = Extract<CachedPr, { kind: "cached" }>;

const writeFor = function writeFor(
  cached: Cached,
  request: RunPrActionRequest,
): GitHubWrite | null {
  const { target, pullRequestId, insight } = cached;
  const { expectedHeadOid } = request;
  const { mergeAction, autoMergeAction } = insight;
  if (request.action === "merge") {
    return mergeAction.kind === "merge"
      ? (deps) =>
          deps.mergePullRequest(target, {
            expectedHeadOid,
            mergeMethod: mergeAction.method,
            pullRequestId,
          })
      : null;
  }
  if (request.action === "enqueue") {
    return mergeAction.kind === "enqueue"
      ? (deps) => deps.enqueuePullRequest(target, { expectedHeadOid, pullRequestId })
      : null;
  }
  if (request.action === "update-merge" || request.action === "update-rebase") {
    const updateMethod = request.action === "update-merge" ? "MERGE" : "REBASE";
    return insight.canUpdateBranch
      ? (deps) =>
          deps.updatePullRequestBranch(target, { expectedHeadOid, pullRequestId, updateMethod })
      : null;
  }
  if (request.action === "enable-auto-merge") {
    return autoMergeAction.kind === "enable"
      ? (deps) =>
          deps.enablePullRequestAutoMerge(target, {
            expectedHeadOid,
            mergeMethod: autoMergeAction.method,
            pullRequestId,
          })
      : null;
  }
  return request.action === "disable-auto-merge" && autoMergeAction.kind === "disable"
    ? (deps) => deps.disablePullRequestAutoMerge(target, { pullRequestId })
    : null;
};

const gitHubWriteOf = function gitHubWriteOf(
  cached: CachedPr,
  request: RunPrActionRequest,
): Written<GitHubWrite> {
  if (cached.kind === "no_pr") {
    return { message: NO_PR_MESSAGE, ok: false };
  }
  if (cached.kind === "error") {
    return { message: cached.message, ok: false };
  }
  if (cached.kind === "not_cached") {
    return { message: NOT_READ_MESSAGE, ok: false };
  }
  const headGuarded = request.action !== "disable-auto-merge";
  if (headGuarded && cached.insight.pr.headOid !== request.expectedHeadOid) {
    return STALE;
  }
  const send = writeFor(cached, request);
  return send === null ? STALE : { ok: true, value: send };
};

export const createPrWrites = function createPrWrites(deps: PrWritesDeps) {
  const runPrAction = async function runPrAction(
    request: RunPrActionRequest,
  ): Promise<ActionResult> {
    const call = gitHubWriteOf(await deps.cachedPr(request.threadId), request);
    if (!call.ok) {
      return { kind: "error", message: call.message };
    }
    const written = await write(() => call.value(deps));
    if (!written.ok) {
      return { kind: "error", message: written.message };
    }
    await deps.refreshAfterWrite(request.threadId).catch((error: unknown) => {
      deps.warn(`Could not refresh the PR insight of thread ${request.threadId}: ${String(error)}`);
    });
    return { kind: "ok" };
  };

  return { runPrAction };
};
