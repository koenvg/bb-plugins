import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishTasksChanged } from "../api";
import type { TasksApiStore } from "../api";
import type { Task, TaskThreadLiveStatus } from "../db";
import { publishThreadsChanged } from "../delegate";
import { errorMessage } from "../shared/errors";
import { truncateToWidth } from "../shared/text-measure";
import { projectThreadActivity } from "../shared/thread-activity";

const INHERITED_PRESET_NAME = "Inherited";
const MAX_INHERITED_THREAD_TITLE_WIDTH = 120;
const THREAD_ID_PATTERN = /^thr_[a-zA-Z0-9_]+$/u;
const CONTINUATION_CUE_SOURCE =
  "(?:^|\\n)\\s*(?:continue|continuing|resume|resuming|pick\\s+up|handoff|hand\\s+off|handed\\s+off)\\s+from\\b";
const CONTINUATION_CUE_TEST_PATTERN = new RegExp(CONTINUATION_CUE_SOURCE, "iu");
const LITERAL_THREAD_REF_PATTERN = /(?:@thread:|bbthread:\/\/)(?<threadId>thr_[a-zA-Z0-9_]+)/iu;

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type SdkThreadEvent = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];

export type HandoffSource =
  | { kind: "fork"; sourceThreadId: string }
  | { kind: "continuation_prompt"; sourceThreadId: string };

interface TextMention {
  start: number;
  end: number;
  resource: {
    kind: string;
    threadId?: string;
  };
}

const isValidSourceThreadId = function isValidSourceThreadId(
  candidate: unknown,
  selfThreadId: string,
): candidate is string {
  return (
    typeof candidate === "string" && THREAD_ID_PATTERN.test(candidate) && candidate !== selfThreadId
  );
};

const hasContinuationCue = function hasContinuationCue(text: string | null | undefined): boolean {
  return typeof text === "string" && text.length > 0 && CONTINUATION_CUE_TEST_PATTERN.test(text);
};

export const extractContinuationThreadId = function extractContinuationThreadId(
  text: string,
  mentions: readonly TextMention[],
  selfThreadId: string,
): string | null {
  for (const match of text.matchAll(new RegExp(CONTINUATION_CUE_SOURCE, "giu"))) {
    const cueEnd = match.index + match[0].length;
    const newlineIndex = text.indexOf("\n", cueEnd);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;

    for (const mention of mentions) {
      if (
        mention.resource.kind === "thread" &&
        mention.end >= cueEnd &&
        mention.start <= lineEnd &&
        isValidSourceThreadId(mention.resource.threadId, selfThreadId)
      ) {
        return mention.resource.threadId;
      }
    }

    const lineTail = text.slice(cueEnd, lineEnd);
    const literal = LITERAL_THREAD_REF_PATTERN.exec(lineTail);
    if (literal && isValidSourceThreadId(literal[1], selfThreadId)) {
      return literal[1];
    }
  }
  return null;
};

export const detectHandoffSourceFromThread = function detectHandoffSourceFromThread(
  thread: Pick<SdkThread, "id" | "sourceThreadId" | "titleFallback" | "visibility">,
): HandoffSource | null {
  if (thread.visibility === "hidden") {
    return null;
  }
  if (isValidSourceThreadId(thread.sourceThreadId, thread.id)) {
    return { kind: "fork", sourceThreadId: thread.sourceThreadId };
  }
  if (typeof thread.titleFallback === "string") {
    const sourceThreadId = extractContinuationThreadId(thread.titleFallback, [], thread.id);
    if (sourceThreadId) {
      return { kind: "continuation_prompt", sourceThreadId };
    }
  }
  return null;
};

export const detectHandoffSourceFromEvents = function detectHandoffSourceFromEvents(
  threadId: string,
  events: readonly SdkThreadEvent[],
): HandoffSource | null {
  for (const event of events) {
    if (event.type !== "client/turn/requested" || event.data.initiator === "system") {
      continue;
    }
    for (const block of event.data.input) {
      if (block.type !== "text") {
        continue;
      }
      const sourceThreadId = extractContinuationThreadId(
        block.text,
        block.mentions ?? [],
        threadId,
      );
      if (sourceThreadId) {
        return { kind: "continuation_prompt", sourceThreadId };
      }
    }
    return null;
  }
  return null;
};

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

const inheritedThreadTitle = function inheritedThreadTitle(thread: SdkThread, task: Task): string {
  return truncateToWidth(
    thread.title ?? thread.titleFallback ?? `${task.key} · ${task.title}`,
    MAX_INHERITED_THREAD_TITLE_WIDTH,
  );
};

const readOptOutState = async function readOptOutState(
  bb: BbPluginApi,
  threadId: string,
): Promise<"opted_out" | "inherit" | "unavailable"> {
  try {
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    return metadata.inheritTaskLinks === false ? "opted_out" : "inherit";
  } catch (error) {
    bb.log.warn(
      `Could not read inheritance metadata for thread ${threadId}: ${errorMessage(error)}`,
    );
    return "unavailable";
  }
};

