import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import { listAllTasks, useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { useSessionLabels } from "../../shell/task-data.js";
import type { Task, TaskThread, TasksChangedEvent } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { isActiveThread } from "../detail/meta.js";

export interface BoardCardMeta {
  workingThreads: TaskThread[];
  attachmentCount: number;
  subDone: number;
  subTotal: number;
}

interface BoardInventory {
  tasks: Task[];
  subProgress: Map<string, { done: number; total: number }>;
}

export const useBoardData = function useBoardData(projectId: string) {
  const rpc = useTasksRpc();
  const scope = useMemo(() => ({ projectId, rpc }), [projectId, rpc]);
  const inventory = useTasksQuery<{
    scope: typeof scope;
    cards: BoardInventory | undefined;
    error: string | null;
  }>(
    async (queryRpc) => {
      try {
        const tasks = await listAllTasks(queryRpc, { projectId });
        const subProgress = new Map<string, { done: number; total: number }>();
        for (const task of tasks) {
          if (task.parentTaskId === null) {
            continue;
          }
          const entry = subProgress.get(task.parentTaskId) ?? { done: 0, total: 0 };
          entry.total += 1;
          if (task.status === "done") {
            entry.done += 1;
          }
          subProgress.set(task.parentTaskId, entry);
        }
        return {
          cards: { subProgress, tasks: tasks.filter((task) => task.parentTaskId === null) },
          error: null,
          scope,
        };
      } catch (error) {
        return { cards: undefined, error: errorMessage(error), scope };
      }
    },
    ["tasks:changed", "projects:changed", "threads:changed"],
    [projectId],
    {
      reconcile: (previous, next) =>
        !next.cards && previous?.scope === next.scope ? { ...next, cards: previous.cards } : next,
    },
  );
  const result = inventory.data?.scope === scope ? inventory.data : undefined;
  const current = result?.cards;
  const taskIds = current?.tasks.map((task) => task.id).toSorted() ?? [];
  const labels = useSessionLabels(projectId);
  const working = useTasksQuery(
    async (queryRpc) => {
      const byTaskId = new Map<string, TaskThread[]>();
      if (taskIds.length === 0) {
        return byTaskId;
      }
      const active = await listAllTasks(queryRpc, { activeOnly: true, projectId }).then(
        (tasks) => new Set(tasks.map((task) => task.id)),
        () => new Set<string>(),
      );
      await Promise.all(
        taskIds
          .filter((id) => active.has(id))
          .map(async (taskId) => {
            const threads = await queryRpc.call("listTaskThreads", { taskId }).then(
              (threadsResult) => threadsResult.taskThreads,
              () => [],
            );
            byTaskId.set(taskId, threads.filter(isActiveThread));
          }),
      );
      return byTaskId;
    },
    ["threads:changed"],
    [projectId, taskIds],
  );
  const attachments = useTasksQuery(
    async (queryRpc) =>
      new Map<string, number>(
        await Promise.all(
          taskIds.map(async (taskId) => {
            const count = await queryRpc.call("listAttachments", { taskId }).then(
              (attachmentsResult) => attachmentsResult.attachments.length,
              () => 0,
            );
            return [taskId, count] as const;
          }),
        ),
      ),
    [],
    [projectId, taskIds],
  );
  useRealtime("tasks:changed", (payload) => {
    const event = payload as Partial<TasksChangedEvent> | null;
    if (event?.projectId === projectId && event.resource === "attachments") {
      attachments.refresh();
    }
  });
  const metaByTaskId = new Map<string, BoardCardMeta>(
    current?.tasks.map((task) => [
      task.id,
      {
        attachmentCount: attachments.data?.get(task.id) ?? 0,
        subDone: current.subProgress.get(task.id)?.done ?? 0,
        subTotal: current.subProgress.get(task.id)?.total ?? 0,
        workingThreads: working.data?.get(task.id) ?? [],
      },
    ]),
  );
  return {
    error: result?.error ?? null,
    labelsById: new Map(labels.data?.map((label) => [label.id, label])),
    metaByTaskId,
    refresh: inventory.refresh,
    scope,
    tasks: current?.tasks,
  };
};
