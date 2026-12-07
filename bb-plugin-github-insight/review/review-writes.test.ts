import { describe, expect, it } from "vitest";
import type { DraftStore } from "./draft-store";
import type { ReviewLoad } from "./review-service";
import { createReviewWrites } from "./review-writes";

const target = {
  hostId: "host-1",
  openOnBb: true,
  ref: { number: 25_259, owner: "collibra", repo: "frontend" },
};
const loaded: ReviewLoad = {
  allThreadsRead: true,
  kind: "ok",
  review: {
    commentDrafts: [],
    drafts: {},
    files: [],
    head: {
      oid: "def456",
      prNodeId: "PR_1",
      state: "OPEN",
      viewerIsAuthor: false,
      viewerReview: null,
    },
    newCommentIds: [],
    summaryDraft: null,
    threads: { outdated: [], placed: [] },
    viewedMarks: {},
  },
  target,
};

type Deps = Parameters<typeof createReviewWrites>[0];

const writesWith = function writesWith(overrides: Partial<Deps> = {}) {
  const refreshed: string[] = [];
  const marked: unknown[] = [];
  const writes = createReviewWrites({
    createLocalCommentDraft: () => Promise.try(() => ({ draftId: "n1", kind: "created" })),
    drafts: { delete: async () => {} } as unknown as DraftStore,
    loadBasis: () => Promise.try(() => ({ kind: "no_pr" as const })),
    loadReview: () => Promise.try(() => loaded),
    markReviewed: (ref, commitOid) =>
      Promise.try(() => {
        marked.push([ref, commitOid]);
        return { kind: "ok" };
      }),
    now: () => 1,
    publish: () => {},
    publishDrafts: () => {},
    refreshAfterWrite: (threadId) =>
      Promise.try(() => {
        refreshed.push(threadId);
      }),
    replyToThread: () => Promise.try(() => ({ data: {} })),
    rereadReview: async () => {},
    resolvePr: () => Promise.try(() => ({ kind: "pr" as const, target })),
    setThreadResolved: () => Promise.try(() => ({ data: {} })),
    submitReview: () => Promise.try(() => ({ data: {} })),
    warn: () => {},
    ...overrides,
  });
  return { marked, refreshed, writes };
};

const failing = () =>
  Promise.try(() => {
    throw new Error("gh down");
  });

