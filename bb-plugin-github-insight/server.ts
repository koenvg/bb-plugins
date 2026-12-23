import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, rpcContract } from "./contract";
import type { DraftsResult, GhResult, ReviewResult } from "./contract";
import { imageError } from "./core/image-content";
import type { ImageWireResult } from "./core/image-content";
import { INSIGHT_UPDATED_CHANNEL } from "./core/insight-updated";
import type { InsightUpdated } from "./core/insight-updated";
import { collectInsight } from "./core/overview";
import { REVIEW_QUEUE_UPDATED_CHANNEL } from "./core/review-queue-updated";
import {
  REVIEW_DRAFTS_UPDATED_CHANNEL,
  REVIEW_UPDATED_CHANNEL,
  TIMELINE_UPDATED_CHANNEL,
} from "./core/review-updated";
import type { ReviewUpdated } from "./core/review-updated";
import { newCommentDraftId } from "./core/review-drafts";
import { buildReviewPrompt, DEFAULT_REVIEW_PROMPT } from "./core/review-prompt";
import { createMediaSigner } from "./core/signed-media";
import { reviewPrMetadata } from "./core/review-pr";
import type { RepoFile } from "./core/repo-file";
import { SUMMARY_METADATA_KEY } from "./core/summary";
import { GhFailureError } from "./github/gh-failure";
import { parseReviewQueue } from "./core/review-queue";
import { scanTeamPrs } from "./core/team-prs";
import { createLocalCommitsLookup } from "./merge/local-commits-lookup";
import { createPrWrites } from "./merge/pr-writes";
import { createExplicitThreadPrLookup } from "./explicit-pr-links";
import { createPrLookup } from "./pr-lookup";
import { createRateLimitPause } from "./github/rate-limit-pause";
import { createReviewQueueService } from "./queue/review-queue-service";
import { createInsightService } from "./refresh/insight-service";
import { createDraftStore } from "./review/draft-store";
import { createReviewCli } from "./review/review-cli";
import { createReviewPromptStore } from "./review/review-prompt-store";
import { createReviewService } from "./review/review-service";
import { createReviewWrites } from "./review/review-writes";
import { createTimelineService } from "./timeline/timeline-service";
import { createViewedMarksStore } from "./review/viewed-marks-store";

export type { rpcContract } from "./contract";

const unwrap = function unwrap(result: GhResult): unknown {
  if (!result.ok) {
    throw new GhFailureError(result.failure);
  }
  return result.data;
};

