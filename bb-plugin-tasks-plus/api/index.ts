import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { createTasksStore, TaskDependencyError } from "../db";
import type { Attachment as StoredAttachment, Task as StoredTask, TasksStore } from "../db";
import {
  AttachmentReferencedError,
  deleteAttachmentById,
  removeAttachmentBlobs,
} from "../attachments";
import { tasksRpcContract } from "../shared/contract";
import type {
  Attachment as AttachmentMetadata,
  ProjectsChangedEvent,
  SidebarProjectSummary,
  Task,
  SingleTask,
  TaskPullRequest,
  TasksChangedEvent,
  TasksDomainError,
} from "../shared/contract";
import { calculateTaskDuration } from "../shared/task-duration.js";
import type { Webhooks } from "../webhooks";
import { aggregateTaskStats } from "../shared/task-stats.js";

import { createWorkStatusReader } from "./work-status.js";
import { createPrStatusLookup } from "./pr-status.js";
import type { LookupPullRequestOptions, PrStatusLookup } from "./pr-status.js";
import { lookupExplicitPullRequest, notifyInsightRefreshForThreads } from "./explicit-pr-status.js";
import { parseCanonicalPullRequestUrl } from "./work-status-pr-identity.js";
import { normalizeRichMetadata } from "./work-status-rich.js";

interface TaskLabelIdRow {
  task_id: string;
  label_id: string;
}

interface CountRow {
  count: number;
}

interface PrefixRow {
  found: number;
}

interface SummaryRow {
  project_id: string;
  task_count: number;
  active_agent_count: number;
}

const MAX_THREAD_SEARCH_RESULTS = 10;

export interface TasksApiStore {
  readonly tasks: TasksStore;
  transaction: <T>(operation: () => T) => T;
  taskLabelIds: (taskIds: readonly string[]) => Map<string, string[]>;
  projectTaskCount: (projectId: string) => number;
  projectPrefixExists: (prefix: string, excludingProjectId: string) => boolean;
  openTaskCount: () => number;
  sidebarSummary: () => SidebarProjectSummary[];
}

export const publishTasksChanged = function publishTasksChanged(
  bb: BbPluginApi,
  taskId: string,
  projectId: string,
  changeId?: string,
): void {
  const payload: TasksChangedEvent = { projectId, taskId, ...(changeId ? { changeId } : {}) };
  bb.realtime.publish("tasks:changed", payload);
};

export const createStore = function createStore(bb: BbPluginApi): TasksApiStore {
  const database = bb.storage.database();
  const tasks = createTasksStore(database, {
    onCreatorBackfill(report) {
      if (report.backfilled > 0 || report.skipped.length > 0) {
        bb.log.info(`Creator-thread backfill: ${report.backfilled} tasks updated`);
      }
      for (const skip of report.skipped) {
        bb.log.warn(`Creator-thread backfill skipped ${skip.taskId}: ${skip.reason}`);
      }
    },
    onTasksUnblocked(taskIds) {
      for (const taskId of taskIds) {
        const task = tasks.getTask(taskId);
        if (task) {
          publishTasksChanged(bb, task.id, task.projectId);
        }
      }
    },
  });

  return {
    openTaskCount(): number {
      return (
        database
          .prepare<[], CountRow>(
            `
              SELECT COUNT(*) AS count
              FROM tasks
              WHERE status NOT IN ('done', 'canceled')
            `,
          )
          .get()?.count ?? 0
      );
    },
    projectPrefixExists(prefix: string, excludingProjectId: string): boolean {
      return Boolean(
        database
          .prepare<[string, string], PrefixRow>(
            `
              SELECT 1 AS found FROM projects
              WHERE prefix = ? COLLATE NOCASE AND id <> ?
              LIMIT 1
            `,
          )
          .get(prefix, excludingProjectId),
      );
    },
    projectTaskCount(projectId: string): number {
      return (
        database
          .prepare<[string], CountRow>("SELECT COUNT(*) AS count FROM tasks WHERE project_id = ?")
          .get(projectId)?.count ?? 0
      );
    },
    sidebarSummary(): SidebarProjectSummary[] {
      return database
        .prepare<[], SummaryRow>(
          `
            SELECT
              p.id AS project_id,
              COUNT(DISTINCT CASE
                WHEN t.status NOT IN ('done', 'canceled') THEN t.id
              END) AS task_count,
              COUNT(DISTINCT CASE
                WHEN tt.live_status IN ('starting', 'working') THEN tt.thread_id
              END) AS active_agent_count
            FROM projects p
            LEFT JOIN tasks t
              ON t.project_id = p.id
              AND t.parent_task_id IS NULL
            LEFT JOIN task_threads tt ON tt.task_id = t.id
            GROUP BY p.id
            ORDER BY p.name COLLATE NOCASE, p.id
          `,
        )
        .all()
        .map((row) => ({
          activeAgentCount: row.active_agent_count,
          projectId: row.project_id,
          taskCount: row.task_count,
        }));
    },
    taskLabelIds(taskIds: readonly string[]): Map<string, string[]> {
      const labelsByTask = new Map<string, string[]>();
      for (const taskId of taskIds) {
        labelsByTask.set(taskId, []);
      }

      for (let offset = 0; offset < taskIds.length; offset += 500) {
        const ids = taskIds.slice(offset, offset + 500);
        if (ids.length === 0) {
          continue;
        }
        const placeholders = ids.map(() => "?").join(", ");
        const rows = database
          .prepare<string[], TaskLabelIdRow>(
            `
              SELECT task_id, label_id
              FROM task_labels
              WHERE task_id IN (${placeholders})
              ORDER BY task_id, label_id
            `,
          )
          .all(...ids);
        for (const row of rows) {
          labelsByTask.get(row.task_id)?.push(row.label_id);
        }
      }
      return labelsByTask;
    },
    tasks,
    transaction: tasks.transaction,
  };
};

