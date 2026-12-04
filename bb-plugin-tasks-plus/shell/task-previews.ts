import type { SingleTask } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";

export const TASK_PREVIEW_ENTRIES = 32;
export const TASK_PREVIEW_BYTES = 2 * 1024 * 1024;
export const TASK_PREVIEW_SPECULATION = 2;
export const normalizeTaskKey = (key: string) => key.trim().toUpperCase();

export interface TaskPreviewSnapshot {
  data: SingleTask | null | undefined;
  error: string | null;
  isLoading: boolean;
  /** Only a response from the current invalidation generation can prove absence. */
  current: boolean;
}
const empty: TaskPreviewSnapshot = {
  current: false,
  data: undefined,
  error: null,
  isLoading: true,
};
interface Entry {
  snapshot: TaskPreviewSnapshot;
  bytes: number;
}
const settled = function settled(): void {
  // Explicit void completion for promise chains.
};

interface Request {
  promise: Promise<void>;
  epoch: number;
}

/** One RPC binding and mounted session. Editors and drafts never enter this store. */
export const createTaskPreviews = function createTaskPreviews(
  fetchTask: (key: string) => Promise<SingleTask | null>,
  readEpoch: () => number = () => 0,
) {
  const retained = new Map<string, Entry>();
  const active = new Map<string, TaskPreviewSnapshot>();
  const listeners = new Map<string, Set<() => void>>();
  const requests = new Map<string, Request>();
  const invalidatedChanges = new Map<string, Set<string>>();
  // Issued transports keep their slots even if invalidation revokes publication.
  const speculative = new Set<Request>();
  let queued: string[] = [];
  let epoch = readEpoch();
  let bytes = 0;
  let disposed = false;

  const drop = function drop(key: string) {
    const entry = retained.get(key);
    if (!entry) {
      return;
    }
    bytes -= entry.bytes;
    retained.delete(key);
  };
  const notify = function notify(key: string) {
    for (const listener of listeners.get(key) ?? []) {
      listener();
    }
  };
  const publish = function publish(key: string, snapshot: TaskPreviewSnapshot) {
    if (listeners.has(key)) {
      active.set(key, snapshot);
    }
    drop(key);
    if (snapshot.data) {
      const size = new TextEncoder().encode(JSON.stringify(snapshot.data)).byteLength;
      if (size <= TASK_PREVIEW_BYTES) {
        retained.set(key, { bytes: size, snapshot });
        bytes += size;
        for (;;) {
          if (retained.size <= TASK_PREVIEW_ENTRIES && bytes <= TASK_PREVIEW_BYTES) {
            break;
          }
          // Prefer unselected entries. Active query data can outlive retention,
          // but must not make the retained-data budget grow.
          const victim =
            [...retained.keys()].find((candidate) => !listeners.has(candidate)) ??
            retained.keys().next().value;
          if (victim === undefined) {
            break;
          }
          drop(victim);
        }
      }
    }
    notify(key);
  };
  const invalidateKeys = function invalidateKeys(
    keys: Iterable<string>,
    emit = true,
    changeId?: string,
  ) {
    let invalidated = changeId ? invalidatedChanges.get(changeId) : undefined;
    if (changeId && !invalidated) {
      invalidated = new Set();
      invalidatedChanges.set(changeId, invalidated);
      // Eviction permits an extra read for an unusually late duplicate, never stale reuse.
      if (invalidatedChanges.size > TASK_PREVIEW_ENTRIES) {
        const oldest = invalidatedChanges.keys().next();
        if (!oldest.done) {
          invalidatedChanges.delete(oldest.value);
        }
      }
    }
    queued = [];
    for (const key of keys) {
      if (invalidated?.has(key)) {
        continue;
      }
      invalidated?.add(key);
      // Revoke publication rights, not transport cancellation.
      requests.delete(key);
      const previous = active.get(key) ?? retained.get(key)?.snapshot ?? empty;
      const snapshot = { ...previous, current: false, error: null, isLoading: true };
      if (listeners.has(key)) {
        active.set(key, snapshot);
      }
      const entry = retained.get(key);
      if (entry) {
        entry.snapshot = snapshot;
      }
      if (emit) {
        notify(key);
      }
    }
  };
  const allKeys = function allKeys() {
    return new Set([...retained.keys(), ...active.keys(), ...requests.keys()]);
  };
  const synchronize = function synchronize() {
    const next = readEpoch();
    if (epoch === next) {
      return;
    }
    epoch = next;
    // External generations also guard reuse when no subscriber has rendered yet.
    invalidateKeys(allKeys(), false);
  };
  const read = function read(key: string): TaskPreviewSnapshot {
    if (disposed) {
      return empty;
    }
    synchronize();
    const normalizedKey = normalizeTaskKey(key);
    return active.get(normalizedKey) ?? retained.get(normalizedKey)?.snapshot ?? empty;
  };
  const invalidate = function invalidate(key?: string, changeId?: string) {
    if (disposed) {
      return;
    }
    synchronize();
    invalidateKeys(key === undefined ? allKeys() : [normalizeTaskKey(key)], true, changeId);
  };
  const invalidateTask = function invalidateTask(taskId: string, changeId?: string) {
    if (disposed) {
      return;
    }
    synchronize();
    const keys = [...allKeys()].filter((key) => {
      const data = active.get(key)?.data ?? retained.get(key)?.snapshot.data;
      // Revalidation can discover new links not present in the old snapshot.
      return (
        requests.has(key) ||
        data === null ||
        data === undefined ||
        data.id === taskId ||
        data.blockedBy?.some((task) => task.id === taskId) ||
        data.blocks?.some((task) => task.id === taskId)
      );
    });
    invalidateKeys(keys, true, changeId);
  };
  const scheduler = {
    load(rawKey: string, speculate = false): Promise<void> {
      if (disposed) {
        return Promise.resolve();
      }
      synchronize();
      const key = normalizeTaskKey(rawKey);
      const snapshot = read(key);
      if (snapshot.current) {
        const entry = retained.get(key);
        if (entry) {
          retained.delete(key);
          retained.set(key, entry);
        }
        return Promise.resolve();
      }
      const existing = requests.get(key);
      if (existing) {
        return existing.promise;
      }
      const request: Request = { epoch, promise: Promise.resolve() };
      requests.set(key, request);
      if (speculate) {
        speculative.add(request);
      }
      // Do not reserialize retained descriptions on request start.
      const loading = { ...snapshot, current: false, error: null, isLoading: true };
      if (listeners.has(key)) {
        active.set(key, loading);
      }
      const canPublish = () =>
        !disposed && requests.get(key) === request && readEpoch() === request.epoch;
      request.promise = Promise.resolve()
        .then(() => (canPublish() ? fetchTask(key) : null))
        .then((data) => {
          if (!canPublish()) {
            return settled();
          }
          // A transport result with the wrong key is not usable matching data.
          if (data && normalizeTaskKey(data.key) !== key) {
            throw new Error(`Task lookup did not match ${key}`);
          }
          publish(key, { current: true, data, error: null, isLoading: false });
          return settled();
        })
        .catch((previewError: unknown) => {
          if (canPublish()) {
            publish(key, {
              ...snapshot,
              current: false,
              error: errorMessage(previewError),
              isLoading: false,
            });
          }
          return settled();
        })
        .finally(() => {
          if (requests.get(key) === request) {
            requests.delete(key);
          }
          speculative.delete(request);
          scheduler.pump();
        });
      notify(key);
      return request.promise;
    },
    pump(): void {
      if (disposed) {
        return;
      }
      synchronize();
      while (queued.length && speculative.size < TASK_PREVIEW_SPECULATION) {
        const key = queued.shift();
        if (key === undefined) {
          break;
        }
        // Already-issued foreground reads are shared without consuming a new slot.
        if (!requests.has(key) && !read(key).current) {
          void scheduler.load(key, true);
        }
      }
    },
  };
  const warm = function warm(keys: readonly string[]) {
    if (disposed) {
      return;
    }
    synchronize();
    queued = [...new Set(keys.map(normalizeTaskKey).filter(Boolean))].slice(
      0,
      TASK_PREVIEW_SPECULATION,
    );
    scheduler.pump();
  };
  return {
    dispose() {
      disposed = true;
      queued = [];
      retained.clear();
      active.clear();
      requests.clear();
      invalidatedChanges.clear();
      speculative.clear();
      listeners.clear();
      bytes = 0;
    },
    invalidate,
    /** Revoke reuse during a write without triggering a second route barrier
     * before the originating edit session has finished its save drain. */
    invalidateReuse(rawKey: string, changeId?: string) {
      if (disposed) {
        return;
      }
      queued = [];
      const key = normalizeTaskKey(rawKey);
      if (changeId && invalidatedChanges.get(changeId)?.has(key)) {
        return;
      }
      drop(key);
      requests.delete(key);
    },
    invalidateTask,
    load: (key: string) => scheduler.load(key),
    read,
    retention: () => ({ bytes, entries: retained.size }),
    subscribe(rawKey: string, listener: () => void) {
      if (disposed) {
        return () => {
          // Preview store already disposed.
        };
      }
      const key = normalizeTaskKey(rawKey);
      const callbacks = listeners.get(key) ?? new Set<() => void>();
      callbacks.add(listener);
      listeners.set(key, callbacks);
      if (!active.has(key)) {
        active.set(key, retained.get(key)?.snapshot ?? empty);
      }
      return () => {
        callbacks.delete(listener);
        if (callbacks.size === 0) {
          listeners.delete(key);
          active.delete(key);
        }
      };
    },
    warm,
  };
};

export type TaskPreviews = ReturnType<typeof createTaskPreviews>;
