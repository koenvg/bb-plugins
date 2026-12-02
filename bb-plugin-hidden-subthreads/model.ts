import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HiddenChildStatus,
  HiddenSubthreadEntry,
  ParentHiddenRollup,
  RunningSidebarRowStatus,
} from "./contract";

export type HiddenChildBucket = "in-flight" | "error";

export type ServerThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

export type RollupThread = Pick<
  ServerThread,
  | "createdAt"
  | "id"
  | "parentThreadId"
  | "projectId"
  | "providerId"
  | "runtime"
  | "status"
  | "title"
  | "titleFallback"
  | "visibility"
>;

interface HiddenStatusDomain {
  readonly bucket: HiddenChildBucket;
  readonly sortRank: number;
}

const HIDDEN_STATUS_DOMAIN: Readonly<Record<HiddenChildStatus, HiddenStatusDomain>> = {
  active: { bucket: "in-flight", sortRank: 0 },
  error: { bucket: "error", sortRank: 4 },
  pending: { bucket: "in-flight", sortRank: 3 },
  starting: { bucket: "in-flight", sortRank: 1 },
  stopping: { bucket: "in-flight", sortRank: 2 },
};

const resolveDisplayTitle = (thread: RollupThread): string => {
  const title = thread.title?.trim();
  if (title) {
    return title;
  }
  const fallback = thread.titleFallback?.trim();
  if (fallback) {
    return fallback;
  }
  return thread.id;
};

export const classifyHiddenChild = (thread: RollupThread): HiddenChildStatus | null => {
  if (thread.visibility !== "hidden") {
    return null;
  }
  if (thread.status !== "idle") {
    return thread.status;
  }
  if (thread.runtime.displayStatus === "provisioning") {
    return "starting";
  }
  return null;
};

const resolveVisibleAncestorId = (
  thread: RollupThread,
  byId: ReadonlyMap<string, RollupThread>,
): string | null => {
  let cursorId = thread.parentThreadId;
  const visited = new Set<string>([thread.id]);

  while (cursorId !== null) {
    if (visited.has(cursorId)) {
      return null;
    }
    visited.add(cursorId);
    const candidate = byId.get(cursorId);
    if (!candidate) {
      return null;
    }
    if (candidate.visibility !== "hidden") {
      return candidate.id;
    }
    cursorId = candidate.parentThreadId;
  }

  return null;
};

const pluralSubthread = (count: number): string => (count === 1 ? "subthread" : "subthreads");

const formatCardTitle = (
  entries: readonly HiddenSubthreadEntry[],
  inFlightCount: number,
  errorCount: number,
): string => {
  if (inFlightCount === 1 && errorCount === 0 && entries[0] !== undefined) {
    return `1 hidden subthread running · ${entries[0].displayTitle}`;
  }
  if (inFlightCount > 1 && errorCount === 0) {
    return `${inFlightCount} hidden subthreads running`;
  }
  if (inFlightCount > 0 && errorCount > 0) {
    return `${inFlightCount} hidden ${pluralSubthread(inFlightCount)} running · ${errorCount} failed`;
  }
  return `${errorCount} hidden ${pluralSubthread(errorCount)} failed`;
};

const formatSidebarRowStatus = (inFlightCount: number): RunningSidebarRowStatus | null => {
  if (inFlightCount <= 0) {
    return null;
  }
  return {
    icon: "Bot",
    label:
      inFlightCount === 1
        ? "1 hidden subthread running"
        : `${inFlightCount} hidden subthreads running`,
    tone: "running",
  };
};

interface ClassifiedHiddenThread {
  readonly status: HiddenChildStatus;
  readonly thread: RollupThread;
}

const compareClassified = (left: ClassifiedHiddenThread, right: ClassifiedHiddenThread): number => {
  const rankDiff =
    HIDDEN_STATUS_DOMAIN[left.status].sortRank - HIDDEN_STATUS_DOMAIN[right.status].sortRank;
  if (rankDiff !== 0) {
    return rankDiff;
  }
  if (left.thread.createdAt !== right.thread.createdAt) {
    return left.thread.createdAt - right.thread.createdAt;
  }
  if (left.thread.id < right.thread.id) {
    return -1;
  }
  if (left.thread.id > right.thread.id) {
    return 1;
  }
  return 0;
};

export const resolveHiddenSubthreadsByParent = (
  threads: readonly RollupThread[],
): Record<string, ParentHiddenRollup> => {
  const byId = new Map<string, RollupThread>();
  for (const thread of threads) {
    byId.set(thread.id, thread);
  }

  const grouped = new Map<string, ClassifiedHiddenThread[]>();
  for (const thread of threads) {
    const status = classifyHiddenChild(thread);
    if (status === null) {
      continue;
    }
    const parentId = resolveVisibleAncestorId(thread, byId);
    if (parentId === null) {
      continue;
    }
    const list = grouped.get(parentId);
    if (list) {
      list.push({ status, thread });
    } else {
      grouped.set(parentId, [{ status, thread }]);
    }
  }

  const byParent: Record<string, ParentHiddenRollup> = {};
  for (const [parentId, items] of grouped) {
    const sorted = items.toSorted(compareClassified);

    let inFlightCount = 0;
    let errorCount = 0;
    const entries: HiddenSubthreadEntry[] = sorted.map(({ status, thread }) => {
      if (HIDDEN_STATUS_DOMAIN[status].bucket === "in-flight") {
        inFlightCount += 1;
      } else {
        errorCount += 1;
      }
      return {
        displayTitle: resolveDisplayTitle(thread),
        href: `/projects/${encodeURIComponent(thread.projectId)}/threads/${encodeURIComponent(thread.id)}`,
        id: thread.id,
        providerId: thread.providerId,
        status,
      };
    });

    byParent[parentId] = {
      cardTitle: formatCardTitle(entries, inFlightCount, errorCount),
      entries,
      sidebarRowStatus: formatSidebarRowStatus(inFlightCount),
    };
  }

  return byParent;
};
