import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  RecordThreadInheritanceInput,
  ThreadInheritanceOutcome,
  ThreadInheritanceRecord,
} from "./types";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

interface ThreadInheritanceRow {
  thread_id: string;
  source_thread_id: string | null;
  outcome: ThreadInheritanceOutcome;
  processed_at: string;
}

const threadInheritanceFromRow = function threadInheritanceFromRow(
  row: ThreadInheritanceRow,
): ThreadInheritanceRecord {
  return {
    outcome: row.outcome,
    processedAt: row.processed_at,
    sourceThreadId: row.source_thread_id,
    threadId: row.thread_id,
  };
};

export const createThreadInheritanceStore = function createThreadInheritanceStore(
  db: PluginDatabase,
  deps: { nowIso: () => string; validateThreadId: (value: string) => string },
) {
  const getThreadInheritance = function getThreadInheritance(
    threadId: string,
  ): ThreadInheritanceRecord | undefined {
    const row = db
      .prepare<[string], ThreadInheritanceRow>(
        "SELECT * FROM task_thread_inheritance WHERE thread_id = ?",
      )
      .get(deps.validateThreadId(threadId));
    return row ? threadInheritanceFromRow(row) : undefined;
  };

  const recordThreadInheritance = function recordThreadInheritance(
    input: RecordThreadInheritanceInput,
  ): boolean {
    const threadId = deps.validateThreadId(input.threadId);
    const sourceThreadId =
      input.sourceThreadId === null ? null : deps.validateThreadId(input.sourceThreadId);
    return (
      db
        .prepare<[string, string | null, ThreadInheritanceOutcome, string]>(
          `
            INSERT OR IGNORE INTO task_thread_inheritance (
              thread_id, source_thread_id, outcome, processed_at
            ) VALUES (?, ?, ?, ?)
          `,
        )
        .run(threadId, sourceThreadId, input.outcome, deps.nowIso()).changes > 0
    );
  };

  return {
    getThreadInheritance,
    recordThreadInheritance,
  };
};
