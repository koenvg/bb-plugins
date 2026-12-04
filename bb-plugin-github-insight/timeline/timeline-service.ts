import type {
  ActionResult,
  AddCommentRequest,
  AddPrCommentRequest,
  TimelineResult,
} from "../contract";
import { newCommentIds } from "../core/new-comments";
import { prKey } from "../core/pr-ref";
import type { PullRequestRef } from "../core/pr-ref";
import type { ReviewUpdated } from "../core/review-updated";
import type { SignMedia } from "../core/signed-media";
import { parseTimelinePage } from "../core/timeline";
import { GhFailureError, ghFailureText } from "../github/gh-failure";
import { write } from "../github/gh-write";
import type { PrResolution, PrTarget } from "../pr-lookup";
import { createReadCache } from "../refresh/read-cache";

interface TimelineServiceDeps {
  resolvePr: (threadId: string) => Promise<PrResolution>;
  fetchTimelinePage: (target: PrTarget, before: string | null) => Promise<unknown>;
  addComment: (target: PrTarget, request: AddCommentRequest) => Promise<unknown>;
  newCommentBasis: (pr: PullRequestRef) => Promise<{ markedAt: number | null; seen: Set<string> }>;
  signMedia: SignMedia;
  publish: (update: ReviewUpdated) => void;
  now: () => number;
}

const unsigned: SignMedia = (markdown) => markdown;

const sameTimeline = function sameTimeline(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(parseTimelinePage(a, unsigned)) ===
    JSON.stringify(parseTimelinePage(b, unsigned))
  );
};

export const createTimelineService = function createTimelineService(deps: TimelineServiceDeps) {
  const newestPages = createReadCache<unknown>({ now: deps.now, sameData: sameTimeline });
  const viewers = new Map<string, Set<string>>();

  const revalidate = function revalidate(target: PrTarget, threadId: string): void {
    const key = prKey(target.ref);
    const known = viewers.get(key) ?? new Set<string>();
    viewers.set(key, known.add(threadId));
    if (newestPages.isFresh(key)) {
      return;
    }
    const run = async () => {
      try {
        const { changed } = await newestPages.shared(key, () =>
          deps.fetchTimelinePage(target, null),
        );
        if (changed) {
          for (const viewer of known) {
            deps.publish({ threadId: viewer });
          }
        }
      } catch {
        // Revalidation is best-effort; cached data stays visible.
      }
    };
    void run();
  };

  const readPage = async function readPage(
    threadId: string,
    target: PrTarget,
    before: string | null,
    fresh: boolean,
  ): Promise<unknown> {
    if (before !== null) {
      return deps.fetchTimelinePage(target, before);
    }
    const key = prKey(target.ref);
    const read = () => deps.fetchTimelinePage(target, null);
    if (fresh) {
      const fetched = await newestPages.fetch(key, read);
      return fetched.value;
    }
    const cached = newestPages.peek(key);
    if (cached === null) {
      const fetched = await newestPages.shared(key, read);
      return fetched.value;
    }
    revalidate(target, threadId);
    return cached;
  };

  const getTimeline = async function getTimeline(
    threadId: string,
    before: string | null,
    fresh = false,
  ): Promise<TimelineResult> {
    const resolution = await deps.resolvePr(threadId);
    if (resolution.kind !== "pr") {
      return resolution;
    }
    try {
      const [{ othersComments, ownPrRepliedAt, ...page }, { markedAt, seen }] = await Promise.all([
        readPage(threadId, resolution.target, before, fresh).then((response) =>
          parseTimelinePage(response, deps.signMedia),
        ),
        deps.newCommentBasis(resolution.target.ref),
      ]);
      return {
        kind: "ok",
        ...page,
        newCommentIds: newCommentIds(othersComments, markedAt ?? ownPrRepliedAt, seen),
      };
    } catch (error) {
      if (error instanceof GhFailureError) {
        return { kind: "error", message: ghFailureText(error.failure) };
      }
      throw error;
    }
  };

  const prefetch = async function prefetch(threadId: string): Promise<void> {
    const resolution = await deps.resolvePr(threadId);
    if (resolution.kind === "pr") {
      revalidate(resolution.target, threadId);
    }
  };

  const addPrComment = async function addPrComment({
    threadId,
    prNodeId,
    body,
  }: AddPrCommentRequest): Promise<ActionResult> {
    const resolution = await deps.resolvePr(threadId);
    if (resolution.kind === "no_pr") {
      return { kind: "error", message: "No pull request for this thread" };
    }
    if (resolution.kind === "error") {
      return resolution;
    }
    const posted = await write(() =>
      deps.addComment(resolution.target, { body, subjectId: prNodeId }),
    );
    return posted.ok ? { kind: "ok" } : { kind: "error", message: posted.message };
  };

  return { addPrComment, getTimeline, prefetch };
};
