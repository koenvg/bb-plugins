import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Attachment, Preset, Project, Task, TasksStore, TaskThreadLiveStatus } from "../db";
import { publishTasksChanged } from "../api";
import type { TasksApiStore } from "../api";
import {
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
} from "../shared/contract";
import type { ThreadsChangedEvent } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { truncateToWidth } from "../shared/text-measure";
import { projectThreadActivity } from "../shared/thread-activity";
import { delegationRpcContract } from "./contract";

const MAX_DELEGATED_THREAD_TITLE_WIDTH = 120;
const MANUAL_PRESET_NAME = "Attached";

const presetExecutionSchema = z
  .object({
    model: z.string().trim().min(1),
    permissionMode: presetPermissionModeSchema,
    providerId: z.string().trim().min(1),
    reasoningLevel: presetReasoningLevelSchema,
    serviceTier: presetServiceTierSchema.nullable(),
  })
  .strict();

type DelegationErrorCode = "project_not_linked" | "spawn_target_invalid";

class DelegationError extends Error {
  readonly code: DelegationErrorCode;
  constructor(code: DelegationErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "DelegationError";
  }
}

interface SeedPromptInput {
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  blockers: readonly Task[];
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  presetInstructions: string;
  extraInstructions?: string;
}

const markdownSection = function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
};

const formatTaskRefs = function formatTaskRefs(tasks: readonly Task[]): string {
  if (tasks.length === 0) {
    return "None.";
  }
  return tasks.map((task) => `- ${task.key} · ${task.title} (${task.status})`).join("\n");
};

const formatAttachments = function formatAttachments(
  attachments: readonly Pick<Attachment, "id" | "fileName">[],
): string {
  if (attachments.length === 0) {
    return "None.";
  }
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
};

export const buildSeedPrompt = function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    markdownSection("Description", input.task.description || "No description provided."),
    markdownSection(
      "Project context",
      `- Name: ${input.project.name}\n- Linked bb project: ${input.project.linkedBbProjectId ?? "Not linked"}`,
    ),
    markdownSection("Blocked by", formatTaskRefs(input.blockers)),
    markdownSection("Sub-tasks", formatTaskRefs(input.subtasks)),
    markdownSection("Attachments", formatAttachments(input.attachments)),
    markdownSection(
      "Report-back contract",
      [
        `Work on ${input.task.key} within scope, acceptance criteria and project instructions. Your thread is already attached.`,
        `Read current requirements/blockers: bb tasks show ${input.task.key} --json. Report read failures, not assumed state. Fetch relevant attachments. Wait for explicit approval if blockers are not done/canceled.`,
        "Report useful outcomes in the linked work thread: review readiness, completion, failure, blockers or user decisions. State result, relevant checks including unrun/blocked checks, material limits and evidence links; distinguish reported/verified checks.",
        "Use in_review while review remains; done only after all gates. Keep task-to-thread links through all work changes. Detach only on explicit user request. Detaching does not stop the thread or change status. Links grant no ownership or reporting authority.",
      ].join("\n"),
    ),
  ];

  if (input.presetInstructions.trim()) {
    sections.push(markdownSection("Preset instructions", input.presetInstructions));
  }
  if (input.extraInstructions?.trim()) {
    sections.push(markdownSection("Additional instructions", input.extraInstructions));
  }

  return `${sections.join("\n\n")}\n`;
};

const delegatedThreadTitle = function delegatedThreadTitle(task: Task): string {
  return truncateToWidth(`${task.key} · ${task.title}`, MAX_DELEGATED_THREAD_TITLE_WIDTH);
};

const requireTask = function requireTask(store: TasksStore, taskId: string): Task {
  const task = store.getTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  return task;
};

const requireProject = function requireProject(store: TasksStore, projectId: string): Project {
  const project = store.getProject(projectId);
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }
  return project;
};

const requirePreset = function requirePreset(store: TasksStore, presetId: string): Preset {
  const preset = store.getPreset(presetId);
  if (!preset) {
    throw new Error(`Preset not found: ${presetId}`);
  }
  return preset;
};

const requireLinkedBbProject = function requireLinkedBbProject(project: Project): string {
  if (project.linkedBbProjectId) {
    return project.linkedBbProjectId;
  }
  throw new DelegationError(
    "project_not_linked",
    `Task project "${project.name}" is not linked to a bb project`,
  );
};

type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

const presetSpawnEnvironment = async function presetSpawnEnvironment(
  bb: BbPluginApi,
  preset: Preset,
): Promise<SpawnEnvironment> {
  if (preset.environmentKind === "project-default") {
    return { type: "project-default" };
  }

  let hostId = preset.machineId;
  if (hostId === null || hostId === undefined) {
    const config = await bb.sdk.system.config();
    hostId = config.primaryHostId;
  }
  if (hostId === null) {
    throw new DelegationError(
      "spawn_target_invalid",
      "Could not create a worktree because BB has no default machine",
    );
  }
  return {
    hostId,
    type: "host",
    workspace: {
      baseBranch:
        preset.baseBranch === null
          ? { kind: "default" }
          : { kind: "named", name: preset.baseBranch },
      type: "managed-worktree",
    },
  };
};

