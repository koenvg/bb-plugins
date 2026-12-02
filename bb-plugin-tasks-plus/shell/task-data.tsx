import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { tasksRpcContract } from "../shared/contract.js";
import type { TasksRpcContract, Label } from "../shared/contract.js";
import { createTaskPreviews, normalizeTaskKey } from "./task-previews.js";
import { createTaskInventory } from "./task-inventory.js";
import {
  claimQuerySnapshotRevision,
  readQuerySnapshot,
  writeQuerySnapshot,
} from "./query-snapshot.js";
import { readTasksRefreshGeneration, subscribeTasksRefresh, useTasksRefresh } from "./refresh.js";

type Rpc = ReturnType<typeof useRpc<TasksRpcContract>>;
const createSessionData = function createSessionData(rpc: Rpc) {
  const previews = createTaskPreviews(async (taskKey) => {
    const result = await rpc.call("getTaskByKey", { taskKey });
    return result.task;
  }, readTasksRefreshGeneration);
  let projectsSnapshotRevision = 0;
  const projects = createTaskInventory(
    async () => {
      projectsSnapshotRevision = claimQuerySnapshotRevision("projects");
      const result = await rpc.call("listProjects", {});
      return result.projects;
    },
    readTasksRefreshGeneration,
    readQuerySnapshot("projects", tasksRpcContract.listProjects.output.shape.projects),
    (current) => writeQuerySnapshot("projects", current, projectsSnapshotRevision),
  );
  const presets = createTaskInventory(async () => {
    const result = await rpc.call("listPresets");
    return result.presets;
  }, readTasksRefreshGeneration);
  const labels = new Map<string, ReturnType<typeof createTaskInventory<Label[]>>>();
  return {
    dispose() {
      previews.dispose();
      projects.dispose();
      presets.dispose();
      for (const resource of labels.values()) {
        resource.dispose();
      }
      labels.clear();
    },
    invalidateInventories() {
      projects.invalidate();
      presets.invalidate();
      for (const resource of labels.values()) {
        resource.invalidate();
      }
    },
    labels(projectId: string) {
      let resource = labels.get(projectId);
      if (!resource) {
        resource = createTaskInventory(async () => {
          const result = await rpc.call("listLabels", { projectId });
          return result.labels;
        }, readTasksRefreshGeneration);
        labels.set(projectId, resource);
      }
      return resource;
    },
    presets,
    previews,
    projects,
  };
};
const TaskDataContext = createContext<ReturnType<typeof createSessionData> | null>(null);

const useSessionDataLifetime = function useSessionDataLifetime(
  data: ReturnType<typeof createSessionData>,
  owned: boolean,
) {
  const mounted = useRef(new Set<typeof data>());
  useEffect(() => {
    if (!owned) {
      return;
    }
    const sessions = mounted.current;
    sessions.add(data);
    return () => {
      sessions.delete(data);
      // React can replay effect setup/cleanup without closing the page. All
      // subscriptions detach now; release data unless setup resumes this session.
      queueMicrotask(() => {
        if (!sessions.has(data)) {
          data.dispose();
        }
      });
    };
  }, [data, owned]);
};

export const TaskDataProvider = ({ children }: { children: ReactNode }) => {
  const rpc = useRpc<TasksRpcContract>();
  const data = useMemo(() => createSessionData(rpc), [rpc]);
  useSessionDataLifetime(data, true);
  useRealtime("tasks:changed", (payload) => {
    const event = payload as { taskId?: unknown; changeId?: unknown } | null;
    if (typeof event?.taskId === "string") {
      data.previews.invalidateTask(
        event.taskId,
        typeof event.changeId === "string" ? event.changeId : undefined,
      );
    } else {
      data.previews.invalidate();
    }
  });
  useRealtime("projects:changed", () => {
    data.invalidateInventories();
    data.previews.invalidate();
  });
  useEffect(() => {
    let generation = readTasksRefreshGeneration();
    return subscribeTasksRefresh(() => {
      const next = readTasksRefreshGeneration();
      if (next === generation) {
        return;
      }
      generation = next;
      data.previews.invalidate();
      data.invalidateInventories();
    });
  }, [data]);
  return <TaskDataContext.Provider value={data}>{children}</TaskDataContext.Provider>;
};

