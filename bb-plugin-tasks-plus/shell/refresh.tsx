import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";

export interface TasksRefreshState {
  generation: number;
  isRefreshing: boolean;
  refresh: () => void;
  beginGenerationWork: () => void;
  endGenerationWork: () => void;
}

let sharedSnapshot: SharedRefreshSnapshot = {
  generation: 0,
  isRefreshing: false,
};

/** Session readers use this clock at response publication, not only after a render. */
export const readTasksRefreshGeneration = () => sharedSnapshot.generation;
const refreshListeners = new Set<() => void>();

export const subscribeTasksRefresh = function subscribeTasksRefresh(listener: () => void) {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
};

const TasksRefreshContext = createContext<TasksRefreshState | null>(null);

interface SharedRefreshSnapshot {
  generation: number;
  isRefreshing: boolean;
}
let pendingGenerationWork = 0;
const connectionStates = new Map<symbol, string>();
let aggregateConnectionState: string | null = null;
let hasEstablishedConnection = false;

const emitRefreshChange = function emitRefreshChange() {
  for (const listener of refreshListeners) {
    listener();
  }
};

const updateSharedSnapshot = function updateSharedSnapshot(next: SharedRefreshSnapshot) {
  if (
    next.generation === sharedSnapshot.generation &&
    next.isRefreshing === sharedSnapshot.isRefreshing
  ) {
    return;
  }
  sharedSnapshot = next;
  emitRefreshChange();
};

const beginGenerationWork = function beginGenerationWork() {
  pendingGenerationWork += 1;
  updateSharedSnapshot({ ...sharedSnapshot, isRefreshing: true });
};

const endGenerationWork = function endGenerationWork() {
  pendingGenerationWork = Math.max(0, pendingGenerationWork - 1);
  if (pendingGenerationWork === 0) {
    updateSharedSnapshot({ ...sharedSnapshot, isRefreshing: false });
  }
};

const requestRefresh = function requestRefresh() {
  if (sharedSnapshot.isRefreshing) {
    return;
  }
  const generation = sharedSnapshot.generation + 1;
  updateSharedSnapshot({ generation, isRefreshing: true });
  queueMicrotask(() => {
    if (sharedSnapshot.generation === generation && pendingGenerationWork === 0) {
      updateSharedSnapshot({ ...sharedSnapshot, isRefreshing: false });
    }
  });
};

const aggregateConnection = function aggregateConnection(): string | null {
  const states = [...connectionStates.values()];
  if (states.length === 0) {
    return null;
  }
  if (states.every((state) => state === "connected")) {
    return "connected";
  }
  if (states.some((state) => state === "reconnecting")) {
    return "reconnecting";
  }
  return "connecting";
};

const updateConnectionState = function updateConnectionState(
  registrationId: symbol,
  state: string,
) {
  const wasUninitialized = aggregateConnectionState === null;
  connectionStates.set(registrationId, state);
  const next = aggregateConnection();
  const previous = aggregateConnectionState;
  aggregateConnectionState = next;
  if (wasUninitialized) {
    hasEstablishedConnection = state !== "connecting";
    return;
  }
  if (next === "reconnecting") {
    hasEstablishedConnection = true;
  }
  if (next === "connected" && previous !== "connected") {
    if (hasEstablishedConnection) {
      requestRefresh();
    }
    hasEstablishedConnection = true;
  }
};

const removeConnectionState = function removeConnectionState(registrationId: symbol) {
  connectionStates.delete(registrationId);
  aggregateConnectionState = aggregateConnection();
  if (aggregateConnectionState === null) {
    hasEstablishedConnection = false;
    pendingGenerationWork = 0;
    sharedSnapshot = { generation: 0, isRefreshing: false };
  }
};

export const useTasksRefreshSource = function useTasksRefreshSource(): TasksRefreshState {
  const connectionState = useRealtimeConnectionState();
  const registrationId = useMemo(() => Symbol("tasks-refresh-provider"), []);
  const snapshot = useSyncExternalStore(
    useCallback((listener) => {
      refreshListeners.add(listener);
      return () => refreshListeners.delete(listener);
    }, []),
    () => sharedSnapshot,
    () => sharedSnapshot,
  );

  useEffect(() => {
    updateConnectionState(registrationId, connectionState);
  }, [connectionState, registrationId]);
  useEffect(() => () => removeConnectionState(registrationId), [registrationId]);

  return useMemo(
    () => ({
      beginGenerationWork,
      endGenerationWork,
      generation: snapshot.generation,
      isRefreshing: snapshot.isRefreshing,
      refresh: requestRefresh,
    }),
    [snapshot],
  );
};

export const TasksRefreshProvider = ({ children }: { children: ReactNode }) => {
  const value = useTasksRefreshSource();
  return <TasksRefreshContext.Provider value={value}>{children}</TasksRefreshContext.Provider>;
};

export const useTasksRefresh = function useTasksRefresh(): TasksRefreshState {
  const state = useContext(TasksRefreshContext);
  if (state === null) {
    throw new Error("useTasksRefresh must be used within TasksRefreshProvider");
  }
  return state;
};
