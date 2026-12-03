import type Database from "better-sqlite3";
import type { TaskThread, TaskThreadLiveStatus } from "./types";

export const TERMINAL_TASK_THREAD_STATUSES = new Set<TaskThreadLiveStatus>(["completed"]);

export const isTerminalTaskThreadStatus = function isTerminalTaskThreadStatus(
  status: TaskThreadLiveStatus,
): boolean {
  return TERMINAL_TASK_THREAD_STATUSES.has(status);
};

interface NonTerminalRow {
  id: string;
  live_status: TaskThreadLiveStatus;
  thread_id: string;
}

export const createTrackedThreadIndex = function createTrackedThreadIndex(db: Database.Database) {
  let nonTerminalByThread: Map<string, Map<string, TaskThreadLiveStatus>> | null = null;
  const nonTerminalRowToThread = new Map<string, string>();

  const invalidate = function invalidate(): void {
    nonTerminalByThread = null;
    nonTerminalRowToThread.clear();
  };

  const setRow = function setRow(row: Pick<TaskThread, "id" | "liveStatus" | "threadId">): void {
    if (nonTerminalByThread === null) {
      return;
    }
    if (isTerminalTaskThreadStatus(row.liveStatus)) {
      const existingRows = nonTerminalByThread.get(row.threadId);
      existingRows?.delete(row.id);
      if (existingRows?.size === 0) {
        nonTerminalByThread.delete(row.threadId);
      }
      nonTerminalRowToThread.delete(row.id);
      return;
    }
    let rows = nonTerminalByThread.get(row.threadId);
    if (!rows) {
      rows = new Map<string, TaskThreadLiveStatus>();
      nonTerminalByThread.set(row.threadId, rows);
    }
    rows.set(row.id, row.liveStatus);
    nonTerminalRowToThread.set(row.id, row.threadId);
  };

  const removeRow = function removeRow(id: string): void {
    if (nonTerminalByThread === null) {
      return;
    }
    const threadId = nonTerminalRowToThread.get(id);
    if (threadId === undefined) {
      return;
    }
    const rows = nonTerminalByThread.get(threadId);
    rows?.delete(id);
    if (rows?.size === 0) {
      nonTerminalByThread.delete(threadId);
    }
    nonTerminalRowToThread.delete(id);
  };

  const populate = function populate(
    rows: readonly Pick<TaskThread, "id" | "liveStatus" | "threadId">[],
  ): Map<string, Map<string, TaskThreadLiveStatus>> {
    nonTerminalByThread = new Map();
    nonTerminalRowToThread.clear();
    for (const row of rows) {
      setRow(row);
    }
    return nonTerminalByThread;
  };

  const read = function read(): Map<string, Map<string, TaskThreadLiveStatus>> {
    if (nonTerminalByThread !== null) {
      return nonTerminalByThread;
    }
    const rows = db
      .prepare<[], NonTerminalRow>(
        `
        SELECT id, thread_id, live_status
        FROM task_threads
        WHERE live_status != 'completed'
      `,
      )
      .all();
    return populate(
      rows.map((row) => ({
        id: row.id,
        liveStatus: row.live_status,
        threadId: row.thread_id,
      })),
    );
  };

  const hasAny = function hasAny(): boolean {
    return read().size > 0;
  };

  const hasPendingTransition = function hasPendingTransition(
    threadId: string,
    liveStatus: TaskThreadLiveStatus,
  ): boolean {
    const rows = read().get(threadId);
    if (!rows) {
      return false;
    }
    for (const current of rows.values()) {
      if (current !== liveStatus) {
        return true;
      }
    }
    return false;
  };

  return {
    hasAny,
    hasPendingTransition,
    invalidate,
    populate,
    removeRow,
    setRow,
  };
};