/** Inventories also work outside the task session, without crossing RPC bindings. */
const useSessionData = function useSessionData() {
  const shared = useContext(TaskDataContext);
  const rpc = useRpc<TasksRpcContract>();
  const local = useMemo(() => shared ?? createSessionData(rpc), [shared, rpc]);
  useRealtime("projects:changed", () => {
    if (!shared) {
      local.invalidateInventories();
    }
  });
  useSessionDataLifetime(local, shared === null);
  return local;
};
const useRefreshRead = function useRefreshRead(
  load: () => Promise<void>,
  state: { isLoading: boolean },
) {
  const { generation, beginGenerationWork, endGenerationWork } = useTasksRefresh();
  const previous = useRef(generation);
  useEffect(() => {
    const changed = previous.current !== generation;
    previous.current = generation;
    if (changed) {
      beginGenerationWork();
    }
    let ended = false;
    const finish = () => {
      if (changed && !ended) {
        ended = true;
        endGenerationWork();
      }
    };
    void load().finally(finish);
    return finish;
  }, [load, generation, beginGenerationWork, endGenerationWork]);
  // Invalidation can replace a cold request while isLoading remains true.
  // Snapshot identity, not a boolean edge, signals its new generation.
  useEffect(() => {
    if (state.isLoading) {
      void load();
    }
  }, [load, state]);
};
const useInventory = function useInventory<T>(
  resource: Pick<
    ReturnType<typeof createTaskInventory<T>>,
    "read" | "subscribe" | "load" | "invalidate"
  >,
) {
  const state = useSyncExternalStore(resource.subscribe, resource.read);
  useRefreshRead(resource.load, state);
  const refresh = useCallback(() => {
    resource.invalidate();
    void resource.load();
  }, [resource]);
  return { data: state.data, error: state.error, isLoading: state.isLoading, refresh };
};
export const useSessionProjects = function useSessionProjects() {
  const resource = useSessionData().projects;
  return {
    ...useInventory(resource),
    readRevision: resource.readRevision,
    revision: resource.readRevision(),
  };
};
const createLabelGroup = function createLabelGroup(
  data: ReturnType<typeof createSessionData>,
  projectIds: readonly string[],
) {
  const resources = projectIds.map((id) => data.labels(id));
  let last = resources.map((resource) => resource.read());
  const combine = () => ({
    current: last.every((state) => state.current),
    data: last.every((state) => state.data !== undefined)
      ? last.flatMap((state) => state.data ?? [])
      : undefined,
    error: last.find((state) => state.error)?.error ?? null,
    isLoading: last.some((state) => state.isLoading),
  });
  let snapshot = combine();
  return {
    invalidate: () => {
      for (const resource of resources) {
        resource.invalidate();
      }
    },
    load: async () => {
      await Promise.all(resources.map((resource) => resource.load()));
    },
    read() {
      const next = resources.map((resource) => resource.read());
      if (next.some((state, index) => state !== last[index])) {
        last = next;
        snapshot = combine();
      }
      return snapshot;
    },
    subscribe(listener: () => void) {
      const releases = resources.map((resource) => resource.subscribe(listener));
      return () => {
        for (const release of releases) {
          release();
        }
      };
    },
  };
};

export const useSessionLabelsForProjects = function useSessionLabelsForProjects(
  projectIds: readonly string[],
) {
  const data = useSessionData();
  const ids = JSON.stringify(projectIds);
  const group = useMemo(() => createLabelGroup(data, JSON.parse(ids) as string[]), [data, ids]);
  return useInventory(group);
};
export const useSessionPresets = function useSessionPresets() {
  return useInventory(useSessionData().presets);
};
export const useSessionLabels = function useSessionLabels(projectId: string) {
  return useInventory(useSessionData().labels(projectId));
};
export const useTaskPreviews = function useTaskPreviews() {
  const data = useContext(TaskDataContext);
  if (!data) {
    throw new Error("Task previews require a Tasks session");
  }
  return data.previews;
};
/** Speculation follows accepted selection and the list's rendered order only. */
export const useAdjacentTaskPreviews = function useAdjacentTaskPreviews(
  selectedKey: string | null,
  { keys, settled }: { keys: readonly string[]; settled: boolean },
) {
  const previews = useTaskPreviews();
  const key = selectedKey ?? "";
  const subscribe = useCallback(
    (listener: () => void) => previews.subscribe(key, listener),
    [previews, key],
  );
  const read = useCallback(() => previews.read(key), [previews, key]);
  const selected = useSyncExternalStore(subscribe, read);
  useEffect(() => {
    const index = selectedKey === null ? -1 : keys.indexOf(selectedKey);
    const adjacent =
      settled && index >= 0 && selected.current && selected.data
        ? [keys[index - 1], keys[index + 1]].filter(
            (candidateKey): candidateKey is string => candidateKey !== undefined,
          )
        : [];
    previews.warm(adjacent);
    return () => previews.warm([]);
  }, [previews, selectedKey, keys, settled, selected]);
};

export const useTaskPreview = function useTaskPreview(rawKey: string) {
  const previews = useTaskPreviews();
  const key = normalizeTaskKey(rawKey);
  const load = useCallback(() => previews.load(key), [previews, key]);
  const subscribe = useCallback(
    (listener: () => void) => previews.subscribe(key, listener),
    [previews, key],
  );
  const read = useCallback(() => previews.read(key), [previews, key]);
  const state = useSyncExternalStore(subscribe, read);
  useRefreshRead(load, state);
  const refresh = useCallback(() => {
    previews.invalidate(key);
    void previews.load(key);
  }, [previews, key]);
  return { ...state, refresh };
};
