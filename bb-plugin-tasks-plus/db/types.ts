import type { TaskSort } from "../shared/pagination.js";
import type {
  PRESET_ENVIRONMENT_KINDS,
  PresetPermissionMode,
  PresetReasoningLevel,
  PresetServiceTier,
  TASK_THREAD_LIVE_STATUSES,
  TaskPriority,
  TaskStatus,
} from "../shared/contract.js";

export type { TaskPriority, TaskStatus } from "../shared/contract.js";

export type TaskThreadLiveStatus = (typeof TASK_THREAD_LIVE_STATUSES)[number];

export type PresetEnvironmentKind = (typeof PRESET_ENVIRONMENT_KINDS)[number];

export interface Folder {
  id: string;
  name: string;
  parentFolderId: string | null;
  createdAt: string;
}

export interface Project {
  id: string;
  name: string;
  prefix: string;
  nextTaskNumber: number;
  color: string;
  folderId: string | null;
  linkedBbProjectId: string | null;
  createdAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  number: number;
  key: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  parentTaskId: string | null;
  createdByThreadId: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskStatusTransition {
  id: number;
  taskId: string;
  fromStatus: TaskStatus;
  toStatus: TaskStatus;
  changedAt: string;
}

export interface Label {
  id: string;
  projectId: string;
  name: string;
  color: string;
}

export interface TaskLabel {
  taskId: string;
  labelId: string;
}

export interface Attachment {
  id: string;
  taskId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  blobPath: string;
  isImage: boolean;
  createdAt: string;
}

export interface TaskThread {
  id: string;
  taskId: string;
  threadId: string;
  presetName: string;
  title: string;
  liveStatus: TaskThreadLiveStatus;
  attachedAt: string;
  updatedAt: string;
}

export type ThreadInheritanceOutcome = "inherited" | "opted_out" | "none";

export interface ThreadInheritanceRecord {
  threadId: string;
  sourceThreadId: string | null;
  outcome: ThreadInheritanceOutcome;
  processedAt: string;
}

export interface RecordThreadInheritanceInput {
  threadId: string;
  sourceThreadId: string | null;
  outcome: ThreadInheritanceOutcome;
}

export interface TaskPullRequestLink {
  id: string;
  taskId: string;
  url: string;
  owner: string;
  repo: string;
  number: number;
  threadId: string | null;
  createdAt: string;
}

export interface UpsertTaskPullRequestLinkInput {
  id?: string;
  taskId: string;
  url: string;
  owner: string;
  repo: string;
  number: number;
  threadId?: string | null;
}

export interface ThreadPullRequestLinks {
  direct: TaskPullRequestLink | null;
  taskFallback: TaskPullRequestLink | null;
}

export interface Preset {
  id: string;
  name: string;
  providerId: string;
  modelId: string;
  reasoningLevel: PresetReasoningLevel;
  serviceTier: PresetServiceTier | null;
  permissionMode: PresetPermissionMode;
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string;
  builtin: boolean;
  createdAt: string;
}

export interface CreateFolderInput {
  id?: string;
  name: string;
  parentFolderId?: string | null;
}

export interface UpdateFolderInput {
  name?: string;
  parentFolderId?: string | null;
}

export interface DeleteFolderResult {
  deleted: boolean;
  movedProjectIds: string[];
  movedFolderIds: string[];
}

export interface CreateProjectInput {
  id?: string;
  name: string;
  prefix: string;
  color: string;
  folderId?: string | null;
  linkedBbProjectId?: string | null;
}

export interface UpdateProjectInput {
  name?: string;
  prefix?: string;
  color?: string;
  folderId?: string | null;
  linkedBbProjectId?: string | null;
}

export interface CreateTaskInput {
  id?: string;
  projectId: string;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  parentTaskId?: string | null;
  createdByThreadId?: string | null;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  parentTaskId?: string | null;
}

export interface ListTasksFilters {
  projectId?: string;
  statuses?: readonly TaskStatus[];
  priorities?: readonly TaskPriority[];
  labelIds?: readonly string[];
  activeOnly?: boolean;
  parentTaskId?: string | null;
  search?: string;
  dependency?: TaskDependencyFilter;
  sort?: TaskSort;
  limit?: number;
  cursor?: string;
}

export type TaskDependencyFilter = "ready" | "blocked";

export type TaskDependencyRef = Pick<Task, "id" | "key" | "title" | "status">;

export interface TaskDependencyState {
  blockedBy: TaskDependencyRef[];
  blocks: TaskDependencyRef[];
  openBlockerIds: string[];
  openBlockedIds: string[];
}

export interface ListTasksPage {
  tasks: Task[];
  nextCursor: string | null;
}

export interface UpdateTaskPositionInput {
  status: TaskStatus;
  beforeTaskId?: string | null;
  afterTaskId?: string | null;
}

export interface CreateLabelInput {
  id?: string;
  projectId: string;
  name: string;
  color: string;
}

export interface UpdateLabelInput {
  name?: string;
  color?: string;
}

export interface CreateAttachmentInput {
  id?: string;
  taskId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  blobPath: string;
  isImage: boolean;
}

export interface UpdateAttachmentInput {
  fileName?: string;
  mime?: string;
  sizeBytes?: number;
  blobPath?: string;
  isImage?: boolean;
}

export interface UpsertTaskThreadInput {
  id?: string;
  taskId: string;
  threadId: string;
  presetName: string;
  title: string;
  liveStatus: TaskThreadLiveStatus;
}

export interface CreatePresetInput {
  id?: string;
  name: string;
  providerId: string;
  modelId: string;
  reasoningLevel: PresetReasoningLevel;
  serviceTier: PresetServiceTier | null;
  permissionMode: PresetPermissionMode;
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string;
  builtin?: boolean;
}

export interface UpdatePresetInput {
  name?: string;
  providerId?: string;
  modelId?: string;
  reasoningLevel?: PresetReasoningLevel;
  serviceTier?: PresetServiceTier | null;
  permissionMode?: PresetPermissionMode;
  environmentKind?: PresetEnvironmentKind;
  baseBranch?: string | null;
  machineId?: string | null;
  instructions?: string;
  builtin?: boolean;
}
