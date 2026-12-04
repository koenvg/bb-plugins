const MAX_THREADS = 20;
const all = new Set<Map<string, unknown>>();

export const createThreadSnapshots = function createThreadSnapshots<T>() {
  const snapshots = new Map<string, T>();
  all.add(snapshots);
  return {
    get: (threadId: string): T | null => snapshots.get(threadId) ?? null,
    remember(threadId: string, value: T): void {
      snapshots.delete(threadId);
      snapshots.set(threadId, value);
      for (const oldest of snapshots.keys()) {
        if (snapshots.size <= MAX_THREADS) {
          break;
        }
        snapshots.delete(oldest);
      }
    },
  };
};

export const forgetPrViews = function forgetPrViews(): void {
  for (const snapshots of all) {
    snapshots.clear();
  }
};
