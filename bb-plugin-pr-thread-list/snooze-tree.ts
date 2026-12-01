import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface SnoozeThread {
  id: string;
  parentThreadId: string | null;
  isArchived: boolean;
  isHidden: boolean;
}

type ServerThread = Pick<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number],
  "id" | "parentThreadId" | "archivedAt" | "visibility"
>;

export const snoozeThreadFromServer = (row: ServerThread): SnoozeThread => ({
  id: row.id,
  isArchived: row.archivedAt !== null,
  isHidden: row.visibility === "hidden",
  parentThreadId: row.parentThreadId,
});

/** Fetch both lifecycles: excluded parents can still connect active descendants. */
export const listSnoozeThreads = async function listSnoozeThreads(threads: {
  list: (args: {
    archived: boolean;
    includeHidden: boolean;
    limit: number;
    offset: number;
  }) => Promise<readonly ServerThread[]>;
}): Promise<SnoozeThread[]> {
  const rows = new Map<string, SnoozeThread>();
  await Array.fromAsync([false, true], async (archived) => {
    const pages = async function* pages() {
      for (let offset = 0; ; offset += 100) {
        yield threads.list({ archived, includeHidden: true, limit: 100, offset });
      }
    };
    for await (const page of pages()) {
      for (const row of page) {
        rows.set(row.id, snoozeThreadFromServer(row));
      }
      if (page.length < 100) {
        break;
      }
    }
  });
  return [...rows.values()];
};

/** Captured membership, independent of sidebar grouping, collapse, and projects. */
export const subtreeMembers = function subtreeMembers<T extends SnoozeThread>(
  threads: readonly T[],
  selectedId: string,
): T[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const children = new Map<string, string[]>();
  for (const thread of threads) {
    if (thread.parentThreadId === null) {
      continue;
    }
    const ids = children.get(thread.parentThreadId) ?? [];
    ids.push(thread.id);
    children.set(thread.parentThreadId, ids);
  }
  const pending = [selectedId];
  const visited = new Set<string>();
  const members: T[] = [];
  while (pending.length) {
    const id = pending.pop();
    if (id === undefined) {
      break;
    }
    if (visited.has(id)) {
      continue;
    }
    visited.add(id);
    const thread = byId.get(id);
    if (!thread) {
      continue;
    }
    if (!thread.isArchived && !thread.isHidden) {
      members.push(thread);
    }
    pending.push(...(children.get(id) ?? []));
  }
  return members;
};
