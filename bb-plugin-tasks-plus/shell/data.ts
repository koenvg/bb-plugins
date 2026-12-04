import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { tasksRpcContract } from "../shared/contract.js";
import type { Task, TaskPriority, TaskStatus, TasksRpcContract } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/pagination.js";
import type { TaskSort } from "../shared/pagination.js";
import type { MentionItem } from "../editor/extensions.js";
import {
  claimQuerySnapshotRevision,
  readQuerySnapshot,
  writeQuerySnapshot,
} from "./query-snapshot.js";
import { useTasksRefresh } from "./refresh.js";
import type { TasksRefreshState } from "./refresh.js";

export const useTasksRpc = function useTasksRpc() {
  return useRpc<TasksRpcContract>();
};

export type TasksRpc = ReturnType<typeof useTasksRpc>;

interface TaskListQuery {
  projectId?: string;
  statuses?: TaskStatus[];
  priorities?: TaskPriority[];
  labelIds?: string[];
  activeOnly?: boolean;
  parentTaskId?: string | null;
  search?: string;
  sort?: TaskSort;
}

export const listAllTasks = async function listAllTasks(
  rpc: TasksRpc,
  input: TaskListQuery = {},
): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor: string | null | undefined;
  const pages = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (cursor === null) {
            return { done: true as const, value: undefined };
          }
          const page = await rpc.call("listTasks", {
            ...input,
            limit: TASKS_PAGE_MAX_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          });
          cursor = page.nextCursor ?? null;
          return { done: false as const, value: page.tasks };
        },
      };
    },
  };
  for await (const page of pages) {
    tasks.push(...page);
  }
  return tasks;
};

const INVALIDATION_CHANNELS = ["tasks:changed", "projects:changed", "threads:changed"] as const;

type InvalidationChannel = (typeof INVALIDATION_CHANNELS)[number];

export const useInvalidation = function useInvalidation(
  channels: readonly InvalidationChannel[],
  onInvalidate: () => void,
): void {
  const ref = useRef({ channels, onInvalidate });
  useLayoutEffect(() => {
    ref.current = { channels, onInvalidate };
  });
  const fire = useCallback((channel: InvalidationChannel) => {
    if (ref.current.channels.includes(channel)) {
      ref.current.onInvalidate();
    }
  }, []);
  useRealtime("tasks:changed", () => fire("tasks:changed"));
  useRealtime("projects:changed", () => fire("projects:changed"));
  useRealtime("threads:changed", () => fire("threads:changed"));
};

interface TasksQuery<T> {
  data: T | undefined;
  error: string | null;
  isLoading: boolean;
  refresh: () => void;
}

interface TasksQuerySnapshot<T> {
  name: string;
  schema: z.ZodType<T>;
}

interface TasksQueryOptions<T> {
  snapshot?: TasksQuerySnapshot<T>;
  reconcile?: (previous: T | undefined, next: T) => T;
}

