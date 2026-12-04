import { errorMessage } from "../shared/errors.js";

const settled = function settled(): void {
  // Explicit void completion for promise chains.
};

export interface InventorySnapshot<T> {
  data: T | undefined;
  error: string | null;
  isLoading: boolean;
  current: boolean;
}
/** Current project, label or preset inventory only. Never thread/PR lifecycle data. */
export const createTaskInventory = function createTaskInventory<T>(
  fetch: () => Promise<T>,
  readEpoch: () => number,
  initial?: T,
  onCurrent?: (data: T) => void,
) {
  let epoch = readEpoch();
  let snapshot: InventorySnapshot<T> = {
    current: false,
    data: initial,
    error: null,
    isLoading: true,
  };
  let pending: Promise<void> | undefined;
  let revision = 0;
  let disposed = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const invalidate = function invalidate(emit = true) {
    if (disposed) {
      return;
    }
    epoch = readEpoch();
    revision += 1;
    pending = undefined;
    snapshot = { ...snapshot, current: false, error: null, isLoading: true };
    if (emit) {
      notify();
    }
  };
  const read = function read() {
    if (epoch !== readEpoch()) {
      invalidate(false);
    }
    return snapshot;
  };
  const load = function load(): Promise<void> {
    read();
    if (disposed || snapshot.current) {
      return Promise.resolve();
    }
    if (pending) {
      return pending;
    }
    revision += 1;
    const token = revision;
    const requestEpoch = epoch;
    const canPublish = () => !disposed && token === revision && requestEpoch === readEpoch();
    snapshot = { ...snapshot, error: null, isLoading: true };
    pending = Promise.resolve()
      .then(fetch)
      .then(
        (data) => {
          if (canPublish()) {
            onCurrent?.(data);
            snapshot = { current: true, data, error: null, isLoading: false };
            notify();
          }
          return settled();
        },
        (inventoryError: unknown) => {
          if (canPublish()) {
            snapshot = {
              ...snapshot,
              current: false,
              error: errorMessage(inventoryError),
              isLoading: false,
            };
            notify();
          }
          return settled();
        },
      )
      .finally(() => {
        if (token === revision) {
          pending = undefined;
        }
      });
    notify();
    return pending;
  };
  return {
    dispose() {
      disposed = true;
      revision += 1;
      pending = undefined;
      listeners.clear();
      snapshot = { current: false, data: undefined, error: null, isLoading: true };
    },
    invalidate,
    load,
    read,
    // Identify reads at their owner, including ones started before React renders.
    readRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
