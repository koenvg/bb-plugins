import { TASK_PRIORITIES } from "./contract.js";
import type {
  StatsDurationRow,
  StatsMeasures,
  TaskPriority,
  TaskStats,
  TaskStatus,
} from "./contract.js";
import { calculateTaskDuration } from "./task-duration.js";
import type { TaskDurationResult, TaskDurationTransition } from "./task-duration.js";

export interface StatsTaskInput {
  id: string;
  key: string;
  title: string;
  projectId: string;
  priority: TaskPriority;
  status: TaskStatus;
  transitions: readonly TaskDurationTransition[];
}

export interface StatsProject {
  id: string;
  name: string;
  color: string;
}

type EligibleDuration = Extract<TaskDurationResult, { statisticsEligible: true }>;
interface EligibleTask {
  task: StatsTaskInput;
  duration: EligibleDuration;
}

const measures = function measures(values: number[]): StatsMeasures {
  if (values.length === 0) {
    return { averageMs: null, count: 0, medianMs: null };
  }
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const upper = values[middle];
  const lower = values.length % 2 ? upper : values[middle - 1];
  if (lower === undefined || upper === undefined) {
    throw new Error("Missing midpoint value");
  }
  return {
    averageMs: values.reduce((total, value) => total + value, 0) / values.length,
    count: values.length,
    medianMs: values.length % 2 ? upper : (lower + upper) / 2,
  };
};

const durationRow = function durationRow(
  task: StatsTaskInput,
  milliseconds: number,
): StatsDurationRow {
  const { id, key, title, projectId, priority } = task;
  return { id, key, milliseconds, priority, projectId, title };
};

const rank = function rank(a: StatsDurationRow, b: StatsDurationRow): number {
  const durationOrder = b.milliseconds - a.milliseconds;
  if (durationOrder) {
    return durationOrder;
  }
  if (a.id < b.id) {
    return -1;
  }
  return a.id > b.id ? 1 : 0;
};

export const aggregateTaskStats = function aggregateTaskStats(
  tasks: readonly StatsTaskInput[],
  projects: readonly StatsProject[],
  includeInterrupted = false,
): TaskStats {
  const eligible: EligibleTask[] = [];
  const interrupted: StatsDurationRow[] = [];
  let canceledCount = 0;
  let unavailableCompletedCount = 0;
  for (const task of tasks) {
    const duration = calculateTaskDuration(task);
    if (duration.statisticsEligible) {
      eligible.push({ duration, task });
    } else if (duration.kind === "completed") {
      interrupted.push(durationRow(task, duration.milliseconds));
    } else if (duration.kind === "excluded") {
      canceledCount += 1;
    } else if (duration.kind === "unavailable" && task.status === "done") {
      unavailableCompletedCount += 1;
    }
  }
  const byProject = new Map<string, number[]>();
  const byPriority = new Map<TaskPriority, number[]>();
  for (const { task, duration } of eligible) {
    const projectValues = byProject.get(task.projectId) ?? [];
    projectValues.push(duration.milliseconds);
    byProject.set(task.projectId, projectValues);
    const priorityValues = byPriority.get(task.priority) ?? [];
    priorityValues.push(duration.milliseconds);
    byPriority.set(task.priority, priorityValues);
  }
  return {
    byPriority: TASK_PRIORITIES.map((priority) => ({
      priority,
      ...measures(byPriority.get(priority) ?? []),
    })),
    byProject: projects.map(({ id, name, color }) => ({
      color,
      id,
      name,
      ...measures(byProject.get(id) ?? []),
    })),
    canceledCount,
    interrupted: {
      count: interrupted.length,
      ...(includeInterrupted ? { tasks: interrupted.toSorted(rank) } : {}),
    },
    slowest: eligible
      .map(({ task, duration }) => durationRow(task, duration.milliseconds))
      .toSorted(rank)
      .slice(0, 5),
    summary: measures(eligible.map(({ duration }) => duration.milliseconds)),
    unavailableCompletedCount,
  };
};
