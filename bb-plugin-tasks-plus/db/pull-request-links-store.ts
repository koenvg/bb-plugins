import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  TaskPullRequestLink,
  ThreadPullRequestLinks,
  UpsertTaskPullRequestLinkInput,
} from "./types";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

interface TaskPullRequestRow {
  id: string;
  task_id: string;
  url: string;
  owner: string;
  repo: string;
  number: number;
  thread_id: string | null;
  created_at: string;
}

interface TaskPullRequestWithThreadRow extends TaskPullRequestRow {
  attached_thread_id: string;
}

const taskPullRequestLinkFromRow = function taskPullRequestLinkFromRow(
  row: TaskPullRequestRow,
): TaskPullRequestLink {
  return {
    createdAt: row.created_at,
    id: row.id,
    number: row.number,
    owner: row.owner,
    repo: row.repo,
    taskId: row.task_id,
    threadId: row.thread_id,
    url: row.url,
  };
};

export const createPullRequestLinksStore = function createPullRequestLinksStore(
  db: PluginDatabase,
  deps: {
    createOrValidateUlid: (id?: string) => string;
    nowIso: () => string;
    requireNonEmpty: (value: string, label: string) => string;
    requireTask: (taskId: string) => unknown;
    validateThreadId: (value: string) => string;
  },
) {
  const getTaskPullRequestLinkByUrl = function getTaskPullRequestLinkByUrl(
    taskId: string,
    url: string,
  ): TaskPullRequestLink | undefined {
    const row = db
      .prepare<[string, string], TaskPullRequestRow>(
        "SELECT * FROM task_pull_requests WHERE task_id = ? AND url = ?",
      )
      .get(taskId, url);
    return row ? taskPullRequestLinkFromRow(row) : undefined;
  };

  const upsertTaskPullRequestLink = function upsertTaskPullRequestLink(
    input: UpsertTaskPullRequestLinkInput,
  ): TaskPullRequestLink {
    deps.requireTask(input.taskId);
    const id = deps.createOrValidateUlid(input.id);
    const url = deps.requireNonEmpty(input.url, "Pull request URL");
    const owner = deps.requireNonEmpty(input.owner, "Pull request owner");
    const repo = deps.requireNonEmpty(input.repo, "Pull request repo");
    if (!Number.isSafeInteger(input.number) || input.number < 1) {
      throw new Error(`Invalid pull request number: ${input.number}`);
    }
    const threadId =
      input.threadId === undefined || input.threadId === null
        ? null
        : deps.validateThreadId(input.threadId);
    const timestamp = deps.nowIso();
    db.prepare<[string, string, string, string, string, number, string | null, string]>(
      `
        INSERT INTO task_pull_requests (
          id, task_id, url, owner, repo, number, thread_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (task_id, url) DO UPDATE SET
          owner = excluded.owner,
          repo = excluded.repo,
          number = excluded.number,
          thread_id = COALESCE(excluded.thread_id, task_pull_requests.thread_id)
      `,
    ).run(id, input.taskId, url, owner, repo, input.number, threadId, timestamp);
    const saved = getTaskPullRequestLinkByUrl(input.taskId, url);
    if (!saved) {
      throw new Error("Task pull request link upsert failed");
    }
    return saved;
  };

  const deleteTaskPullRequestLink = function deleteTaskPullRequestLink(
    taskId: string,
    url: string,
  ): boolean {
    return (
      db
        .prepare<[string, string]>("DELETE FROM task_pull_requests WHERE task_id = ? AND url = ?")
        .run(taskId, url).changes > 0
    );
  };

  const listTaskPullRequestLinks = function listTaskPullRequestLinks(
    taskId: string,
  ): TaskPullRequestLink[] {
    return db
      .prepare<[string], TaskPullRequestRow>(
        `
          SELECT * FROM task_pull_requests
          WHERE task_id = ?
          ORDER BY created_at DESC, id DESC
        `,
      )
      .all(taskId)
      .map(taskPullRequestLinkFromRow);
  };

  const listTaskPullRequestLinksForTasks = function listTaskPullRequestLinksForTasks(
    taskIds: readonly string[],
  ): Map<string, TaskPullRequestLink[]> {
    const byTask = new Map<string, TaskPullRequestLink[]>();
    const unique = [...new Set(taskIds)];
    for (const taskId of unique) {
      byTask.set(taskId, []);
    }
    for (let offset = 0; offset < unique.length; offset += 500) {
      const chunk = unique.slice(offset, offset + 500);
      if (chunk.length === 0) {
        continue;
      }
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare<string[], TaskPullRequestRow>(
          `
            SELECT * FROM task_pull_requests
            WHERE task_id IN (${placeholders})
            ORDER BY created_at DESC, id DESC
          `,
        )
        .all(...chunk);
      for (const row of rows) {
        byTask.get(row.task_id)?.push(taskPullRequestLinkFromRow(row));
      }
    }
    return byTask;
  };

  const listThreadPullRequestLinks = function listThreadPullRequestLinks(
    threadIds: readonly string[],
  ): Map<string, ThreadPullRequestLinks> {
    const result = new Map<string, ThreadPullRequestLinks>();
    const unique = [...new Set(threadIds)];
    for (const threadId of unique) {
      result.set(threadId, { direct: null, taskFallback: null });
    }
    for (let offset = 0; offset < unique.length; offset += 500) {
      const chunk = unique.slice(offset, offset + 500);
      if (chunk.length === 0) {
        continue;
      }
      const placeholders = chunk.map(() => "?").join(", ");
      const directRows = db
        .prepare<string[], TaskPullRequestRow>(
          `
            SELECT * FROM task_pull_requests
            WHERE thread_id IN (${placeholders})
            ORDER BY created_at DESC, id DESC
          `,
        )
        .all(...chunk);
      for (const row of directRows) {
        if (!row.thread_id) {
          continue;
        }
        const entry = result.get(row.thread_id);
        if (entry && entry.direct === null) {
          entry.direct = taskPullRequestLinkFromRow(row);
        }
      }
      const fallbackRows = db
        .prepare<string[], TaskPullRequestWithThreadRow>(
          `
            SELECT tpr.*, tt.thread_id AS attached_thread_id
            FROM task_pull_requests tpr
            JOIN task_threads tt ON tt.task_id = tpr.task_id
            WHERE tpr.thread_id IS NULL
              AND tt.thread_id IN (${placeholders})
            ORDER BY tpr.created_at DESC, tpr.id DESC
          `,
        )
        .all(...chunk);
      for (const row of fallbackRows) {
        const entry = result.get(row.attached_thread_id);
        if (entry && entry.taskFallback === null) {
          entry.taskFallback = taskPullRequestLinkFromRow(row);
        }
      }
    }
    return result;
  };

  return {
    deleteTaskPullRequestLink,
    getTaskPullRequestLinkByUrl,
    listTaskPullRequestLinks,
    listTaskPullRequestLinksForTasks,
    listThreadPullRequestLinks,
    upsertTaskPullRequestLink,
  };
};
