import { TASK_STATUSES } from "../../shared/contract.js";
import type { Label, Task, TaskPriority, TaskStatus } from "../../shared/contract.js";
import type { TaskSort } from "../../shared/pagination.js";
import { sortTasks } from "../../shared/sort.js";

export const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: "Backlog",
  canceled: "Canceled",
  done: "Done",
  in_progress: "In Progress",
  in_review: "In Review",
  todo: "Todo",
};

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: "High",
  low: "Low",
  medium: "Medium",
  none: "No priority",
  urgent: "Urgent",
};

export const SORT_LABELS: Record<TaskSort, string> = {
  due: "Due date",
  manual: "Manual",
  priority: "Priority",
};

interface StatusGroup {
  status: TaskStatus;
  tasks: Task[];
}

export const groupTasksByStatus = function groupTasksByStatus(
  tasks: readonly Task[],
): StatusGroup[] {
  const byStatus = new Map<TaskStatus, Task[]>();
  for (const task of tasks) {
    const bucket = byStatus.get(task.status);
    if (bucket) {
      bucket.push(task);
    } else {
      byStatus.set(task.status, [task]);
    }
  }
  return TASK_STATUSES.flatMap((status) => {
    const bucket = byStatus.get(status);
    return bucket ? [{ status, tasks: bucket }] : [];
  });
};

export interface ListTreeEntry {
  task: Task;
  dimmed: boolean;
  children: Task[];
  subDone: number;
  subTotal: number;
  autoExpand: boolean;
}

export const buildListTree = function buildListTree(
  matches: readonly Task[],
  scope: readonly Task[],
  filtered: boolean,
): ListTreeEntry[] {
  const scopeById = new Map(scope.map((task) => [task.id, task]));
  const progress = new Map<string, { done: number; total: number }>();
  for (const task of scope) {
    if (task.parentTaskId === null) {
      continue;
    }
    const entry = progress.get(task.parentTaskId) ?? { done: 0, total: 0 };
    entry.total += 1;
    if (task.status === "done") {
      entry.done += 1;
    }
    progress.set(task.parentTaskId, entry);
  }

  const matchedTopLevel = new Map<string, Task>();
  const childrenByParent = new Map<string, Task[]>();
  for (const task of matches) {
    const parentId = task.parentTaskId;
    if (parentId === null || !scopeById.has(parentId)) {
      matchedTopLevel.set(task.id, task);
      continue;
    }
    const bucket = childrenByParent.get(parentId);
    if (bucket) {
      bucket.push(task);
    } else {
      childrenByParent.set(parentId, [task]);
    }
  }

  const toEntry = (task: Task, dimmed: boolean): ListTreeEntry => {
    const children = childrenByParent.get(task.id) ?? [];
    return {
      autoExpand: filtered && children.length > 0,
      children,
      dimmed,
      subDone: progress.get(task.id)?.done ?? 0,
      subTotal: progress.get(task.id)?.total ?? 0,
      task,
    };
  };

  const entries: ListTreeEntry[] = [];
  const placed = new Set<string>();
  for (const task of scope) {
    const matched = matchedTopLevel.get(task.id);
    if (matched !== undefined) {
      entries.push(toEntry(matched, false));
      placed.add(task.id);
    } else if (childrenByParent.has(task.id)) {
      entries.push(toEntry(task, true));
      placed.add(task.id);
    }
  }
  for (const task of matchedTopLevel.values()) {
    if (!placed.has(task.id)) {
      entries.push(toEntry(task, false));
    }
  }
  return entries;
};

interface ListTreeGroup {
  status: TaskStatus;
  entries: ListTreeEntry[];
}

export const groupListTree = function groupListTree(
  entries: readonly ListTreeEntry[],
  sort: TaskSort,
): ListTreeGroup[] {
  const byId = new Map(entries.map((entry) => [entry.task.id, entry]));
  return groupTasksByStatus(
    sortTasks(
      entries.map((entry) => entry.task),
      sort,
    ),
  ).map((group) => ({
    entries: group.tasks.flatMap((task) => {
      const entry = byId.get(task.id);
      return entry ? [{ ...entry, children: sortTasks(entry.children, sort) }] : [];
    }),
    status: group.status,
  }));
};

export interface LabelFilterOption {
  name: string;
  color: string;
  labelIds: string[];
}

export const labelFilterOptions = function labelFilterOptions(
  labels: readonly Label[],
): LabelFilterOption[] {
  const byName = new Map<string, LabelFilterOption>();
  for (const label of labels) {
    const existing = byName.get(label.name);
    if (existing) {
      existing.labelIds.push(label.id);
    } else {
      byName.set(label.name, {
        color: label.color,
        labelIds: [label.id],
        name: label.name,
      });
    }
  }
  return [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
};

export const selectedLabelIds = function selectedLabelIds(
  options: readonly LabelFilterOption[],
  selectedNames: readonly string[],
): string[] {
  const selected = new Set(selectedNames);
  return options.filter((option) => selected.has(option.name)).flatMap((option) => option.labelIds);
};

// The formats are fixed, but the reference year is evaluated on every call.
const monthDayFormat = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
});
const monthDayYearFormat = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

export const formatDueDate = function formatDueDate(dueDate: string, today = new Date()): string {
  const date = new Date(`${dueDate}T00:00:00`);
  if (Number.isNaN(date.getTime())) {
    return "Invalid Date";
  }
  const formatter =
    date.getFullYear() === today.getFullYear() ? monthDayFormat : monthDayYearFormat;
  return formatter.format(date);
};

export const activeWorkLabel = function activeWorkLabel(
  threads: readonly { liveStatus: string }[],
): string {
  if (threads.length === 1) {
    return threads[0]?.liveStatus === "starting" ? "Agent starting" : "Agent working";
  }
  return `${threads.length} agents working`;
};

export const localIsoDate = function localIsoDate(daysFromNow: number, today = new Date()): string {
  const date = new Date(today);
  date.setDate(date.getDate() + daysFromNow);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
};

export const DUE_DATE_PRESETS: readonly [label: string, days: number][] = [
  ["Today", 0],
  ["Tomorrow", 1],
  ["Next week", 7],
];