class TasksDomainFailureError extends Error {
  override name = "TasksDomainFailureError";
  readonly detail: TasksDomainError;
  constructor(detail: TasksDomainError) {
    super(detail.message);
    this.detail = detail;
  }
}

const fail = function fail(code: TasksDomainError["code"], message: string): never {
  throw new TasksDomainFailureError({ code, message });
};

const taskFailure = function taskFailure(error: TasksDomainFailureError) {
  return { error: error.detail, ok: false as const };
};

export const publishProjectsChanged = function publishProjectsChanged(
  bb: BbPluginApi,
  projectId: string | null,
): void {
  const payload: ProjectsChangedEvent = { projectId };
  bb.realtime.publish("projects:changed", payload);
};

const apiTasks = function apiTasks(store: TasksApiStore, tasks: StoredTask[]): Task[] {
  const taskIds = tasks.map((task) => task.id);
  const labelsByTask = store.taskLabelIds(taskIds);
  const dependencies = store.tasks.dependencyState(taskIds);
  return tasks.map((task) => {
    const state = dependencies.get(task.id);
    const openBlockerCount = state?.openBlockerIds.length ?? 0;
    return {
      ...task,
      blocked: openBlockerCount > 0,
      blockedBy: state?.blockedBy ?? [],
      blocks: state?.blocks ?? [],
      labelIds: labelsByTask.get(task.id) ?? [],
      openBlockedCount: state?.openBlockedIds.length ?? 0,
      openBlockerCount,
    };
  });
};

const apiTask = function apiTask(store: TasksApiStore, task: StoredTask): SingleTask {
  const [result] = apiTasks(store, [task]);
  if (!result) {
    throw new Error(`Missing API task ${task.id}`);
  }
  return {
    ...result,
    duration: calculateTaskDuration({
      status: task.status,
      transitions: store.tasks.listTaskStatusTransitions(task.id),
    }),
  };
};

const dependencyFailure = function dependencyFailure(error: TaskDependencyError) {
  return {
    error: { code: error.code, message: error.message },
    ok: false as const,
  };
};

const changeTaskBlockers = function changeTaskBlockers(
  store: TasksApiStore,
  taskId: string,
  input: { addBlockerTaskIds?: string[]; removeBlockerTaskIds?: string[] },
): string[] {
  const changed = new Set<string>();
  for (const blockerId of input.removeBlockerTaskIds ?? []) {
    if (store.tasks.removeTaskDependency(blockerId, taskId)) {
      changed.add(blockerId);
    }
  }
  for (const blockerId of input.addBlockerTaskIds ?? []) {
    if (store.tasks.addTaskDependency(blockerId, taskId)) {
      changed.add(blockerId);
    }
  }
  return [...changed];
};

export const blockedWorkWarnings = function blockedWorkWarnings(task: Task): string[] {
  const openBlockers = (task.blockedBy ?? []).filter(
    (ref) => ref.status !== "done" && ref.status !== "canceled",
  );
  if (openBlockers.length === 0) {
    return [];
  }
  const list = openBlockers.map((ref) => `${ref.key} (${ref.status})`).join(", ");
  return [`${task.key} is blocked by ${list}`];
};

