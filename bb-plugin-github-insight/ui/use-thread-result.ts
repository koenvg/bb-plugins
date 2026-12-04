import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

export type LoadMode = "load" | "refresh";

interface ErrorResult {
  kind: "error";
  message: string;
}

export interface ThreadResultState<R> {
  result: R | ErrorResult | null;
  refreshing: boolean;
  generation: number;
  revalidating: boolean;
  reload: () => void;
  refresh: () => Promise<R | ErrorResult | null>;
  patch: (change: (result: R | ErrorResult) => R | ErrorResult) => void;
}

type FetchResult<R> = (threadId: string, mode: LoadMode) => Promise<R>;

interface RequestSnapshot<R> {
  loaded: { threadId: string; result: R | ErrorResult } | null;
  loadingThreadId: string | null;
  refreshingThreadId: string | null;
  generation: number;
}

const createThreadRequests = function createThreadRequests<R>() {
  let state: RequestSnapshot<R> = {
    generation: 0,
    loaded: null,
    loadingThreadId: null,
    refreshingThreadId: null,
  };
  const listeners = new Set<() => void>();
  let latestRequest = 0;
  let refreshOwner: { threadId: string; reloadRequested: boolean } | null = null;
  const publish = (patch: Partial<RequestSnapshot<R>>) => {
    state = { ...state, ...patch };
    for (const notify of listeners) {
      notify();
    }
  };

  const load = async function load(threadId: string, fetch: FetchResult<R>, mode: LoadMode) {
    latestRequest += 1;
    const request = latestRequest;
    if (mode === "load" && state.loadingThreadId !== threadId) {
      publish({ generation: request, loadingThreadId: threadId });
    } else if (mode === "refresh" && state.refreshingThreadId !== threadId) {
      publish({ generation: request, refreshingThreadId: threadId });
    }
    const result = await fetch(threadId, mode).catch((error: unknown): ErrorResult => ({
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    }));
    if (request !== latestRequest) {
      return null;
    }
    publish({
      generation: request,
      loaded: { result, threadId },
      loadingThreadId: state.loadingThreadId === threadId ? null : state.loadingThreadId,
    });
    return result;
  };

  return {
    getSnapshot: () => state,
    patch(threadId: string, change: (result: R | ErrorResult) => R | ErrorResult) {
      if (state.loaded?.threadId === threadId) {
        publish({ loaded: { result: change(state.loaded.result), threadId } });
      }
    },
    refresh(threadId: string, fetch: FetchResult<R>) {
      const owner = { reloadRequested: false, threadId };
      refreshOwner = owner;
      const finish = () => {
        if (refreshOwner !== owner) {
          return false;
        }
        refreshOwner = null;
        if (state.refreshingThreadId === threadId) {
          publish({ refreshingThreadId: null });
        }
        return true;
      };
      const { promise, resolve, reject } = Promise.withResolvers<R | ErrorResult | null>();
      const settleNext = async function settleNext(mode: LoadMode): Promise<void> {
        let result: R | ErrorResult | null;
        try {
          result = await load(threadId, fetch, mode);
        } catch (error) {
          finish();
          reject(error);
          return;
        }
        if (result !== null && refreshOwner === owner && owner.reloadRequested) {
          owner.reloadRequested = false;
          void settleNext("load").catch(reject);
          return;
        }
        resolve(finish() ? result : null);
      };
      void settleNext("refresh").catch(reject);
      return promise;
    },
    reload(threadId: string, fetch: FetchResult<R>) {
      if (refreshOwner?.threadId === threadId) {
        refreshOwner.reloadRequested = true;
      } else {
        void load(threadId, fetch, "load");
      }
    },
    start(threadId: string, fetch: FetchResult<R>) {
      if (state.refreshingThreadId !== null) {
        publish({ refreshingThreadId: null });
      }
      void load(threadId, fetch, "load");
      return () => {
        latestRequest += 1;
        refreshOwner = null;
      };
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
  };
};

export const useThreadResult = function useThreadResult<R>(
  threadId: string,
  fetch: FetchResult<R>,
  snapshot?: (threadId: string) => R | null,
): ThreadResultState<R> {
  const requests = useMemo(() => createThreadRequests<R>(), []);
  const state = useSyncExternalStore(requests.subscribe, requests.getSnapshot);
  useEffect(() => requests.start(threadId, fetch), [requests, threadId, fetch]);

  const reload = useCallback(() => requests.reload(threadId, fetch), [requests, threadId, fetch]);
  const refresh = useCallback(() => requests.refresh(threadId, fetch), [requests, threadId, fetch]);
  const patch = useCallback(
    (change: (result: R | ErrorResult) => R | ErrorResult) => requests.patch(threadId, change),
    [requests, threadId],
  );
  const result =
    state.loaded?.threadId === threadId ? state.loaded.result : (snapshot?.(threadId) ?? null);
  return {
    generation: state.generation,
    patch,
    refresh,
    refreshing: state.refreshingThreadId === threadId,
    reload,
    result,
    revalidating: state.loadingThreadId === threadId && result !== null,
  };
};
