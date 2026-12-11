import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskPullRequestLink, TasksStore } from "../db/index.js";
import type { TaskWorkStatus, ThreadExecution, WorkStatusRefresh } from "../shared/contract.js";
import { lookupExplicitPullRequest } from "./explicit-pr-status.js";
import type { ExplicitPrLookupResult } from "./explicit-pr-status.js";
import { normalizeHostPr, taskPullRequests } from "./work-status-pr.js";
import type { PrObservation } from "./work-status-pr.js";
import { projectThreadActivity } from "../shared/thread-activity.js";
import { createPrStatusLookup } from "./pr-status.js";
import type { PrStatusLookup } from "./pr-status.js";

import { normalizeRichMetadata } from "./work-status-rich.js";
import type { RichObservation, RichReason } from "./work-status-rich.js";
// Bounds apply only to observations retained between visible-list chunks.
export const WORK_STATUS_REFRESH_TTL = 60_000;
export const WORK_STATUS_REFRESH_LIMIT = 8;
export const WORK_STATUS_REFRESH_THREAD_LIMIT = 4096;

interface RefreshSession {
  id: string;
  expiresAt: number;
  reads: Map<string, Promise<ThreadObservation>>;
  environmentReads: Map<string, Promise<PrObservation>>;
  explicitPrReads: Map<string, Promise<ExplicitPrLookupResult>>;
  metadataReads: Map<string, Promise<RichObservation>>;
  integration?: Promise<RichReason | null>;
  timer: ReturnType<typeof setTimeout>;
}
type ThreadObservation = {
  title: string | null;
  execution: ThreadExecution;
  archive: TaskWorkStatus["threads"][number]["archive"];
  environmentId?: string | null;
} | null;