const validateTaskParent = function validateTaskParent(
  store: TasksApiStore,
  projectId: string,
  parentTaskId: string | null,
  ownTaskId?: string,
): void {
  if (parentTaskId === null) {
    return;
  }
  if (parentTaskId === ownTaskId) {
    fail("task_parent_invalid", "A task cannot be its own parent");
  }

  const parent = store.tasks.getTask(parentTaskId);
  if (!parent) {
    throw new Error(`Task not found: ${parentTaskId}`);
  }
  if (parent.projectId !== projectId) {
    fail("subtask_project_mismatch", "A sub-task must belong to the same project as its parent");
  }
  if (parent.parentTaskId !== null) {
    fail("subtask_depth_exceeded", "Tasks support at most one level of sub-tasks");
  }
  if (ownTaskId && store.tasks.listSubtasks(ownTaskId).length > 0) {
    fail("subtask_depth_exceeded", "A task with sub-tasks cannot itself become a sub-task");
  }
};

const validateTaskLabels = function validateTaskLabels(
  store: TasksApiStore,
  projectId: string,
  labelIds: readonly string[],
): void {
  for (const labelId of labelIds) {
    const label = store.tasks.getLabel(labelId);
    if (!label || label.projectId !== projectId) {
      fail("label_project_mismatch", `Task labels must belong to the task project: ${labelId}`);
    }
  }
};

const replaceTaskLabels = function replaceTaskLabels(
  store: TasksApiStore,
  taskId: string,
  labelIds: readonly string[],
): void {
  const current = new Set(store.tasks.listTaskLabels(taskId).map((link) => link.labelId));
  const next = new Set(labelIds);
  for (const labelId of current) {
    if (!next.has(labelId)) {
      store.tasks.removeTaskLabel(taskId, labelId);
    }
  }
  for (const labelId of next) {
    if (!current.has(labelId)) {
      store.tasks.addTaskLabel(taskId, labelId);
    }
  }
};

const attachmentMetadata = function attachmentMetadata(
  attachment: StoredAttachment,
): AttachmentMetadata {
  return {
    createdAt: attachment.createdAt,
    fileName: attachment.fileName,
    id: attachment.id,
    isImage: attachment.isImage,
    mime: attachment.mime,
    sizeBytes: attachment.sizeBytes,
    taskId: attachment.taskId,
  };
};

const attachmentsForTasks = function attachmentsForTasks(
  store: TasksStore,
  taskIds: readonly string[],
): StoredAttachment[] {
  return taskIds.flatMap((taskId) => store.listTaskAttachments(taskId, { includeBlobPath: true }));
};

interface TaskPullRequestsResult {
  pullRequests: TaskPullRequest[];
  unavailableThreadIds: string[];
}

const recordedMergedPullRequest = async function recordedMergedPullRequest(
  bb: BbPluginApi,
  threadId: string,
): Promise<Omit<TaskPullRequest, "threadIds"> | null> {
  try {
    const { identity, time, rich, reason } = normalizeRichMetadata(
      await bb.sdk.threads.getPluginMetadata({ pluginId: "github-insight", threadId }),
    );
    if (
      identity?.state !== "merged" ||
      time === undefined ||
      !rich ||
      reason === "refresh_error" ||
      reason === "invalid_metadata"
    ) {
      return null;
    }
    return { ...identity, title: "", updatedAt: new Date(time).toISOString() };
  } catch {
    return null;
  }
};

