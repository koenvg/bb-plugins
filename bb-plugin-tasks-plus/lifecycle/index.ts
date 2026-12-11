import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import type { TaskThread, TaskThreadLiveStatus } from "../db";
import { isTerminalTaskThreadStatus } from "../db/tracked-thread-index";
import { publishThreadsChanged } from "../delegate";
import { errorMessage } from "../shared/errors";
import { projectThreadActivity } from "../shared/thread-activity";
import { createHandoffInheritance } from "./handoff-inheritance";

export const THREAD_STATUS_RECONCILE_INTERVAL_MS = 5 * 60_000;
export const THREAD_STATUS_IDLE_INTERVAL_MS = 60_000;

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

const liveStatusFromThread = function liveStatusFromThread(
  thread: SdkThread,
): TaskThreadLiveStatus {
  if (thread.status === "error") {
    return "failed";
  }
  if (thread.deletedAt !== null) {
    return "completed";
  }

  return projectThreadActivity(thread);
};

const sdkErrorCode = function sdkErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
};

const transitionThread = function transitionThread(
  bb: BbPluginApi,
  store: TasksApiStore,
  thread: TaskThread,
  liveStatus: TaskThreadLiveStatus,
): void {
  if (thread.liveStatus === liveStatus || isTerminalTaskThreadStatus(thread.liveStatus)) {
    return;
  }

  store.transaction(() => {
    store.tasks.updateTaskThreadStatus(thread.id, liveStatus);
  });

  publishThreadsChanged(bb, thread.taskId);
};

const transitionTrackedThread = function transitionTrackedThread(
  bb: BbPluginApi,
  store: TasksApiStore,
  threadId: string,
  liveStatus: TaskThreadLiveStatus,
): void {
  for (const thread of store.tasks.listTaskThreadsByThreadId(threadId)) {
    transitionThread(bb, store, thread, liveStatus);
  }
};

const waitForNextReconciliation = async function waitForNextReconciliation(
  signal: AbortSignal,
  intervalMs: number,
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const done = () => {
    resolve(undefined);
  };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", done);
    done();
  }, intervalMs);
  signal.addEventListener("abort", done, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
  }
};

export const registerLifecycle = async function registerLifecycle(
  bb: BbPluginApi,
  store: TasksApiStore,
): Promise<void> {
  const pendingReads = new Map<string, symbol>();
  const handoffInheritance = createHandoffInheritance(bb, store);
  let disposed = false;
  bb.onDispose(() => {
    disposed = true;
    pendingReads.clear();
    handoffInheritance.dispose();
  });

  const reconcileTrackedThread = async function reconcileTrackedThread(
    trackedThread: TaskThread,
  ): Promise<void> {
    const token = Symbol("tracked thread read");
    pendingReads.set(trackedThread.threadId, token);
    const applyRead = (liveStatus: TaskThreadLiveStatus) => {
      if (disposed || pendingReads.get(trackedThread.threadId) !== token) {
        return;
      }
      const current = store.tasks.getTaskThread(trackedThread.id);
      if (current) {
        transitionThread(bb, store, current, liveStatus);
      }
    };
    try {
      const thread = await bb.sdk.threads.get({ threadId: trackedThread.threadId });
      applyRead(liveStatusFromThread(thread));
    } catch (error) {
      if (disposed || pendingReads.get(trackedThread.threadId) !== token) {
        return;
      }
      if (sdkErrorCode(error) === "thread_not_found") {
        applyRead("completed");
        return;
      }
      bb.log.warn(
        `Could not reconcile task thread ${trackedThread.threadId}: ${errorMessage(error)}`,
      );
    } finally {
      if (pendingReads.get(trackedThread.threadId) === token) {
        pendingReads.delete(trackedThread.threadId);
      }
    }
  };

  const reconcileTrackedThreads = async function reconcileTrackedThreads(): Promise<void> {
    const nonTerminalThreads = store.tasks.listNonTerminalTaskThreads();
    {
      const stepItems = nonTerminalThreads;
      const runStep = async (
        trackedThread: typeof stepItems extends Iterable<infer Item> ? Item : never,
      ) => {
        if (disposed) {
          return { kind: "break" } as const;
        }
        await reconcileTrackedThread(trackedThread);
      };
      for await (const stepResult of (async function* reconcileSteps() {
        for (const stepInput of stepItems) {
          yield runStep(stepInput);
        }
      })()) {
        if (stepResult?.kind === "break") {
          break;
        }
      }
    }
  };

  const applyEvent = (thread: SdkThread, liveStatus = liveStatusFromThread(thread)) => {
    if (disposed) {
      return;
    }
    handoffInheritance.noteThreadStatus(thread.id, liveStatus);
    pendingReads.delete(thread.id);
    if (!store.tasks.hasPendingThreadStatusTransition(thread.id, liveStatus)) {
      return;
    }
    transitionTrackedThread(bb, store, thread.id, liveStatus);
  };
  bb.events.on("thread.created", ({ thread }) => {
    applyEvent(thread);
    return handoffInheritance.handle(thread, "created");
  });
  bb.events.on("thread.active", ({ thread }) => {
    applyEvent(thread);
    return handoffInheritance.handle(thread, "active");
  });
  bb.events.on("thread.idle", ({ thread }) => applyEvent(thread));
  bb.events.on("thread.failed", ({ thread }) => applyEvent(thread, "failed"));
  bb.events.on("thread.deleted", ({ thread }) => applyEvent(thread, "completed"));
  bb.events.on("experimental_thread.events", ({ thread }) => applyEvent(thread));

  bb.background.service("thread-status-reconcile", {
    async start(signal) {
      {
        const runStep = async () => {
          if (!store.tasks.hasNonTerminalTaskThreads()) {
            await waitForNextReconciliation(signal, THREAD_STATUS_IDLE_INTERVAL_MS);
            return;
          }
          await waitForNextReconciliation(signal, THREAD_STATUS_RECONCILE_INTERVAL_MS);
          if (signal.aborted) {
            return { kind: "break" } as const;
          }
          await reconcileTrackedThreads();
        };
        for await (const stepResult of (async function* start() {
          while (!signal.aborted) {
            yield runStep();
          }
        })()) {
          if (stepResult?.kind === "break") {
            break;
          }
        }
      }
    },
  });

  await reconcileTrackedThreads();
};