/** List-only hydration. Never writes lifecycle data or trusts cached execution. */
export const createWorkStatusReader = function createWorkStatusReader({
  store,
  threads,
  plugins,
  prStatus,
  metadata,
  now,
}: {
  store: Pick<TasksStore, "getTask" | "listTaskThreads" | "listTaskPullRequestLinksForTasks">;
  threads: Pick<BbPluginApi["sdk"]["threads"], "get">;
  plugins?: Pick<BbPluginApi["sdk"]["plugins"], "list" | "callRpc">;
  prStatus?: PrStatusLookup;
  metadata?: Pick<BbPluginApi["sdk"]["threads"], "getPluginMetadata">;
  now: () => Date;
}) {
  const ownedPrStatus =
    !prStatus && plugins
      ? createPrStatusLookup(plugins, { now: () => now().getTime() })
      : undefined;
  const prStatusLookup = prStatus ?? ownedPrStatus;
  const inFlight = new Map<string, Promise<ThreadObservation>>();
  const environmentsInFlight = new Map<string, Promise<PrObservation>>();
  const explicitPrInFlight = new Map<string, Promise<ExplicitPrLookupResult>>();
  const metadataInFlight = new Map<string, Promise<RichObservation>>();
  let integrationInFlight: Promise<RichReason | null> | undefined;
  const sessions = new Map<string, RefreshSession>();
  let disposed = false;
  const closeRefresh = (id: string) => {
    const session = sessions.get(id);
    if (!session) {
      return;
    }
    clearTimeout(session.timer);
    session.reads.clear();
    session.environmentReads.clear();
    session.explicitPrReads.clear();
    session.metadataReads.clear();
    sessions.delete(id);
  };
  const refreshSession = (refresh: WorkStatusRefresh): RefreshSession | null => {
    for (const session of sessions.values()) {
      if (now().getTime() >= session.expiresAt) {
        closeRefresh(session.id);
      }
    }
    if (disposed) {
      return null;
    }
    if (refresh.step !== "start") {
      return sessions.get(refresh.id) ?? null;
    }
    // Reject collisions and saturation rather than evicting a live refresh.
    if (sessions.has(refresh.id) || sessions.size >= WORK_STATUS_REFRESH_LIMIT) {
      return null;
    }
    const timer = setTimeout(() => closeRefresh(refresh.id), WORK_STATUS_REFRESH_TTL);
    timer.unref?.();
    const session: RefreshSession = {
      environmentReads: new Map(),
      expiresAt: now().getTime() + WORK_STATUS_REFRESH_TTL,
      explicitPrReads: new Map(),
      id: refresh.id,
      metadataReads: new Map(),
      reads: new Map(),
      timer,
    };
    sessions.set(refresh.id, session);
    return session;
  };
  let active = 0;
  const waiting: (() => void)[] = [];
  const schedule = async <T>(
    read: () => Promise<T>,
    fallback: T,
    session?: RefreshSession,
  ): Promise<T> => {
    if (active >= 8) {
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<undefined>();
        try {
          waiting.push(() => {
            resolve(undefined);
          });
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
    } else {
      active += 1;
    }
    try {
      if (
        disposed ||
        (session && (sessions.get(session.id) !== session || now().getTime() >= session.expiresAt))
      ) {
        return fallback;
      }
      return await read();
    } finally {
      const resumeNextRead = waiting.shift();
      if (resumeNextRead) {
        resumeNextRead();
      } else {
        active -= 1;
      }
    }
  };
  const hydrate = (threadId: string, session?: RefreshSession): Promise<ThreadObservation> =>
    schedule(
      async () => {
        try {
          const thread = await threads.get({ threadId });
          if (
            typeof thread.deletedAt === "number" &&
            Number.isFinite(thread.deletedAt) &&
            thread.deletedAt >= 0
          ) {
            return {
              archive: "unknown",
              execution: "removed",
              title: thread.title,
            };
          }
          if (thread.deletedAt !== null) {
            return null;
          }
          const execution = projectThreadActivity(thread) ?? "unavailable";
          const { archivedAt } = thread;
          let archive: "unarchived" | "archived" | "unknown" = "unknown";
          if (archivedAt === null) {
            archive = "unarchived";
          } else if (
            typeof archivedAt === "number" &&
            Number.isFinite(archivedAt) &&
            archivedAt >= 0
          ) {
            archive = "archived";
          }
          return { archive, environmentId: thread.environmentId, execution, title: thread.title };
        } catch (error) {
          // Only the SDK's explicit code proves absence, never message text.
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "thread_not_found"
          ) {
            return { archive: "unknown", execution: "removed", title: null };
          }
          return null;
        }
      },
      null,
      session,
    );
  const readThread = (threadId: string, session: RefreshSession | null | undefined) => {
    if (disposed || session === null) {
      return Promise.resolve(null);
    }
    const reads = session?.reads ?? inFlight;
    const existing = reads.get(threadId);
    if (existing) {
      return existing;
    }
    if (
      session &&
      reads.size + session.environmentReads.size >=
        WORK_STATUS_REFRESH_THREAD_LIMIT - session.metadataReads.size
    ) {
      return Promise.resolve(null);
    }
    const result = hydrate(threadId, session);
    reads.set(threadId, result);
    if (!session) {
      void result.finally(() => reads.delete(threadId));
    }
    return result;
  };
  const readEnvironments = (
    environmentIds: readonly string[],
    session: RefreshSession | null | undefined,
  ): Map<string, Promise<PrObservation>> => {
    const unavailable: PrObservation = { outcome: "unavailable" };
    const resolved = new Map<string, Promise<PrObservation>>();
    const unique = [...new Set(environmentIds)];
    if (disposed || session === null || !prStatusLookup) {
      for (const environmentId of unique) {
        resolved.set(environmentId, Promise.resolve(unavailable));
      }
      return resolved;
    }
    const reads = session?.environmentReads ?? environmentsInFlight;
    const missing: string[] = [];
    for (const environmentId of unique) {
      const existing = reads.get(environmentId);
      if (existing) {
        resolved.set(environmentId, existing);
        continue;
      }
      if (
        session &&
        session.reads.size + reads.size + missing.length >=
          WORK_STATUS_REFRESH_THREAD_LIMIT - session.metadataReads.size
      ) {
        resolved.set(environmentId, Promise.resolve(unavailable));
        continue;
      }
      missing.push(environmentId);
    }
    if (missing.length === 0) {
      return resolved;
    }
    const batchPromise = schedule(
      async () => {
        try {
          const results = await prStatusLookup.lookupMany(missing, { fresh: Boolean(session) });
          const normalized = new Map<string, PrObservation>();
          for (const environmentId of missing) {
            const result = results.get(environmentId);
            normalized.set(environmentId, result ? normalizeHostPr(result) : unavailable);
          }
          return normalized;
        } catch {
          return new Map<string, PrObservation>();
        }
      },
      new Map<string, PrObservation>(),
      session,
    );
    for (const environmentId of missing) {
      const entryPromise = batchPromise.then((batch) => batch.get(environmentId) ?? unavailable);
      reads.set(environmentId, entryPromise);
      resolved.set(environmentId, entryPromise);
      if (!session) {
        void entryPromise.finally(() => reads.delete(environmentId));
      }
    }
    return resolved;
  };

  const detectIntegration = (
    session: RefreshSession | null | undefined,
  ): Promise<RichReason | null> => {
    if (disposed || session === null) {
      return Promise.resolve("integration_error");
    }
    if (!plugins || !metadata) {
      return Promise.resolve("integration_absent");
    }
    const existing = session?.integration ?? integrationInFlight;
    if (existing) {
      return existing;
    }
    const result = schedule<RichReason | null>(
      async () => {
        try {
          const pluginResult = await plugins.list();
          const plugin = pluginResult.plugins.find((p) => p.id === "github-insight");
          if (!plugin) {
            return "integration_absent";
          }
          if (!plugin.enabled) {
            return "integration_disabled";
          }
          return ["running", "starting", "degraded"].includes(plugin.status)
            ? null
            : "integration_error";
        } catch {
          return "integration_error";
        }
      },
      "integration_error",
      session ?? undefined,
    );
    if (session) {
      session.integration = result;
    } else {
      integrationInFlight = result;
      void result.finally(() => {
        if (integrationInFlight === result) {
          integrationInFlight = undefined;
        }
      });
    }
    return result;
  };
  const readMetadata = (
    threadId: string,
    session: RefreshSession | null | undefined,
  ): Promise<RichObservation> => {
    if (disposed || session === null || !metadata) {
      return Promise.resolve({ reason: "metadata_error" });
    }
    const reads = session?.metadataReads ?? metadataInFlight;
    const existing = reads.get(threadId);
    if (existing) {
      return existing;
    }
    if (
      session &&
      session.reads.size + session.environmentReads.size + reads.size >=
        WORK_STATUS_REFRESH_THREAD_LIMIT
    ) {
      return Promise.resolve({ reason: "budget_exceeded" });
    }
    const result = schedule<RichObservation>(
      async () => {
        try {
          return normalizeRichMetadata(
            await metadata.getPluginMetadata({
              pluginId: "github-insight",
              threadId,
            }),
          );
        } catch {
          return { reason: "metadata_error" };
        }
      },
      { reason: "metadata_error" },
      session ?? undefined,
    );
    reads.set(threadId, result);
    if (!session) {
      void result.finally(() => reads.delete(threadId));
    }
    return result;
  };

  const readExplicitPr = (
    link: TaskPullRequestLink,
    session: RefreshSession | null | undefined,
  ): Promise<ExplicitPrLookupResult> => {
    const unavailable: ExplicitPrLookupResult = {
      host: { outcome: "unavailable" },
      rich: { reason: "refresh_failed" },
    };
    if (disposed || session === null) {
      return Promise.resolve(unavailable);
    }
    const reads = session?.explicitPrReads ?? explicitPrInFlight;
    const existing = reads.get(link.url);
    if (existing) {
      return existing;
    }
    const result = schedule(
      () =>
        lookupExplicitPullRequest(plugins, link, {
          fresh: Boolean(session),
        }),
      unavailable,
      session,
    );
    reads.set(link.url, result);
    if (!session) {
      void result.finally(() => reads.delete(link.url));
    }
    return result;
  };

  const collectTaskAttachments = (
    taskIds: readonly string[],
    session: RefreshSession | null | undefined,
  ) => {
    const byTaskId: Record<string, TaskWorkStatus> = {};
    const attachments = new Map<string, ReturnType<TasksStore["listTaskThreads"]>>();
    const threadReads = new Map<string, Promise<ThreadObservation>>();
    for (const taskId of new Set(taskIds)) {
      byTaskId[taskId] = {
        availability: "unavailable",
        observedAt: now().toISOString(),
        pullRequests: {
          availability: "unavailable",
          items: [],
          unavailableThreadIds: [],
        },
        threads: [],
      };
      try {
        if (!store.getTask(taskId)) {
          continue;
        }
        const attached = store.listTaskThreads(taskId);
        attachments.set(taskId, attached);
        for (const { threadId } of attached) {
          if (!threadReads.has(threadId)) {
            threadReads.set(threadId, readThread(threadId, session));
          }
        }
      } catch {
        // One missing task or failed attachment read does not reject other rows.
      }
    }
    return { attachments, byTaskId, threadReads };
  };

  const readPrObservations = async (
    observations: ReadonlyMap<string, ThreadObservation>,
    session: RefreshSession | null | undefined,
  ) => {
    const prReads = new Map<string, Promise<PrObservation>>();
    const environmentIds: string[] = [];
    for (const [threadId, observation] of observations) {
      if (observation?.environmentId === null) {
        prReads.set(threadId, Promise.resolve({ outcome: "absent" }));
      } else if (observation?.environmentId) {
        environmentIds.push(observation.environmentId);
      }
    }
    const environmentReads = readEnvironments(environmentIds, session);
    for (const [threadId, observation] of observations) {
      if (observation?.environmentId) {
        const pendingRead = environmentReads.get(observation.environmentId);
        if (pendingRead) {
          prReads.set(threadId, pendingRead);
        }
      }
    }
    return new Map(
      await Promise.all(
        [...prReads].map(async ([id, pendingRead]) => [id, await pendingRead] as const),
      ),
    );
  };

  const read = async (
    taskIds: readonly string[],
    refresh?: WorkStatusRefresh,
  ): Promise<{ byTaskId: Record<string, TaskWorkStatus> }> => {
    const session = refresh ? refreshSession(refresh) : undefined;
    try {
      const { attachments, byTaskId, threadReads } = collectTaskAttachments(taskIds, session);
      const observations = new Map(
        await Promise.all(
          [...threadReads].map(async ([id, pendingRead]) => [id, await pendingRead] as const),
        ),
      );
      const prObservations = await readPrObservations(observations, session);
      const integration = threadReads.size
        ? await detectIntegration(session)
        : "integration_absent";
      const richObservations = new Map(
        await Promise.all(
          [...threadReads.keys()].map(
            async (id) =>
              [
                id,
                integration ? { reason: integration } : await readMetadata(id, session),
              ] as const,
          ),
        ),
      );
      const explicitLinksByTask = store.listTaskPullRequestLinksForTasks([...attachments.keys()]);
      const explicitLinkByUrl = new Map<string, TaskPullRequestLink>();
      for (const links of explicitLinksByTask.values()) {
        for (const link of links) {
          if (!explicitLinkByUrl.has(link.url)) {
            explicitLinkByUrl.set(link.url, link);
          }
        }
      }
      const explicitObservations = new Map(
        await Promise.all(
          [...explicitLinkByUrl.values()].map(
            async (link) => [link.url, await readExplicitPr(link, session)] as const,
          ),
        ),
      );
      const observedAt = now().toISOString();
      for (const [taskId, attached] of attachments) {
        byTaskId[taskId] = {
          availability: session === null ? "unavailable" : "available",
          observedAt,
          pullRequests: taskPullRequests(
            attached.map((a) => a.threadId),
            prObservations,
            richObservations,
            now().getTime(),
            explicitLinksByTask.get(taskId) ?? [],
            explicitObservations,
          ),
          threads: attached.map((attachment) => {
            const observation = observations.get(attachment.threadId);
            return {
              archive: observation?.archive ?? "unknown",
              execution: observation?.execution ?? "unavailable",
              presetName: attachment.presetName,
              threadId: attachment.threadId,
              title: observation?.title || attachment.title,
            };
          }),
        };
      }
      return { byTaskId };
    } finally {
      if (refresh?.step === "finish" && session) {
        closeRefresh(refresh.id);
      }
    }
  };
  return Object.assign(read, {
    dispose: () => {
      disposed = true;
      for (const id of sessions.keys()) {
        closeRefresh(id);
      }
      inFlight.clear();
      environmentsInFlight.clear();
      explicitPrInFlight.clear();
      metadataInFlight.clear();
      integrationInFlight = undefined;
      ownedPrStatus?.dispose();
    },
  });
};