const isBbHttpError = function isBbHttpError(
  error: unknown,
): error is Error & { code: string | null; status: number } {
  return (
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || error.code === null) &&
    "status" in error &&
    typeof error.status === "number"
  );
};

const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

const mapSpawnTargetError = function mapSpawnTargetError(error: unknown, preset: Preset): never {
  if (
    preset.environmentKind === "new-worktree" &&
    isBbHttpError(error) &&
    error.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(error.code)
  ) {
    const machine = preset.machineId ?? "the default machine";
    const branch = preset.baseBranch ?? "the default branch";
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    throw new DelegationError(
      "spawn_target_invalid",
      `Could not create a worktree on ${machine} from ${branch}: ${detail}`,
    );
  }
  throw error;
};

export const publishThreadsChanged = function publishThreadsChanged(
  bb: BbPluginApi,
  taskId: string,
): void {
  const payload: ThreadsChangedEvent = { taskId };
  bb.realtime.publish("threads:changed", payload);
};

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

const taskThreadLiveStatus = function taskThreadLiveStatus(
  thread: SdkThread,
): TaskThreadLiveStatus {
  const { deletedAt } = thread;
  if (deletedAt !== null && deletedAt !== undefined) {
    return "completed";
  }
  return projectThreadActivity(thread);
};

export const prepareTaskWorker = async function prepareTaskWorker(
  bb: BbPluginApi,
  store: TasksStore,
  taskId: string,
  presetId: string,
  extraInstructions?: string,
) {
  const task = requireTask(store, taskId);
  const project = requireProject(store, task.projectId);
  const projectId = requireLinkedBbProject(project);
  const preset = requirePreset(store, presetId);
  const execution = presetExecutionSchema.parse({
    model: preset.modelId,
    permissionMode: preset.permissionMode,
    providerId: preset.providerId,
    reasoningLevel: preset.reasoningLevel,
    serviceTier: preset.serviceTier,
  });
  const prompt = buildSeedPrompt({
    attachments: store.listTaskAttachments(task.id),
    blockers: store.listBlockers(task.id),
    extraInstructions,
    presetInstructions: preset.instructions,
    project,
    subtasks: store.listSubtasks(task.id),
    task,
  });
  const args = {
    environment: await presetSpawnEnvironment(bb, preset),
    model: execution.model,
    permissionMode: execution.permissionMode,
    projectId,
    prompt,
    providerId: execution.providerId,
    reasoningLevel: execution.reasoningLevel,
    ...(execution.serviceTier === null ? {} : { serviceTier: execution.serviceTier }),
    title: delegatedThreadTitle(task),
  };
  return { args, preset, task };
};

export const handlers = function handlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): PluginRpcHandlers<typeof delegationRpcContract> {
  return {
    async delegate(input) {
      const prepared = await prepareTaskWorker(
        bb,
        store.tasks,
        input.taskId,
        input.presetId,
        input.extraInstructions,
      );
      const { task, preset, args } = prepared;
      const { title } = args;
      const thread = await bb.sdk.threads
        .spawn(args)
        .catch((error: unknown) => mapSpawnTargetError(error, preset));

      const taskThread = store.transaction(() => {
        const attached = store.tasks.upsertTaskThread({
          liveStatus: "starting",
          presetName: preset.name,
          taskId: task.id,
          threadId: thread.id,
          title,
        });

        if (task.status === "backlog" || task.status === "todo") {
          store.tasks.updateTask(task.id, { status: "in_progress" });
        }

        return attached;
      });

      try {
        const currentThread = await bb.sdk.threads.get({ threadId: thread.id });
        const currentLiveStatus = taskThreadLiveStatus(currentThread);
        const currentAttachment = store.tasks.getTaskThread(taskThread.id);
        if (
          currentAttachment?.liveStatus === "starting" &&
          currentLiveStatus !== currentAttachment.liveStatus
        ) {
          store.tasks.updateTaskThreadStatus(currentAttachment.id, currentLiveStatus);
        }
      } catch (error) {
        bb.log.warn(
          `Could not read delegated thread ${thread.id} after attach: ${errorMessage(error)}`,
        );
      }

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: thread.id };
    },

    async taskThreadsAttach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      const title = truncateToWidth(
        thread.title ?? thread.titleFallback ?? delegatedThreadTitle(task),
        MAX_DELEGATED_THREAD_TITLE_WIDTH,
      );

      store.tasks.upsertTaskThread({
        liveStatus: taskThreadLiveStatus(thread),
        presetName: MANUAL_PRESET_NAME,
        taskId: task.id,
        threadId: thread.id,
        title,
      });

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: thread.id };
    },

    taskThreadsDetach(input) {
      return Promise.try(() => {
        const task = requireTask(store.tasks, input.taskId);
        const taskThread = store.tasks.getTaskThreadByThreadId(task.id, input.threadId);
        if (!taskThread) {
          throw new Error(`Thread ${input.threadId} is not attached to ${task.key}`);
        }
        store.tasks.deleteTaskThread(taskThread.id);

        publishThreadsChanged(bb, task.id);
        publishTasksChanged(bb, task.id, task.projectId);
        return { threadId: taskThread.threadId };
      });
    },
  };
};

export const registerDelegation = function registerDelegation(
  bb: BbPluginApi,
  store: TasksApiStore,
): void {
  bb.rpc.register(delegationRpcContract, handlers(bb, store));
};