export default function plugin(bb: BbPluginApi) {
  return Promise.try(() => {
    const host = bb.hosts.experimental_client({ contract: hostContract });
    const settings = bb.settings.define({
      reviewPrompt: {
        default: DEFAULT_REVIEW_PROMPT,
        description:
          "The first message of a review thread from Start review. {number}, {title}, and {url} become the PR's number, title, and URL. Leave it empty to use the default prompt.",
        experimental_multiline: true,
        label: "Review prompt",
        type: "string",
      },
    });
    const pause = createRateLimitPause();
    const primaryHostId = async () => {
      const result2 = await bb.sdk.system.config();
      return result2.primaryHostId;
    };
    const environmentIdOf = async (threadId: string) => {
      const result = await bb.sdk.threads.get({ threadId });
      return result.environmentId;
    };
    const readExplicitThreadPrs = createExplicitThreadPrLookup({
      plugins: bb.sdk.plugins,
      warn: (message) => bb.log.warn(message),
    });
    const { resolveEnvironmentPr, resolveEnvironmentPrs, resolvePr, resolveThreadPrs } =
      createPrLookup({
        lookupExplicitThreadPrs: readExplicitThreadPrs,
        pause,
        primaryHostId,
        readRateLimitReset: async (hostId) => {
          const result3 = await host.call("readRateLimitReset", {}, { hostId });
          return result3.resetAt;
        },
        sdk: bb.sdk,
      });

    const listAllThreads = async (
      query: Omit<Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0], "limit" | "offset">,
    ) => {
      const pageSize = 100;
      const byId = new Map<
        string,
        Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number]
      >();
      const pages = async function* pages() {
        for (let offset = 0; ; offset += pageSize) {
          yield bb.sdk.threads.list({ ...query, limit: pageSize, offset });
        }
      };
      for await (const page of pages()) {
        for (const thread of page) {
          byId.set(thread.id, thread);
        }
        if (page.length < pageSize) {
          break;
        }
      }
      return [...byId.values()];
    };

    const service = createInsightService({
      environmentIdOf,
      fetchInsight: ({ ref, hostId }) =>
        collectInsight({
          fetchCheckRunDetails: async (ids) =>
            unwrap(await host.call("fetchCheckRunDetails", { ids }, { hostId })),
          fetchOverviewPage: async (after) =>
            unwrap(await host.call("fetchOverviewPage", { ...ref, after }, { hostId })),
        }),
      kv: bb.storage.kv,
      listThreads: async () => {
        const result4 = await listAllThreads({ archived: false, includeHidden: true });
        return result4.filter((thread) => thread.archivedAt === null);
      },
      pause,
      primaryHostId,
      publish: (update: InsightUpdated) => bb.realtime.publish(INSIGHT_UPDATED_CHANNEL, update),
      removeSummary: async (threadId) => {
        await bb.sdk.threads.updatePluginMetadata({ remove: [SUMMARY_METADATA_KEY], threadId });
      },
      resolveEnvironmentPr,
      resolveEnvironmentPrs,
      resolvePr,
      resolveThreadPrs,
      warn: (message) => bb.log.warn(message),
      writeSummary: async (threadId, summary) => {
        await bb.sdk.threads.updatePluginMetadata({
          set: { [SUMMARY_METADATA_KEY]: { ...summary } },
          threadId,
        });
      },
    });

    const drafts = createDraftStore(bb.storage.kv);
    const publishReviewUpdate = (update: ReviewUpdated) =>
      bb.realtime.publish(REVIEW_UPDATED_CHANNEL, update);
    const publishDraftsUpdate = (update: ReviewUpdated) =>
      bb.realtime.publish(REVIEW_DRAFTS_UPDATED_CHANNEL, update);

    const signMedia = createMediaSigner(Date.now);

    const reviewQueue = createReviewQueueService({
      archiveThread: async (threadId) => {
        await bb.sdk.threads.archive({ threadId });
      },
      fetchReviewQueue: async (hostId, tracked) =>
        parseReviewQueue(
          unwrap(await host.call("fetchReviewQueue", { tracked }, { hostId })),
          tracked,
          Date.now(),
        ),
      kv: bb.storage.kv,
      listProjects: () => bb.sdk.projects.list(),
      listReviewThreads: () =>
        listAllThreads({ archived: false, includeHidden: true, originPluginId: bb.pluginId }),
      listThreads: () => listAllThreads({ archived: false, includeHidden: true }),
      now: Date.now,
      primaryHostId,
      publish: (result) => bb.realtime.publish(REVIEW_QUEUE_UPDATED_CHANNEL, result),
      readPluginMetadata: (threadId) => bb.sdk.threads.getPluginMetadata({ threadId }),
      resolveEnvironmentPrs,
      scanTeamPrs: (hostId, request) =>
        scanTeamPrs(
          {
            fetchPage: async (page) => unwrap(await host.call("fetchTeamPrPage", page, { hostId })),
            fetchViewerTeams: async () =>
              unwrap(await host.call("fetchViewerTeams", {}, { hostId })),
          },
          request,
        ),
      spawnReviewThread: async (pr, request) => {
        const thread = await bb.sdk.threads.spawn({
          ...request,
          pluginMetadata: reviewPrMetadata(pr),
          visibility: "hidden",
        });
        return thread.id;
      },
      warn: (message) => bb.log.warn(message),
    });

    const review = createReviewService({
      drafts,
      fetchImageMergeBase: async ({ hostId }, refs) =>
        unwrap(await host.call("fetchImageMergeBase", refs, { hostId })),
      fetchPrFilesPage: async ({ ref, hostId }, page) =>
        unwrap(await host.call("fetchPrFiles", { ...ref, page }, { hostId })),
      fetchPrHead: async ({ ref, hostId }) =>
        unwrap(await host.call("fetchPrHead", ref, { hostId })),
      fetchReviewThreadsPage: async ({ ref, hostId }, after) =>
        unwrap(await host.call("fetchReviewThreads", { ...ref, after }, { hostId })),
      markCommentsSeen: (pr, ids) => reviewQueue.markCommentsSeen(pr, ids),
      newCommentBasis: (pr) => reviewQueue.newCommentBasis(pr),
      newDraftId: newCommentDraftId,
      now: () => Date.now(),
      publishDrafts: publishDraftsUpdate,
      publishReview: publishReviewUpdate,
      readPrImage: ({ hostId }, request) =>
        Promise.try(() => host.call("readPrImage", request, { hostId })),
      readPrVideo: ({ hostId }, request) =>
        Promise.try(() => host.call("readPrVideo", request, { hostId, timeoutMs: 45_000 })),
      renderMarkdown: async ({ ref, hostId }, text) => {
        const result = await host.call(
          "renderMarkdown",
          { owner: ref.owner, repo: ref.repo, text },
          { hostId },
        );
        if (!result.ok) {
          throw new GhFailureError(result.failure);
        }
        return result.html;
      },
      resolvePr,
      sendMessage: async (threadId, text) => {
        const result = await bb.sdk.threads.send({
          input: [{ mentions: [], text, type: "text" }],
          mode: "auto",
          threadId,
        });
        return result.delivery;
      },
      signMedia,
      viewed: createViewedMarksStore(bb.storage.kv),
    });

    const writes = createReviewWrites({
      createLocalCommentDraft: review.createCommentDraft,
      drafts,
      loadBasis: (threadId) => review.loadBasis(threadId),
      loadReview: (threadId) => review.load(threadId),
      markReviewed: ({ owner, repo, number }, headOid) =>
        reviewQueue.markReviewed({ headOid, number, repo: `${owner}/${repo}` }),
      now: Date.now,
      publish: publishReviewUpdate,
      publishDrafts: publishDraftsUpdate,
      refreshAfterWrite: (threadId) => service.refreshAfterWrite(threadId),
      replyToThread: async ({ hostId }, threadId, body) =>
        unwrap(await host.call("replyToThread", { body, threadId }, { hostId })),
      rereadReview: (target) => review.rereadKept(target),
      resolvePr,
      setThreadResolved: async ({ hostId }, threadId, resolved) =>
        unwrap(await host.call("setThreadResolved", { resolved, threadId }, { hostId })),
      submitReview: async ({ hostId }, request) =>
        unwrap(await host.call("submitReview", request, { hostId })),
      warn: (message) => bb.log.warn(message),
    });

    const prWrites = createPrWrites({
      cachedPr: (threadId) => service.cachedPr(threadId),
      disablePullRequestAutoMerge: async ({ hostId }, request) =>
        unwrap(await host.call("disablePullRequestAutoMerge", request, { hostId })),
      enablePullRequestAutoMerge: async ({ hostId }, request) =>
        unwrap(await host.call("enablePullRequestAutoMerge", request, { hostId })),
      enqueuePullRequest: async ({ hostId }, request) =>
        unwrap(await host.call("enqueuePullRequest", request, { hostId })),
      mergePullRequest: async ({ hostId }, request) =>
        unwrap(await host.call("mergePullRequest", request, { hostId })),
      refreshAfterWrite: (threadId) => service.refreshAfterWrite(threadId),
      updatePullRequestBranch: async ({ hostId }, request) =>
        unwrap(await host.call("updatePullRequestBranch", request, { hostId })),
      warn: (message) => bb.log.warn(message),
    });

    const localCommits = createLocalCommitsLookup({
      cachedPr: (threadId) => service.cachedPr(threadId),
      countLocalCommitsAhead: (hostId, request) =>
        host.call("countLocalCommitsAhead", request, { hostId }),
      environment: async (environmentId) => {
        const { hostId, path } = await bb.sdk.environments.get({ environmentId });
        return { hostId, path: path ?? null };
      },
      environmentIdOf,
      warn: (message) => bb.log.warn(message),
    });

    const timeline = createTimelineService({
      addComment: async ({ hostId }, request) =>
        unwrap(await host.call("addComment", request, { hostId })),
      fetchTimelinePage: async ({ ref, hostId }, before) =>
        unwrap(await host.call("fetchTimeline", { ...ref, before }, { hostId })),
      newCommentBasis: (pr) => reviewQueue.newCommentBasis(pr),
      now: () => Date.now(),
      publish: (update: ReviewUpdated) => bb.realtime.publish(TIMELINE_UPDATED_CHANNEL, update),
      resolvePr,
      signMedia,
    });

    const getReview = async function getReview(
      threadId: string,
      fresh?: boolean,
    ): Promise<ReviewResult> {
      const load = await review.loadForDisplay(threadId, { fresh });
      return load.kind === "ok" ? { kind: "ok", ...load.review } : load;
    };

    const getDrafts = async function getDrafts(threadId: string): Promise<DraftsResult> {
      const load = await review.loadDrafts(threadId);
      return load.kind === "ok" ? { kind: "ok", ...load.drafts } : load;
    };

    const getPrBodyImage = async function getPrBodyImage(
      threadId: string,
      file: RepoFile,
    ): Promise<ImageWireResult> {
      const resolution = await resolvePr(threadId);
      if (resolution.kind === "pr") {
        return host.call("readPrImage", file, { hostId: resolution.target.hostId });
      }
      return imageError(
        "read",
        resolution.kind === "error" ? resolution.message : "No pull request for this thread",
      );
    };

    const reviewPrompts = createReviewPromptStore(bb.storage.kv);
    const defaultPrompt = async () => {
      const { reviewPrompt } = await settings.get();
      return reviewPrompt.trim() === "" ? DEFAULT_REVIEW_PROMPT : reviewPrompt;
    };
    const listReviewPrompts = async () => {
      const [projects, saved, fallback] = await Promise.all([
        bb.sdk.projects.list(),
        reviewPrompts.list(),
        defaultPrompt(),
      ]);
      return {
        defaultPrompt: fallback,
        projects: projects
          .filter((project) => project.kind === "standard")
          .map(({ id, name }) => ({ id, name, prompt: saved.get(id) ?? null }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
      };
    };

    bb.rpc.register(rpcContract, {
      addPrComment: (request) => timeline.addPrComment(request),
      archiveReview: ({ threadId }) => reviewQueue.archiveReview(threadId),
      createCommentDraft: (request) => writes.createCommentDraft(request),
      deleteCommentDraft: (request) => writes.deleteCommentDraft(request),
      discardDraft: (request) => writes.discardDraft(request),
      getDrafts: ({ threadId }) => getDrafts(threadId),
      getInsight: ({ threadId }) => service.getInsight(threadId),
      getPrBodyImage: ({ threadId, ...file }) => getPrBodyImage(threadId, file),
      getPrImage: ({ threadId, expectedBasisKey, path, side }) =>
        review.getPrImage(threadId, expectedBasisKey, path, side),
      getPrInsight: (ref) => service.getPrInsight(ref),
      getPrSummary: ({ fresh, ...ref }) => service.getPrSummary(ref, fresh),
      getPrVideo: ({ threadId, expectedBasisKey, path, side }) =>
        review.getPrVideo(threadId, expectedBasisKey, path, side),
      getPrimaryHost: async () => ({ hostId: await primaryHostId() }),
      getReview: ({ threadId, fresh }) => getReview(threadId, fresh),
      getReviewPrompt: async ({ projectId, ...pr }) => {
        const template = (await reviewPrompts.read(projectId)) ?? (await defaultPrompt());
        return { prompt: buildReviewPrompt(pr, template) };
      },
      getReviewQueue: () => reviewQueue.getReviewQueue(),
      getTimeline: ({ threadId, before, fresh }) => timeline.getTimeline(threadId, before, fresh),
      listReviewPrompts: () => listReviewPrompts(),
      localCommitsAhead: ({ threadId }) => localCommits.localCommitsAhead(threadId),
      markCommentsSeen: (request) => review.markCommentsSeen(request),
      markNeedsReview: (request) => reviewQueue.markNeedsReview(request),
      markQueueSeen: (request) => reviewQueue.markQueueSeen(request),
      markReviewed: (request) => reviewQueue.markReviewed(request),
      markThreadOpened: (request) => reviewQueue.markThreadOpened(request),
      prefetchPr: async ({ threadId }) => {
        await Promise.all([review.prefetch(threadId), timeline.prefetch(threadId)]);
        return {};
      },
      refresh: ({ threadId }) => service.refresh(threadId),
      refreshPrInsight: (ref) => service.refreshPrInsight(ref),
      refreshReviewQueue: () => reviewQueue.refreshReviewQueue(),
      reply: (request) => writes.reply(request),
      runPrAction: (request) => prWrites.runPrAction(request),
      saveCommentDraft: (request) => writes.saveCommentDraft(request),
      saveDraft: (request) => writes.saveDraft(request),
      saveReviewPrompt: async ({ projectId, prompt }) => {
        await reviewPrompts.save(projectId, prompt);
        return listReviewPrompts();
      },
      saveSummaryDraft: (request) => writes.saveSummaryDraft(request),
      sendToAgent: ({ threadId, reviewThreadIds }) => review.sendToAgent(threadId, reviewThreadIds),
      setResolved: (request) => writes.setResolved(request),
      startReview: async ({ pr, request }) => ({
        threadId: await reviewQueue.startReview(pr, request),
      }),
      submitReview: (request) => writes.submitReview(request),
      updateViewed: (request) => review.updateViewed(request),
    });

    bb.cli.register(
      createReviewCli({
        now: Date.now,
        readReviewQueue: () => reviewQueue.getReviewQueue(),
        readTextFile: (hostId, request) => host.call("readTextFile", request, { hostId }),
        review,
        uploadImage: (hostId, request) =>
          host.call("uploadImage", request, { hostId, timeoutMs: 150_000 }),
      }),
    );

    bb.background.service("pr-poller", { start: (signal) => service.run(signal) });
    bb.background.service("review-queue", { start: (signal) => reviewQueue.run(signal) });

    const unloaded = new AbortController();
    bb.onDispose(() => unloaded.abort());
    bb.events.on("thread.active", ({ thread }) => {
      void reviewQueue.threadActive(thread.id);
    });
    bb.events.on("thread.idle", ({ thread }) => {
      void service.refreshOnIdle(thread.id, unloaded.signal);
      void reviewQueue.threadStopped(thread.id);
    });
    bb.events.on("thread.failed", ({ thread }) => {
      void reviewQueue.threadStopped(thread.id);
    });
  });
}