const listTaskPullRequests = async function listTaskPullRequests(
  bb: BbPluginApi,
  store: TasksApiStore,
  taskId: string,
  prStatus: PrStatusLookup,
  options?: LookupPullRequestOptions,
): Promise<TaskPullRequestsResult> {
  const taskThreads = store.tasks.listTaskThreads(taskId);

  const unavailable = new Set<string>();
  const archived = new Set<string>();
  const threadIdsByEnvironment = new Map<string, string[]>();
  await Promise.all(
    taskThreads.map(async (taskThread) => {
      try {
        const thread = await bb.sdk.threads.get({
          threadId: taskThread.threadId,
        });
        if (thread.archivedAt !== null) {
          archived.add(taskThread.threadId);
        }
        if (!thread.environmentId) {
          return;
        }
        const group = threadIdsByEnvironment.get(thread.environmentId) ?? [];
        group.push(taskThread.threadId);
        threadIdsByEnvironment.set(thread.environmentId, group);
      } catch {
        unavailable.add(taskThread.threadId);
      }
    }),
  );

  const byUrl = new Map<string, TaskPullRequest>();
  const addPullRequest = (
    pullRequest: Omit<TaskPullRequest, "threadIds">,
    threadIds: readonly string[],
  ) => {
    const existing = byUrl.get(pullRequest.url);
    if (!existing) {
      byUrl.set(pullRequest.url, { ...pullRequest, threadIds: [...new Set(threadIds)] });
      return;
    }
    const threadIdUnion = [...new Set([...existing.threadIds, ...threadIds])];
    if (
      (existing.state === "unknown" && pullRequest.state !== "unknown") ||
      (pullRequest.state !== "unknown" &&
        pullRequest.updatedAt.localeCompare(existing.updatedAt) > 0)
    ) {
      byUrl.set(pullRequest.url, { ...pullRequest, threadIds: threadIdUnion });
    } else {
      existing.threadIds = threadIdUnion;
    }
  };
  const resolveLookupFailure = (threadIds: readonly string[]) =>
    Promise.all(
      threadIds.map(async (threadId) => {
        const recorded = archived.has(threadId)
          ? await recordedMergedPullRequest(bb, threadId)
          : null;
        if (recorded) {
          addPullRequest(recorded, [threadId]);
        } else {
          unavailable.add(threadId);
        }
      }),
    );
  const lookupResults = await prStatus.lookupMany([...threadIdsByEnvironment.keys()], options);
  await Promise.all(
    [...threadIdsByEnvironment.entries()].map(async ([environmentId, threadIds]) => {
      const result = lookupResults.get(environmentId);
      if (!result || result.outcome === "unavailable") {
        await resolveLookupFailure(threadIds);
        return;
      }
      if (result.outcome === "absent") {
        return;
      }
      const { url, number, title, state, updatedAt } = result.pullRequest;
      addPullRequest({ number, state, title, updatedAt, url }, threadIds);
    }),
  );

  const explicitLinks = store.tasks.listTaskPullRequestLinks(taskId);
  await Promise.all(
    explicitLinks.map(async (link) => {
      const linkedThreads = link.threadId ? [link.threadId] : [];
      if (byUrl.has(link.url)) {
        const existing = byUrl.get(link.url);
        if (existing) {
          existing.threadIds = [...new Set([...existing.threadIds, ...linkedThreads])];
        }
        return;
      }
      const resolved = await lookupExplicitPullRequest(bb.sdk.plugins, link, options);
      if (resolved.host.outcome === "found") {
        addPullRequest(resolved.host.pullRequest, linkedThreads);
        return;
      }
      addPullRequest(
        {
          number: link.number,
          state: "unknown",
          title: "",
          updatedAt: link.createdAt,
          url: link.url,
        },
        linkedThreads,
      );
    }),
  );

  const threadOrder = new Map(taskThreads.map((taskThread, index) => [taskThread.threadId, index]));
  const orderByThread = (threadId: string) => threadOrder.get(threadId) ?? Number.MAX_SAFE_INTEGER;
  const pullRequests = [...byUrl.values()].map((pullRequest) => ({
    ...pullRequest,
    threadIds: [...pullRequest.threadIds].toSorted(
      (left, right) => orderByThread(left) - orderByThread(right),
    ),
  }));

  return {
    pullRequests: pullRequests.toSorted((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    ),
    unavailableThreadIds: [...unavailable].toSorted(
      (left, right) => orderByThread(left) - orderByThread(right),
    ),
  };
};

const prepareTaskCompletion = async function prepareTaskCompletion(
  bb: BbPluginApi,
  store: TasksApiStore,
  task: StoredTask,
  prStatus: PrStatusLookup,
) {
  const inspectedThreadIds = new Set(
    store.tasks.listTaskThreads(task.id).map((link) => link.threadId),
  );
  const inspectedPrUrls = new Set(
    store.tasks.listTaskPullRequestLinks(task.id).map((link) => link.url),
  );
  const result = await listTaskPullRequests(bb, store, task.id, prStatus, { fresh: true });
  const open = result.pullRequests.filter((pr) => pr.state === "open" || pr.state === "draft");
  if (open.length) {
    fail(
      "task_pr_open",
      `${task.key} has an open or draft pull request: ${open.map((pr) => pr.url).join(", ")}. Use in_review until it is merged or closed.`,
    );
  }
  return () => {
    const currentThreads = store.tasks.listTaskThreads(task.id);
    const currentPrLinks = store.tasks.listTaskPullRequestLinks(task.id);
    if (
      currentThreads.length !== inspectedThreadIds.size ||
      currentThreads.some((link) => !inspectedThreadIds.has(link.threadId)) ||
      currentPrLinks.length !== inspectedPrUrls.size ||
      currentPrLinks.some((link) => !inspectedPrUrls.has(link.url))
    ) {
      fail(
        "task_pr_unavailable",
        `Attached threads changed while checking ${task.key}. Retry completion or use in_review.`,
      );
    }
  };
};

export const registerHandlers = function registerHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
  webhooks?: Pick<Webhooks, "taskCreated">,
): PluginRpcHandlers<typeof tasksRpcContract> {
  const prStatus = createPrStatusLookup(bb.sdk.plugins);
  bb.onDispose(prStatus.dispose);
  const readWorkStatus = createWorkStatusReader({
    metadata: bb.sdk.threads,
    now: () => new Date(),
    plugins: bb.sdk.plugins,
    prStatus,
    store: store.tasks,
    threads: bb.sdk.threads,
  });
  bb.onDispose(readWorkStatus.dispose);
  return {
    addTaskDependency(input) {
      try {
        const added = store.tasks.addTaskDependency(input.blockerTaskId, input.blockedTaskId);
        const [blocker, blocked] = apiTasks(
          store,
          [input.blockerTaskId, input.blockedTaskId].map((taskId) => {
            const task = store.tasks.getTask(taskId);
            if (!task) {
              throw new Error(`Missing dependency task ${taskId}`);
            }
            return task;
          }),
        );
        if (added) {
          publishTasksChanged(bb, blocker.id, blocker.projectId);
          publishTasksChanged(bb, blocked.id, blocked.projectId);
        }
        return { added, blocked, blocker, ok: true };
      } catch (error) {
        if (error instanceof TaskDependencyError) {
          return dependencyFailure(error);
        }
        throw error;
      }
    },
    async boardMove(input) {
      try {
        const current = store.tasks.getTask(input.taskId);
        if (!current) {
          throw new Error(`Task not found: ${input.taskId}`);
        }
        const assertAttachmentsUnchanged =
          input.status === "done"
            ? await prepareTaskCompletion(bb, store, current, prStatus)
            : undefined;
        const result = store.transaction(() => {
          assertAttachmentsUnchanged?.();
          const moved = store.tasks.updatePosition(current.id, {
            afterTaskId: input.afterTaskId,
            beforeTaskId: input.beforeTaskId,
            status: input.status,
          });
          return { task: apiTask(store, moved) };
        });
        publishTasksChanged(bb, result.task.id, result.task.projectId);
        return { ok: true, task: result.task };
      } catch (error) {
        if (error instanceof TasksDomainFailureError) {
          return taskFailure(error);
        }
        throw error;
      }
    },
    createFolder(input) {
      const folder = store.tasks.createFolder(input);
      publishProjectsChanged(bb, null);
      return { folder };
    },
    createLabel(input) {
      const label = store.tasks.createLabel(input);
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    createPreset(input) {
      const preset = store.tasks.createPreset({ ...input, builtin: false });
      publishProjectsChanged(bb, null);
      return { preset };
    },
    createProject(input) {
      const project = store.tasks.createProject(input);
      publishProjectsChanged(bb, project.id);
      return { project };
    },
    createTask(input) {
      return Promise.try(() => {
        try {
          validateTaskParent(store, input.projectId, input.parentTaskId);
          validateTaskLabels(store, input.projectId, input.labelIds);
          const task = store.transaction(() => {
            const created = store.tasks.createTask({
              createdByThreadId: input.createdByThreadId,
              description: input.description,
              dueDate: input.dueDate,
              parentTaskId: input.parentTaskId,
              priority: input.priority,
              projectId: input.projectId,
              status: input.status,
              title: input.title,
            });
            replaceTaskLabels(store, created.id, input.labelIds);
            return apiTask(store, created);
          });
          if (webhooks) {
            const project = store.tasks.getProject(task.projectId);
            if (!project) {
              throw new Error(`Missing project ${task.projectId}`);
            }
            webhooks.taskCreated(task, project.prefix);
          }
          publishTasksChanged(bb, task.id, task.projectId);
          return { ok: true, task };
        } catch (error) {
          if (error instanceof TasksDomainFailureError) {
            return taskFailure(error);
          }
          throw error;
        }
      });
    },
    async deleteAttachment(input) {
      try {
        const attachment = await deleteAttachmentById(bb, store.tasks, input.attachmentId, {
          removeDescriptionReferences: input.removeDescriptionReferences,
        });
        return attachment
          ? {
              attachment: attachmentMetadata(attachment),
              deleted: true,
              ok: true,
            }
          : { attachment: null, deleted: false, ok: true };
      } catch (error) {
        if (error instanceof AttachmentReferencedError) {
          return {
            error: {
              code: "attachment_referenced",
              message: error.message,
            },
            ok: false,
          };
        }
        throw error;
      }
    },
    deleteFolder(input) {
      const result = store.tasks.deleteFolder(input.folderId);
      if (result.deleted) {
        publishProjectsChanged(bb, null);
      }
      return result;
    },
    deleteLabel(input) {
      const label = store.tasks.getLabel(input.labelId);
      const deleted = store.tasks.deleteLabel(input.labelId);
      if (deleted && label) {
        publishProjectsChanged(bb, label.projectId);
      }
      return { deleted };
    },
    deletePreset(input) {
      const deleted = store.tasks.deletePreset(input.presetId);
      if (deleted) {
        publishProjectsChanged(bb, null);
      }
      return { deleted };
    },
    async deleteProject(input) {
      try {
        if (!input.force && store.projectTaskCount(input.projectId) > 0) {
          fail(
            "project_not_empty",
            "A project must be empty before it can be deleted; pass force: true to delete its tasks",
          );
        }
        const taskIds = store.tasks
          .listTasks({ projectId: input.projectId })
          .map((task) => task.id);
        const attachments = attachmentsForTasks(store.tasks, taskIds);
        const deleted = store.tasks.deleteProject(input.projectId);
        if (deleted) {
          await removeAttachmentBlobs(bb, store.tasks, attachments);
          publishProjectsChanged(bb, input.projectId);
        }
        return { deleted, ok: true };
      } catch (error) {
        if (error instanceof TasksDomainFailureError) {
          return taskFailure(error);
        }
        throw error;
      }
    },
    async deleteTask(input) {
      const task = store.tasks.getTask(input.taskId);
      const attachments = attachmentsForTasks(store.tasks, [input.taskId]);
      const deleted = store.tasks.deleteTask(input.taskId);
      if (deleted && task) {
        await removeAttachmentBlobs(bb, store.tasks, attachments);
        publishTasksChanged(bb, task.id, task.projectId);
      }
      return { deleted };
    },
    getTask(input) {
      const task = store.tasks.getTask(input.taskId);
      return { task: task ? apiTask(store, task) : null };
    },
    getTaskByKey(input) {
      const task = store.tasks.getTaskByKey(input.taskKey);
      return { task: task ? apiTask(store, task) : null };
    },
    getTaskStats(input) {
      const { tasks, projects } = store.tasks.readTaskStatsInputs(input.projectId);
      return aggregateTaskStats(tasks, projects, input.includeInterrupted);
    },
    getTasksForThread(input) {
      return {
        tasks: apiTasks(store, store.tasks.listTasksForThread(input.threadId)),
      };
    },
    linkTaskPullRequest(input) {
      const task = store.tasks.getTask(input.taskId);
      if (!task) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      const parsed = parseCanonicalPullRequestUrl(input.url);
      if (!parsed) {
        return {
          error: {
            code: "invalid_pull_request_url" as const,
            message: `Invalid GitHub pull request URL: ${input.url}`,
          },
          ok: false as const,
        };
      }
      const pullRequestLink = store.tasks.upsertTaskPullRequestLink({
        number: parsed.number,
        owner: parsed.owner,
        repo: parsed.repo,
        taskId: task.id,
        threadId: input.threadId ?? null,
        url: parsed.url,
      });
      bb.realtime.publish("threads:changed", { taskId: task.id });
      publishTasksChanged(bb, task.id, task.projectId);
      const affectedThreads = pullRequestLink.threadId
        ? [pullRequestLink.threadId]
        : store.tasks.listTaskThreads(task.id).map((link) => link.threadId);
      notifyInsightRefreshForThreads(bb.sdk.plugins, affectedThreads);
      return { ok: true as const, pullRequestLink };
    },
    listAttachments(input) {
      const attachments = store.tasks.listAttachmentsForTask(input.taskId);
      return {
        attachments: attachments.map(attachmentMetadata),
      };
    },
    async listBbProjects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return {
        bbProjects: projects.map((project) => ({
          id: project.id,
          name: project.name,
        })),
      };
    },
    listFolders() {
      return { folders: store.tasks.listFolders() };
    },
    listLabels(input) {
      return { labels: store.tasks.listLabels(input.projectId) };
    },
    async listMachines() {
      const machines = await bb.sdk.hosts.list();
      return {
        machines: machines.map((machine) => ({
          id: machine.id,
          name: machine.name,
        })),
      };
    },
    listPresets() {
      return { presets: store.tasks.listPresets() };
    },
    listProjects(input) {
      return { projects: store.tasks.listProjects(input.folderId) };
    },
    listTaskPullRequestLinks(input) {
      const task = store.tasks.getTask(input.taskId);
      if (!task) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      return {
        pullRequestLinks: store.tasks.listTaskPullRequestLinks(task.id),
      };
    },
    listTaskPullRequests(input) {
      return Promise.try(() => listTaskPullRequests(bb, store, input.taskId, prStatus));
    },
    listTaskThreads(input) {
      return { taskThreads: store.tasks.listTaskThreads(input.taskId) };
    },
    listTaskWorkStatus(input) {
      return readWorkStatus(input.taskIds, input.refresh);
    },
    listTasks(input) {
      const page = store.tasks.listTasksPage({
        activeOnly: input.activeOnly,
        cursor: input.cursor,
        dependency: input.dependency,
        labelIds: input.labelIds,
        limit: input.limit,
        parentTaskId: input.parentTaskId,
        priorities: input.priorities,
        projectId: input.projectId,
        search: input.search,
        sort: input.sort,
        statuses: input.statuses,
      });
      return {
        nextCursor: page.nextCursor,
        tasks: apiTasks(store, page.tasks),
      };
    },
    listThreadPullRequestLinks(input) {
      const linksByThread = store.tasks.listThreadPullRequestLinks(input.threadIds);
      const byThreadId: Record<
        string,
        {
          direct: { number: number; owner: string; repo: string; url: string } | null;
          taskFallback: { number: number; owner: string; repo: string; url: string } | null;
        }
      > = {};
      for (const [threadId, entry] of linksByThread) {
        if (!entry.direct && !entry.taskFallback) {
          continue;
        }
        byThreadId[threadId] = {
          direct: entry.direct
            ? {
                number: entry.direct.number,
                owner: entry.direct.owner,
                repo: entry.direct.repo,
                url: entry.direct.url,
              }
            : null,
          taskFallback: entry.taskFallback
            ? {
                number: entry.taskFallback.number,
                owner: entry.taskFallback.owner,
                repo: entry.taskFallback.repo,
                url: entry.taskFallback.url,
              }
            : null,
        };
      }
      return { byThreadId };
    },
    moveFolder(input) {
      const folder = store.tasks.updateFolder(input.folderId, {
        parentFolderId: input.parentFolderId,
      });
      publishProjectsChanged(bb, null);
      return { folder };
    },
    removeTaskDependency(input) {
      const removed = store.tasks.removeTaskDependency(input.blockerTaskId, input.blockedTaskId);
      if (removed) {
        for (const taskId of [input.blockerTaskId, input.blockedTaskId]) {
          const task = store.tasks.getTask(taskId);
          if (task) {
            publishTasksChanged(bb, task.id, task.projectId);
          }
        }
      }
      return { removed };
    },
    renameFolder(input) {
      const folder = store.tasks.updateFolder(input.folderId, {
        name: input.name,
      });
      publishProjectsChanged(bb, null);
      return { folder };
    },
    renameProjectPrefix(input) {
      try {
        if (store.projectPrefixExists(input.prefix, input.projectId)) {
          fail("project_prefix_conflict", `Project prefix is already in use: ${input.prefix}`);
        }
        const project = store.tasks.updateProject(input.projectId, {
          prefix: input.prefix,
        });
        publishProjectsChanged(bb, project.id);
        return { ok: true, project };
      } catch (error) {
        if (error instanceof TasksDomainFailureError) {
          return taskFailure(error);
        }
        throw error;
      }
    },
    async searchThreads(input) {
      const query = input.query.trim();
      const limit = Math.min(input.limit ?? MAX_THREAD_SEARCH_RESULTS, 10);
      const candidates =
        query.length >= 2
          ? await bb.sdk.threads.search({
              limitPerGroup: String(MAX_THREAD_SEARCH_RESULTS),
              query,
            })
          : null;
      let threads;
      if (candidates) {
        threads = [...candidates.active.results, ...candidates.archived.results].map(
          (result) => result.thread,
        );
      } else {
        const recent = await bb.sdk.threads.list({ limit: MAX_THREAD_SEARCH_RESULTS });
        threads = recent.filter((thread) => {
          if (query.length === 0) {
            return true;
          }
          const title = thread.title ?? thread.titleFallback ?? "";
          return title.toLocaleLowerCase().includes(query.toLocaleLowerCase());
        });
      }
      return {
        threads: threads
          .toSorted((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, limit)
          .map((thread) => ({
            id: thread.id,
            status: thread.status,
            title: thread.title ?? thread.titleFallback ?? "Untitled thread",
          })),
      };
    },
    sidebarOpenTaskCount() {
      return { openTaskCount: store.openTaskCount() };
    },
    sidebarSummary() {
      return { projects: store.sidebarSummary() };
    },
    unlinkTaskPullRequest(input) {
      const task = store.tasks.getTask(input.taskId);
      if (!task) {
        throw new Error(`Task not found: ${input.taskId}`);
      }
      const parsed = parseCanonicalPullRequestUrl(input.url);
      if (!parsed) {
        return { removed: false, url: null };
      }
      const existing = store.tasks.getTaskPullRequestLinkByUrl(task.id, parsed.url);
      const removed = store.tasks.deleteTaskPullRequestLink(task.id, parsed.url);
      if (removed) {
        bb.realtime.publish("threads:changed", { taskId: task.id });
        publishTasksChanged(bb, task.id, task.projectId);
        const affectedThreads = existing?.threadId
          ? [existing.threadId]
          : store.tasks.listTaskThreads(task.id).map((link) => link.threadId);
        notifyInsightRefreshForThreads(bb.sdk.plugins, affectedThreads);
      }
      return { removed, url: parsed.url };
    },
    updateLabel(input) {
      const label = store.tasks.updateLabel(input.labelId, {
        color: input.color,
        name: input.name,
      });
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    updatePreset(input) {
      const { presetId, ...changes } = input;
      const preset = store.tasks.updatePreset(
        presetId,
        changes.environmentKind === "project-default"
          ? { ...changes, baseBranch: null, machineId: null }
          : changes,
      );
      publishProjectsChanged(bb, null);
      return { preset };
    },
    updateProject(input) {
      const { projectId, ...changes } = input;
      const project = store.tasks.updateProject(projectId, changes);
      publishProjectsChanged(bb, project.id);
      return { project };
    },
    async updateTask(input) {
      try {
        const current = store.tasks.getTask(input.taskId);
        if (!current) {
          throw new Error(`Task not found: ${input.taskId}`);
        }
        const assertAttachmentsUnchanged =
          input.status === "done"
            ? await prepareTaskCompletion(bb, store, current, prStatus)
            : undefined;
        const parentTaskId =
          input.parentTaskId === undefined ? current.parentTaskId : input.parentTaskId;
        validateTaskParent(store, current.projectId, parentTaskId, current.id);
        if (input.labelIds) {
          validateTaskLabels(store, current.projectId, input.labelIds);
        }

        const result = store.transaction(() => {
          assertAttachmentsUnchanged?.();
          store.tasks.updateTask(current.id, {
            description: input.description,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
            priority: input.priority,
            status: input.status,
            title: input.title,
          });
          if (input.labelIds) {
            replaceTaskLabels(store, current.id, input.labelIds);
          }
          const linkedTaskIds = changeTaskBlockers(store, current.id, input);

          const updated = store.tasks.getTask(current.id);
          if (!updated) {
            throw new Error(`Missing updated task ${current.id}`);
          }
          return {
            linkedTaskIds,
            task: apiTask(store, updated),
          };
        });

        const changeId = crypto.randomUUID();
        publishTasksChanged(bb, result.task.id, result.task.projectId, changeId);
        for (const taskId of result.linkedTaskIds) {
          const linked = store.tasks.getTask(taskId);
          if (linked) {
            publishTasksChanged(bb, linked.id, linked.projectId);
          }
        }
        const warnings = input.status === "in_progress" ? blockedWorkWarnings(result.task) : [];
        return warnings.length > 0
          ? { changeId, ok: true, task: result.task, warnings }
          : { changeId, ok: true, task: result.task };
      } catch (error) {
        if (error instanceof TasksDomainFailureError) {
          return taskFailure(error);
        }
        if (error instanceof TaskDependencyError) {
          return dependencyFailure(error);
        }
        throw error;
      }
    },
  };
};

export const registerTasksApi = function registerTasksApi(
  bb: BbPluginApi,
  store: TasksApiStore,
  webhooks?: Webhooks,
): void {
  bb.rpc.register(tasksRpcContract, registerHandlers(bb, store, webhooks));
};