export const useTasksQueryWithRefresh = function useTasksQueryWithRefresh<T>(
  refreshState: Pick<TasksRefreshState, "generation" | "beginGenerationWork" | "endGenerationWork">,
  fetcher: (rpc: TasksRpc) => Promise<T>,
  channels: readonly InvalidationChannel[],
  deps: readonly unknown[] = [],
  options: TasksQueryOptions<T> = {},
): TasksQuery<T> {
  const rpc = useTasksRpc();
  const { generation, beginGenerationWork, endGenerationWork } = refreshState;
  const depsKey = JSON.stringify(deps);
  const scope = useMemo(
    () => ({ beginGenerationWork, depsKey, endGenerationWork, generation, rpc }),
    [rpc, depsKey, generation, beginGenerationWork, endGenerationWork],
  );
  const requestInputs = useRef({ fetcher, options, scope });
  useLayoutEffect(() => {
    requestInputs.current = { fetcher, options, scope };
  });
  const [state, setState] = useState<{
    data: T | undefined;
    error: string | null;
    isLoading: boolean;
    scope: typeof scope;
  }>(() => ({
    data:
      options.snapshot === undefined
        ? undefined
        : readQuerySnapshot(options.snapshot.name, options.snapshot.schema),
    error: null,
    isLoading: true,
    scope,
  }));
  const seqRef = useRef(0);
  const previousGenerationRef = useRef(generation);
  const startRequest = useCallback((inputs: typeof requestInputs.current) => {
    seqRef.current += 1;
    const seq = seqRef.current;
    const { scope: requestScope, fetcher: requestFetcher, options: requestOptions } = inputs;
    const { rpc: requestRpc, depsKey: requestDepsKey } = requestScope;
    const { snapshot, reconcile } = requestOptions;
    const snapshotRevision = snapshot === undefined ? 0 : claimQuerySnapshotRevision(snapshot.name);
    return requestFetcher(requestRpc).then(
      (data) => {
        if (snapshot !== undefined) {
          writeQuerySnapshot(snapshot.name, data, snapshotRevision);
        }
        if (seq !== seqRef.current) {
          return null;
        }
        setState((current) => ({
          data: reconcile
            ? reconcile(current.scope.depsKey === requestDepsKey ? current.data : undefined, data)
            : data,
          error: null,
          isLoading: false,
          scope: requestScope,
        }));
        return null;
      },
      (queryError: unknown) => {
        if (seq !== seqRef.current) {
          return null;
        }
        setState((current) => ({
          data: current.scope.depsKey === requestDepsKey ? current.data : undefined,
          error: errorMessage(queryError),
          isLoading: false,
          scope: requestScope,
        }));
        return null;
      },
    );
  }, []);
  const refresh = useCallback(() => {
    setState((current) => ({ ...current, isLoading: true }));
    return startRequest(requestInputs.current);
  }, [startRequest]);
  useEffect(() => {
    const inputs = requestInputs.current;
    if (inputs.scope !== scope) {
      return;
    }
    const {
      generation: scopeGeneration,
      beginGenerationWork: beginWork,
      endGenerationWork: endWork,
    } = scope;
    const generationBumped = previousGenerationRef.current !== scopeGeneration;
    previousGenerationRef.current = scopeGeneration;
    if (generationBumped) {
      beginWork();
    }
    let settled = false;
    const finish = () => {
      if (!generationBumped || settled) {
        return;
      }
      settled = true;
      endWork();
    };
    void startRequest(inputs).finally(finish);
    return () => {
      finish();
    };
  }, [scope, startRequest]);
  useInvalidation(channels, refresh);
  return {
    data: state.data,
    error: state.scope.depsKey === depsKey ? state.error : null,
    // Inputs can change before the fetch effect runs. Retain the old data for
    // display, but never let callers treat it as a settled current result.
    isLoading: state.isLoading || state.scope !== scope,
    refresh,
  };
};

export const useTasksQuery = function useTasksQuery<T>(
  fetcher: (rpc: TasksRpc) => Promise<T>,
  channels: readonly InvalidationChannel[],
  deps: readonly unknown[] = [],
  options: TasksQueryOptions<T> = {},
): TasksQuery<T> {
  return useTasksQueryWithRefresh(useTasksRefresh(), fetcher, channels, deps, options);
};

const foldersSnapshot = {
  name: "folders",
  schema: tasksRpcContract.listFolders.output.shape.folders,
};

export const useFolders = function useFolders() {
  return useTasksQuery(
    async (rpc) => {
      const result = await rpc.call("listFolders");
      return result.folders;
    },
    ["projects:changed"],
    [],
    { snapshot: foldersSnapshot },
  );
};

export { useSessionProjects as useProjects, useSessionPresets as usePresets } from "./task-data.js";

const sidebarSummarySnapshot = {
  name: "sidebar-summary",
  schema: tasksRpcContract.sidebarSummary.output.shape.projects,
};

export const useSidebarSummary = function useSidebarSummary() {
  return useTasksQuery(
    async (rpc) => {
      const result = await rpc.call("sidebarSummary");
      return result.projects;
    },
    ["tasks:changed", "projects:changed", "threads:changed"],
    [],
    { snapshot: sidebarSummarySnapshot },
  );
};

export const useMentionItems = function useMentionItems() {
  const rpc = useTasksRpc();
  return useCallback(
    async (query: string): Promise<MentionItem[]> => {
      const trimmed = query.trim();
      const [taskResult, threadResult] = await Promise.all([
        rpc.call("listTasks", {
          ...(trimmed ? { search: trimmed } : {}),
          limit: 8,
        }),
        rpc.call("searchThreads", { limit: 5, query: trimmed }).catch(() => ({ threads: [] })),
      ]);
      return [
        ...taskResult.tasks.slice(0, 8).map((task) => ({
          id: task.id,
          key: task.key,
          title: task.title,
          type: "task" as const,
        })),
        ...threadResult.threads.map((thread) => ({
          id: thread.id,
          title: thread.title,
          type: "thread" as const,
        })),
      ];
    },
    [rpc],
  );
};

export const useActiveTasks = function useActiveTasks() {
  return useTasksQuery(
    (rpc) => Promise.try(() => listAllTasks(rpc, { activeOnly: true })),
    ["tasks:changed", "threads:changed"],
  );
};
