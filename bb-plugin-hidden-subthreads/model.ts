import type { PluginComposerThreadRowStatus, PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type HiddenChildBucket = "in-flight" | "error";

export type HiddenChildStatus = "active" | "starting" | "stopping" | "pending" | "error";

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

export interface HiddenSubthreadEntry {
  readonly id: string;
  readonly href: string;
  readonly displayTitle: string;
  readonly providerId: string;
  readonly status: HiddenChildStatus;
}

export interface ParentHiddenRollup {
  readonly entries: readonly HiddenSubthreadEntry[];
  readonly sidebarRowStatus: PluginComposerThreadRowStatus | null;
  readonly cardTitle: string;
}

const isHiddenChildStatus = (value: string): value is HiddenChildStatus =>
  Object.hasOwn(HIDDEN_STATUS_DOMAIN, value);

export const classifyHiddenChild = (thread: PluginSidebarThread): HiddenChildStatus | null => {
  if (!thread.isHidden || thread.isArchived) {
    return null;
  }
  if (isHiddenChildStatus(thread.status)) {
    return thread.status;
  }
  if (thread.status === "idle" && thread.runtimeStatus === "provisioning") {
    return "starting";
  }
  return null;
};

const resolveVisibleAncestorId = (
  thread: PluginSidebarThread,
  byId: ReadonlyMap<string, PluginSidebarThread>,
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
    if (!candidate.isHidden && !candidate.isArchived) {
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

const formatSidebarRowStatus = (inFlightCount: number): PluginComposerThreadRowStatus | null => {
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
  readonly thread: PluginSidebarThread;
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
  threads: readonly PluginSidebarThread[],
): ReadonlyMap<string, ParentHiddenRollup> => {
  const byId = new Map<string, PluginSidebarThread>();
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

  const rollups = new Map<string, ParentHiddenRollup>();
  for (const [parentId, items] of grouped) {
    items.sort(compareClassified);

    let inFlightCount = 0;
    let errorCount = 0;
    const entries: HiddenSubthreadEntry[] = items.map(({ status, thread }) => {
      if (HIDDEN_STATUS_DOMAIN[status].bucket === "in-flight") {
        inFlightCount += 1;
      } else {
        errorCount += 1;
      }
      return {
        displayTitle: thread.displayTitle,
        href: thread.href,
        id: thread.id,
        providerId: thread.providerId,
        status,
      };
    });

    rollups.set(parentId, {
      cardTitle: formatCardTitle(entries, inFlightCount, errorCount),
      entries,
      sidebarRowStatus: formatSidebarRowStatus(inFlightCount),
    });
  }

  return rollups;
};

export const resolveParentSidebarRowStatuses = (
  threads: readonly PluginSidebarThread[],
): ReadonlyMap<string, PluginComposerThreadRowStatus> => {
  const statuses = new Map<string, PluginComposerThreadRowStatus>();
  for (const [parentId, rollup] of resolveHiddenSubthreadsByParent(threads)) {
    if (rollup.sidebarRowStatus !== null) {
      statuses.set(parentId, rollup.sidebarRowStatus);
    }
  }
  return statuses;
};