describe("review writes", () => {
  it("reports a posted reply as posted when its draft cannot be deleted", async () => {
    const warnings: string[] = [];
    const { writes } = writesWith({
      drafts: { delete: () => Promise.reject(new Error("disk full")) } as unknown as DraftStore,
      warn: (message) => warnings.push(message),
    });

    const result = await writes.reply({
      body: "Done",
      resolve: false,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
    expect(warnings).toEqual([
      "Posted a reply to PRRT_a, but could not delete its draft: Error: disk full",
    ]);
  });

  it("reports a posted reply as posted when the review cannot be reread", async () => {
    const warnings: string[] = [];
    const { writes } = writesWith({
      rereadReview: failing,
      warn: (message) => warnings.push(message),
    });

    const result = await writes.reply({
      body: "Done",
      resolve: false,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(result).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
    expect(warnings).toEqual([
      "Could not reread the review of https://github.com/collibra/frontend/pull/25259: Error: gh down",
    ]);
  });

  it.each([true, false])(
    "refreshes the PR insight after setting resolved to %s",
    async (resolved) => {
      const { writes, refreshed } = writesWith();

      await writes.setResolved({ resolved, reviewThreadId: "PRRT_a", threadId: "thr_1" });

      expect(refreshed).toEqual(["thr_1"]);
    },
  );

  it("refreshes the PR insight after a post and resolve", async () => {
    const { writes, refreshed } = writesWith();

    await writes.reply({
      body: "Done",
      resolve: true,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(refreshed).toEqual(["thr_1"]);
  });

  it("does not refresh the PR insight after a post without resolve", async () => {
    const { writes, refreshed } = writesWith();

    await writes.reply({
      body: "Done",
      resolve: false,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(refreshed).toEqual([]);
  });

  it("does not refresh the PR insight when the resolve fails", async () => {
    const { writes, refreshed } = writesWith({ setThreadResolved: failing });

    await writes.setResolved({ resolved: true, reviewThreadId: "PRRT_a", threadId: "thr_1" });
    await writes.reply({
      body: "Done",
      resolve: true,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(refreshed).toEqual([]);
  });

  it("does not refresh the PR insight when the post fails", async () => {
    const { writes, refreshed } = writesWith({ replyToThread: failing });

    await writes.reply({
      body: "Done",
      resolve: true,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(refreshed).toEqual([]);
  });

  it("reports the write as done when the refresh after it fails", async () => {
    const { writes } = writesWith({ refreshAfterWrite: failing });

    const resolved = await writes.setResolved({
      resolved: true,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });
    const posted = await writes.reply({
      body: "Done",
      resolve: true,
      reviewThreadId: "PRRT_a",
      threadId: "thr_1",
    });

    expect(resolved).toEqual({ kind: "ok" });
    expect(posted).toEqual({ kind: "posted", pendingReviewUrl: null, resolveError: null });
  });

  it("reports a submitted review as submitted when its drafts cannot be deleted", async () => {
    const warnings: string[] = [];
    const { writes, refreshed } = writesWith({
      drafts: {
        deleteReviewDrafts: () => Promise.reject(new Error("disk full")),
      } as unknown as DraftStore,
      warn: (message) => warnings.push(message),
    });

    const result = await writes.submitReview({ body: "", event: "APPROVE", threadId: "thr_1" });

    expect(result).toEqual({ kind: "submitted" });
    expect(refreshed).toEqual(["thr_1"]);
    expect(warnings).toEqual([
      "Submitted a review on thread thr_1, but could not delete its drafts: Error: disk full",
    ]);
  });

  it("reports the submit as done when the refresh after it fails", async () => {
    const { writes } = writesWith({
      drafts: { deleteReviewDrafts: async () => {} } as unknown as DraftStore,
      refreshAfterWrite: failing,
    });

    expect(await writes.submitReview({ body: "", event: "APPROVE", threadId: "thr_1" })).toEqual({
      kind: "submitted",
    });
  });

  const noDraftsLeft = { deleteReviewDrafts: async () => {} } as unknown as DraftStore;

  it("marks the PR reviewed at the head after a submit without comment drafts", async () => {
    const { writes, marked } = writesWith({ drafts: noDraftsLeft });

    await writes.submitReview({ body: "", event: "APPROVE", threadId: "thr_1" });

    expect(marked).toEqual([[target.ref, "def456"]]);
  });

  it("marks the PR reviewed at the commit of older comment drafts", async () => {
    const commentDraft = {
      body: "Nit",
      commitOid: "abc123",
      id: "d1",
      line: 3,
      path: "a.ts",
      side: "RIGHT",
      source: "agent",
      startLine: null,
      updatedAt: 1,
    };
    const { writes, marked } = writesWith({
      drafts: noDraftsLeft,
      loadReview: () =>
        Promise.try(
          () =>
            (loaded.kind === "ok"
              ? { ...loaded, review: { ...loaded.review, commentDrafts: [commentDraft] } }
              : loaded) as ReviewLoad,
        ),
    });

    await writes.submitReview({ body: "", event: "COMMENT", threadId: "thr_1" });

    expect(marked).toEqual([[target.ref, "abc123"]]);
  });

  it("does not mark the PR reviewed when the viewer is the author", async () => {
    const { writes, marked } = writesWith({
      drafts: noDraftsLeft,
      loadReview: () =>
        Promise.try(
          () =>
            (loaded.kind === "ok"
              ? {
                  ...loaded,
                  review: {
                    ...loaded.review,
                    head: { ...loaded.review.head, viewerIsAuthor: true },
                  },
                }
              : loaded) as ReviewLoad,
        ),
    });

    await writes.submitReview({ body: "Thanks", event: "COMMENT", threadId: "thr_1" });

    expect(marked).toEqual([]);
  });

  it("does not mark the PR reviewed when GitHub rejects the submit", async () => {
    const { writes, marked } = writesWith({ drafts: noDraftsLeft, submitReview: failing });

    await writes.submitReview({ body: "", event: "APPROVE", threadId: "thr_1" });

    expect(marked).toEqual([]);
  });

  it("reports the submit as done with the mark error when the mark cannot be saved", async () => {
    const { writes } = writesWith({
      drafts: noDraftsLeft,
      markReviewed: () => Promise.try(() => ({ kind: "error", message: "disk full" })),
    });

    expect(await writes.submitReview({ body: "", event: "APPROVE", threadId: "thr_1" })).toEqual({
      kind: "submitted",
      markError: "disk full",
    });
  });
});
