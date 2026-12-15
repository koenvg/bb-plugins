import type { PluginSidebarThread, PluginSidebarThreadRowStatus } from "@get-bb/plugin-sdk/app";

export const isRunningRowStatus = (
  rowStatus?: PluginSidebarThreadRowStatus | null,
): rowStatus is PluginSidebarThreadRowStatus => rowStatus?.tone === "running";

export const isAttentionRowStatus = (
  rowStatus?: PluginSidebarThreadRowStatus | null,
): rowStatus is PluginSidebarThreadRowStatus & { tone: "error" } => rowStatus?.tone === "error";

export const isBusy = (
  thread: PluginSidebarThread,
  rowStatus: PluginSidebarThreadRowStatus | null = null,
) =>
  thread.status === "starting" ||
  thread.status === "active" ||
  thread.status === "stopping" ||
  isRunningRowStatus(rowStatus);

export const hasActivity = ({ activity }: PluginSidebarThread) =>
  activity.workflows + activity.backgroundAgents + activity.backgroundCommands + activity.planMode >
  0;

export const needsAttention = function needsAttention(thread: PluginSidebarThread): boolean {
  return (
    thread.hasPendingInteraction ||
    thread.queuedWork === "failed" ||
    thread.indicator === "waiting-for-input" ||
    thread.indicator === "unread-error" ||
    thread.indicator === "queued-failed"
  );
};

const hasAgentWork = ({ activity }: PluginSidebarThread) =>
  activity.workflows + activity.backgroundAgents + activity.planMode > 0;

export const isActive = (
  thread: PluginSidebarThread,
  rowStatus: PluginSidebarThreadRowStatus | null = null,
) =>
  needsAttention(thread) ||
  isBusy(thread, rowStatus) ||
  hasAgentWork(thread) ||
  thread.queuedWork !== "none";

export const isSettled = function isSettled(
  thread: PluginSidebarThread,
  rowStatus: PluginSidebarThreadRowStatus | null = null,
): boolean {
  return (
    !thread.isPinned &&
    !thread.isUnread &&
    !isBusy(thread, rowStatus) &&
    !hasActivity(thread) &&
    thread.indicator === "none" &&
    thread.queuedWork === "none" &&
    !thread.hasPendingInteraction
  );
};

/** Keep BB's accessible status wording; survive new kinds without guessing. */
export const describeIndicator = function describeIndicator(
  thread: PluginSidebarThread,
): string | null {
  if (thread.indicatorLabel) {
    return thread.indicatorLabel;
  }
  switch (thread.indicator) {
    case "none": {
      return null;
    }
    case "queued-waiting": {
      return "Queued message waiting";
    }
    case "queued-failed": {
      return "Queued message failed";
    }
    case "waiting-for-input": {
      return "Thread needs user input";
    }
    case "unread-error": {
      return "Unread thread error";
    }
    case "unread-success": {
      return "Unread thread success";
    }
    case "runtime": {
      return `Thread ${thread.runtimeStatus}`;
    }
    case "background-agent": {
      return "Background agent running";
    }
    case "background-command": {
      return "Background command running";
    }
    case "workflow": {
      return "Workflow running";
    }
    case "plan-mode": {
      return "Plan mode";
    }
    case "working-draft": {
      return "Working with an unsent draft";
    }
    case "draft": {
      return "Unsent draft";
    }
    default: {
      return `Thread status: ${thread.runtimeStatus || thread.status || "idle"}`;
    }
  }
};

export interface WorkItem {
  key: string;
  icon: string;
  text: string;
  title: string;
  error: boolean;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export const workItems = function workItems(thread: PluginSidebarThread): WorkItem[] {
  const items: WorkItem[] = [];
  if (thread.queuedWork === "failed") {
    items.push({
      error: true,
      icon: "AlertCircle",
      key: "queued",
      text: "Not sent",
      title: "Queued message failed",
    });
  } else if (thread.queuedWork !== "none") {
    items.push({
      error: false,
      icon: "Clock",
      key: "queued",
      text: "Queued",
      title: "Queued message waiting",
    });
  }
  const { workflows, backgroundAgents, backgroundCommands, planMode } = thread.activity;
  const counts: [string, string, number, string][] = [
    ["workflows", "Workflow", workflows, "workflow"],
    ["agents", "Bot", backgroundAgents, "background agent"],
    ["commands", "Terminal", backgroundCommands, "background command"],
  ];
  for (const [key, icon, count, noun] of counts) {
    if (count > 0) {
      items.push({ error: false, icon, key, text: String(count), title: plural(count, noun) });
    }
  }
  if (planMode > 0) {
    items.push({ error: false, icon: "ListTodo", key: "plan", text: "Plan", title: "Plan mode" });
  }
  return items;
};

const UNITS: [number, string][] = [
  [365 * 86_400_000, "y"],
  [7 * 86_400_000, "w"],
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "m"],
];

export const relativeTime = function relativeTime(at: number, now: number): string {
  const elapsed = now - at;
  for (const [size, unit] of UNITS) {
    if (elapsed >= size) {
      return `${Math.floor(elapsed / size)}${unit}`;
    }
  }
  return "now";
};

export interface RowState {
  label: string;
  title: string;
  tone: "danger" | "live" | "muted";
}

const LIVE_INDICATORS: Partial<Record<PluginSidebarThread["indicator"], string>> = {
  "background-agent": "Agent",
  "background-command": "Command",
  "plan-mode": "Planning",
  runtime: "Working",
  workflow: "Workflow",
  "working-draft": "Drafting",
};

const threadState = function threadState(thread: PluginSidebarThread): RowState | null {
  const state = (label: string, title: string, tone: RowState["tone"]): RowState => ({
    label,
    title,
    tone,
  });
  if (thread.hasPendingInteraction || thread.indicator === "waiting-for-input") {
    return state("Needs you", "Thread needs user input", "danger");
  }
  if (thread.indicator === "unread-error") {
    return state("Failed", "Unread thread error", "danger");
  }
  if (thread.queuedWork === "failed" || thread.indicator === "queued-failed") {
    return state("Not sent", "Queued message failed", "danger");
  }
  const live = LIVE_INDICATORS[thread.indicator];
  if (live) {
    return state(live, live, "live");
  }
  if (isBusy(thread)) {
    return state("Working", `Thread ${thread.runtimeStatus}`, "live");
  }
  if (hasActivity(thread)) {
    return state("Background", "Background work running", "live");
  }
  return null;
};

export const rowState = function rowState(
  thread: PluginSidebarThread,
  hasDraft: boolean,
  rowStatus: PluginSidebarThreadRowStatus | null = null,
): RowState | null {
  const own = threadState(thread);
  if (own) {
    return { ...own, title: describeIndicator(thread) ?? own.title };
  }
  if (isAttentionRowStatus(rowStatus)) {
    return { label: "Needs you", title: rowStatus.label, tone: "danger" };
  }
  if (isRunningRowStatus(rowStatus)) {
    return { label: "Working", title: rowStatus.label, tone: "live" };
  }
  if (thread.indicator === "draft" || hasDraft) {
    return {
      label: "Draft",
      title: describeIndicator(thread) ?? "Unsent draft",
      tone: "muted",
    };
  }
  return null;
};