export const createHandoffInheritance = function createHandoffInheritance(
  bb: BbPluginApi,
  store: TasksApiStore,
) {
  const inFlight = new Map<string, Promise<void>>();
  const latestInFlightStatus = new Map<string, TaskThreadLiveStatus>();
  let disposed = false;

  const resolveSource = async function resolveSource(
    thread: SdkThread,
    trigger: "created" | "active",
  ): Promise<HandoffSource | null> {
    const direct = detectHandoffSourceFromThread(thread);
    if (direct) {
      return store.tasks.getThreadInheritance(thread.id) ? null : direct;
    }
    if (trigger === "created" || !hasContinuationCue(thread.titleFallback)) {
      return null;
    }
    if (
      store.tasks.getThreadInheritance(thread.id) ||
      !store.tasks.hasAnyTaskThreads() ||
      store.tasks.listTaskThreadsByThreadId(thread.id).length > 0
    ) {
      return null;
    }
    let events: SdkThreadEvent[];
    try {
      events = await bb.sdk.threads.events.list({
        limit: "1",
        order: "asc",
        threadId: thread.id,
        types: ["client/turn/requested"],
      });
    } catch (error) {
      bb.log.warn(
        `Could not inspect continuation prompt for thread ${thread.id}: ${errorMessage(error)}`,
      );
      return null;
    }
    if (disposed || store.tasks.getThreadInheritance(thread.id)) {
      return null;
    }
    const fromEvents = detectHandoffSourceFromEvents(thread.id, events);
    if (!fromEvents && events.length > 0) {
      store.tasks.recordThreadInheritance({
        outcome: "none",
        sourceThreadId: null,
        threadId: thread.id,
      });
    }
    return fromEvents;
  };

  const processThread = async function processThread(
    thread: SdkThread,
    trigger: "created" | "active",
  ): Promise<void> {
    if (disposed || thread.visibility === "hidden") {
      return;
    }
    const source = await resolveSource(thread, trigger);
    if (!source) {
      return;
    }

    const sourceTasks = store.tasks.listTasksForThread(source.sourceThreadId);
    if (sourceTasks.length === 0) {
      store.tasks.recordThreadInheritance({
        outcome: "none",
        sourceThreadId: source.sourceThreadId,
        threadId: thread.id,
      });
      return;
    }

    const optOutState = await readOptOutState(bb, thread.id);
    if (disposed || optOutState === "unavailable") {
      return;
    }
    if (optOutState === "opted_out") {
      store.tasks.recordThreadInheritance({
        outcome: "opted_out",
        sourceThreadId: source.sourceThreadId,
        threadId: thread.id,
      });
      return;
    }

    const liveStatus = latestInFlightStatus.get(thread.id) ?? liveStatusFromThread(thread);
    const attached = store.transaction(() => {
      if (store.tasks.getThreadInheritance(thread.id)) {
        return [] as Task[];
      }
      store.tasks.recordThreadInheritance({
        outcome: "inherited",
        sourceThreadId: source.sourceThreadId,
        threadId: thread.id,
      });
      const newlyAttached: Task[] = [];
      for (const task of sourceTasks) {
        if (store.tasks.getTaskThreadByThreadId(task.id, thread.id)) {
          continue;
        }
        store.tasks.upsertTaskThread({
          liveStatus,
          presetName: INHERITED_PRESET_NAME,
          taskId: task.id,
          threadId: thread.id,
          title: inheritedThreadTitle(thread, task),
        });
        newlyAttached.push(task);
      }
      return newlyAttached;
    });

    for (const task of attached) {
      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
    }
  };

  const noteThreadStatus = function noteThreadStatus(
    threadId: string,
    liveStatus: TaskThreadLiveStatus,
  ): void {
    if (inFlight.has(threadId)) {
      latestInFlightStatus.set(threadId, liveStatus);
    }
  };

  const handle = function handle(thread: SdkThread, trigger: "created" | "active"): Promise<void> {
    if (disposed || thread.visibility === "hidden") {
      return Promise.resolve();
    }
    const previous = inFlight.get(thread.id);
    const state: { run?: Promise<void> } = {};
    const run = (async () => {
      if (previous) {
        await previous.catch(() => null);
      }
      try {
        await processThread(thread, trigger);
      } catch (error) {
        bb.log.warn(`Could not inherit task links for thread ${thread.id}: ${errorMessage(error)}`);
      } finally {
        if (inFlight.get(thread.id) === state.run) {
          inFlight.delete(thread.id);
          latestInFlightStatus.delete(thread.id);
        }
      }
    })();
    state.run = run;
    inFlight.set(thread.id, run);
    return run;
  };

  const dispose = function dispose(): void {
    disposed = true;
    inFlight.clear();
    latestInFlightStatus.clear();
  };

  return { dispose, handle, noteThreadStatus };
};
