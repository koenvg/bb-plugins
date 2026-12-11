import { createHash, randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { CreatorBackfillReport } from "./schema";
import { z } from "zod";
import { initializeTasksSchema } from "./schema";
import { TaskDependencyError } from "./task-dependency-error.js";
import { TASKS_PAGE_DEFAULT_LIMIT, TASKS_PAGE_MAX_LIMIT } from "../shared/pagination.js";
import type { TaskSort } from "../shared/pagination.js";
import {
  ISO_DATE_PATTERN,
  PROJECT_PREFIX_PATTERN,
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
  ULID_PATTERN,
} from "../shared/contract.js";
import type { Attachment as AttachmentMetadata, PresetServiceTier } from "../shared/contract.js";
import type { StatsProject, StatsTaskInput } from "../shared/task-stats.js";
import { createTrackedThreadIndex } from "./tracked-thread-index";
import { createPullRequestLinksStore } from "./pull-request-links-store";
import { createThreadInheritanceStore } from "./thread-inheritance-store";
import type {
  Attachment,
  CreateAttachmentInput,
  CreateFolderInput,
  CreateLabelInput,
  CreatePresetInput,
  CreateProjectInput,
  CreateTaskInput,
  DeleteFolderResult,
  Folder,
  Label,
  ListTasksFilters,
  ListTasksPage,
  Preset,
  PresetEnvironmentKind,
  Project,
  Task,
  TaskDependencyState,
  TaskLabel,
  TaskStatusTransition,
  TaskThread,
  TaskThreadLiveStatus,
  UpdateAttachmentInput,
  UpdateFolderInput,
  UpdateLabelInput,
  UpdatePresetInput,
  UpdateProjectInput,
  UpdateTaskInput,
  UpdateTaskPositionInput,
  UpsertTaskThreadInput,
} from "./types";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type SqlParameter = string | number;

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const POSITION_STEP = 1024;
const MIN_POSITION_GAP = 0.000001;

interface FolderRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
  prefix: string;
  next_task_number: number;
  color: string;
  folder_id: string | null;
  linked_bb_project_id: string | null;
  created_at: string;
}

interface TaskRow {
  id: string;
  project_id: string;
  number: number;
  project_prefix: string;
  title: string;
  description: string;
  status: Task["status"];
  priority: Task["priority"];
  due_date: string | null;
  parent_task_id: string | null;
  created_by_thread_id: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

interface TaskPageRow extends TaskRow {
  cursor_priority: number;
  cursor_due_null: number;
  cursor_due_date: string;
  cursor_project_id: string;
  cursor_status: string;
  cursor_position: number;
  cursor_id: string;
}

interface DependencyRow {
  blocker_id: string;
  blocker_key: string;
  blocker_title: string;
  blocker_status: Task["status"];
  blocked_id: string;
  blocked_key: string;
  blocked_title: string;
  blocked_status: Task["status"];
}

interface TaskListRevisionRow {
  revision: number;
}

interface LabelRow {
  id: string;
  project_id: string;
  name: string;
  color: string;
}

interface TaskLabelRow {
  task_id: string;
  label_id: string;
}

interface AttachmentRow {
  id: string;
  task_id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  blob_path: string;
  is_image: number;
  created_at: string;
}

interface TaskThreadRow {
  id: string;
  task_id: string;
  thread_id: string;
  preset_name: string;
  title: string;
  live_status: TaskThreadLiveStatus;
  attached_at: string;
  updated_at: string;
}

interface PresetRow {
  id: string;
  name: string;
  provider_id: string;
  model_id: string;
  reasoning_level: string;
  service_tier: string | null;
  permission_mode: string;
  environment_kind: PresetEnvironmentKind;
  base_branch: string | null;
  machine_id: string | null;
  instructions: string;
  builtin: number;
  created_at: string;
}

const taskCursorSchema = z
  .object({
    key: z
      .object({
        dueDate: z.string(),
        dueNull: z.number().int().min(0).max(1),
        id: z.string(),
        position: z.number().finite(),
        priority: z.number().int().min(0).max(5),
        projectId: z.string(),
        status: z.string(),
      })
      .strict(),
    query: z.string().length(43),
    revision: z.number().int().nonnegative(),
    sort: z.enum(["manual", "priority", "due"]),
    version: z.literal(1),
  })
  .strict();

type TaskCursor = z.infer<typeof taskCursorSchema>;

export class TasksPageCursorError extends Error {
  readonly code: "invalid_cursor" | "cursor_query_mismatch" | "stale_cursor";
  constructor(code: "invalid_cursor" | "cursor_query_mismatch" | "stale_cursor", message: string) {
    super(message);
    this.code = code;
    this.name = "TasksPageCursorError";
  }
}

export { TaskDependencyError } from "./task-dependency-error.js";

const OPEN_STATUS_SQL = "NOT IN ('done', 'canceled')";

const isOpenStatus = function isOpenStatus(status: Task["status"]): boolean {
  return status !== "done" && status !== "canceled";
};

const normalizedFilterValues = function normalizedFilterValues(
  values: readonly string[] | undefined,
) {
  return values === undefined ? null : [...new Set(values)].toSorted();
};

const manualOrder = [
  ["cursor_project_id", "@cursorProjectId"],
  ["cursor_status", "@cursorStatus"],
  ["cursor_position", "@cursorPosition"],
  ["cursor_id", "@cursorId"],
] as const;
const priorityColumn = ["cursor_priority", "@cursorPriority"] as const;
const dueDateColumn = [
  ["cursor_due_null", "@cursorDueNull"],
  ["cursor_due_date", "@cursorDueDate"],
] as const;
const cursorColumns = {
  due: [...dueDateColumn, priorityColumn, ...manualOrder],
  manual: manualOrder,
  priority: [priorityColumn, ...dueDateColumn, ...manualOrder],
} satisfies Record<TaskSort, readonly (readonly [string, string])[]>;
const taskQueryFingerprint = function taskQueryFingerprint(
  filters: ListTasksFilters,
  sort: TaskSort,
): string {
  // Cursor fingerprints must match tokens issued before the lint migration.
  const normalized = JSON.stringify(
    Object.fromEntries([
      ["projectId", filters.projectId ?? null],
      ["statuses", normalizedFilterValues(filters.statuses)],
      ["priorities", normalizedFilterValues(filters.priorities)],
      ["labelIds", normalizedFilterValues(filters.labelIds)],
      ["activeOnly", filters.activeOnly === true],
      [
        "parentTaskId",
        filters.parentTaskId === undefined
          ? { specified: false, value: null }
          : { specified: true, value: filters.parentTaskId },
      ],
      ["search", filters.search?.trim() || null],
      ["dependency", filters.dependency],
      ["sort", sort],
    ]),
  );
  return createHash("sha256").update(normalized).digest("base64url");
};

const decodeTaskCursor = function decodeTaskCursor(value: string): TaskCursor {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf-8");
    const parsed: unknown = JSON.parse(decoded);
    const result = taskCursorSchema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }
  } catch {
    // Invalid JSON and invalid cursor fields use the same domain error.
  }
  throw new TasksPageCursorError(
    "invalid_cursor",
    "invalid task-list cursor; start again without --cursor",
  );
};

const encodeTaskCursor = function encodeTaskCursor(cursor: TaskCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf-8").toString("base64url");
};

let lastUlidMs = -1;
let lastUlidRandom = 0n;

const ULID_RANDOM_RANGE = 2n ** 80n;

const combineUlidParts = function combineUlidParts(ms: bigint, random: bigint): bigint {
  // Only 26 base-32 digits are emitted, leaving 50 bits above the random field.
  let time = BigInt.asUintN(50, ms);
  if (random < ULID_RANDOM_RANGE) {
    return time * ULID_RANDOM_RANGE + random;
  }
  let carry = random / ULID_RANDOM_RANGE;
  // Same-millisecond increments can spill into timestamp bits. Merge only the bits not set there.
  for (let place = 1n; carry > 0n; place *= 2n) {
    if (carry % 2n === 1n && (time / place) % 2n === 0n) {
      time += place;
    }
    carry /= 2n;
  }
  return time * ULID_RANDOM_RANGE + (random % ULID_RANDOM_RANGE);
};

const createUlid = function createUlid(now = Date.now()): string {
  const random =
    now === lastUlidMs ? lastUlidRandom + 1n : BigInt(`0x${randomBytes(10).toString("hex")}`);
  lastUlidMs = now;
  lastUlidRandom = random;
  let value = combineUlidParts(BigInt(now), random);

  let id = "";
  for (let index = 0; index < 26; index += 1) {
    const digit = value % 32n;
    id = ULID_ALPHABET[Number(digit)] + id;
    value /= 32n;
  }
  return id;
};

const nowIso = function nowIso(): string {
  return new Date().toISOString();
};

const createOrValidateUlid = function createOrValidateUlid(id: string | undefined): string {
  if (id === undefined) {
    return createUlid();
  }
  if (!ULID_PATTERN.test(id)) {
    throw new Error(`Invalid ULID: ${id}`);
  }
  return id;
};

const requireNonEmpty = function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${field} must not be empty`);
  }
  return trimmed;
};

const validatePrefix = function validatePrefix(prefix: string): string {
  if (!PROJECT_PREFIX_PATTERN.test(prefix)) {
    throw new Error(
      "Project prefix must be uppercase alphanumeric, start with a letter, and contain at most 10 characters",
    );
  }
  return prefix;
};

const validateDueDate = function validateDueDate(dueDate: string | null): string | null {
  if (dueDate === null) {
    return null;
  }
  if (!ISO_DATE_PATTERN.test(dueDate)) {
    throw new Error("dueDate must be an ISO date in YYYY-MM-DD format");
  }
  const parsed = new Date(`${dueDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== dueDate) {
    throw new Error("dueDate must be a valid calendar date");
  }
  return dueDate;
};

const validateLinkedBbProjectId = function validateLinkedBbProjectId(
  id: string | null,
): string | null {
  if (id !== null && !id.startsWith("proj_")) {
    throw new Error("linkedBbProjectId must be a bb proj_* id");
  }
  return id;
};

function validateThreadId(id: string): string;
function validateThreadId(id: null): null;
function validateThreadId(id: string | null): string | null;
function validateThreadId(id: string | null): string | null {
  if (id !== null && !id.startsWith("thr_")) {
    throw new Error("threadId must be a bb thr_* id");
  }
  return id;
}

const validateBlobPath = function validateBlobPath(blobPath: string): string {
  const path = requireNonEmpty(blobPath, "Attachment blobPath");
  const segments = path.split(/[\\/]/u);
  if (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/u.test(path) ||
    segments.includes("..")
  ) {
    throw new Error("Attachment blobPath must be relative to the plugin data directory");
  }
  return path;
};

const folderFromRow = function folderFromRow(row: FolderRow): Folder {
  return {
    createdAt: row.created_at,
    id: row.id,
    name: row.name,
    parentFolderId: row.parent_folder_id,
  };
};

const projectFromRow = function projectFromRow(row: ProjectRow): Project {
  return {
    color: row.color,
    createdAt: row.created_at,
    folderId: row.folder_id,
    id: row.id,
    linkedBbProjectId: row.linked_bb_project_id,
    name: row.name,
    nextTaskNumber: row.next_task_number,
    prefix: row.prefix,
  };
};

const taskFromRow = function taskFromRow(row: TaskRow): Task {
  return {
    createdAt: row.created_at,
    createdByThreadId: row.created_by_thread_id,
    description: row.description,
    dueDate: row.due_date,
    id: row.id,
    key: `${row.project_prefix}-${row.number}`,
    number: row.number,
    parentTaskId: row.parent_task_id,
    position: row.position,
    priority: row.priority,
    projectId: row.project_id,
    status: row.status,
    title: row.title,
    updatedAt: row.updated_at,
  };
};

const labelFromRow = function labelFromRow(row: LabelRow): Label {
  return {
    color: row.color,
    id: row.id,
    name: row.name,
    projectId: row.project_id,
  };
};

const taskLabelFromRow = function taskLabelFromRow(row: TaskLabelRow): TaskLabel {
  return { labelId: row.label_id, taskId: row.task_id };
};

const attachmentMetadataFromRow = function attachmentMetadataFromRow(
  row: Omit<AttachmentRow, "blob_path">,
): AttachmentMetadata {
  return {
    createdAt: row.created_at,
    fileName: row.file_name,
    id: row.id,
    isImage: row.is_image === 1,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    taskId: row.task_id,
  };
};

const attachmentFromRow = function attachmentFromRow(row: AttachmentRow): Attachment {
  return { ...attachmentMetadataFromRow(row), blobPath: row.blob_path };
};

const taskThreadFromRow = function taskThreadFromRow(row: TaskThreadRow): TaskThread {
  return {
    attachedAt: row.attached_at,
    id: row.id,
    liveStatus: row.live_status,
    presetName: row.preset_name,
    taskId: row.task_id,
    threadId: row.thread_id,
    title: row.title,
    updatedAt: row.updated_at,
  };
};

const presetFromRow = function presetFromRow(row: PresetRow): Preset {
  return {
    baseBranch: row.base_branch,
    builtin: row.builtin === 1,
    createdAt: row.created_at,
    environmentKind: row.environment_kind,
    id: row.id,
    instructions: row.instructions,
    machineId: row.machine_id,
    modelId: row.model_id,
    name: row.name,
    permissionMode: presetPermissionModeSchema.parse(row.permission_mode),
    providerId: row.provider_id,
    reasoningLevel: presetReasoningLevelSchema.parse(row.reasoning_level),
    serviceTier: row.service_tier === null ? null : presetServiceTierSchema.parse(row.service_tier),
  };
};

const validatePresetEnvironment = function validatePresetEnvironment(input: {
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
}): {
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
} {
  const baseBranch =
    input.baseBranch === null ? null : requireNonEmpty(input.baseBranch, "Preset baseBranch");
  const machineId =
    input.machineId === null ? null : requireNonEmpty(input.machineId, "Preset machineId");
  if (input.environmentKind === "project-default" && (baseBranch !== null || machineId !== null)) {
    throw new Error("Preset baseBranch and machineId require environmentKind new-worktree");
  }
  return { baseBranch, environmentKind: input.environmentKind, machineId };
};

export const escapeLike = function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
};

const taskPageFilters = function taskPageFilters(filters: ListTasksFilters) {
  const clauses: string[] = [];
  const parameters: Record<string, SqlParameter> = {};

  if (filters.projectId !== undefined) {
    clauses.push("t.project_id = @projectId");
    parameters.projectId = filters.projectId;
  }
  if (filters.statuses !== undefined) {
    if (filters.statuses.length === 0) {
      clauses.push("0 = 1");
    } else {
      const names = filters.statuses.map((status, index) => {
        const name = `status${index}`;
        parameters[name] = status;
        return `@${name}`;
      });
      clauses.push(`t.status IN (${names.join(", ")})`);
    }
  }
  if (filters.priorities !== undefined) {
    if (filters.priorities.length === 0) {
      clauses.push("0 = 1");
    } else {
      const names = filters.priorities.map((priority, index) => {
        const name = `priority${index}`;
        parameters[name] = priority;
        return `@${name}`;
      });
      clauses.push(`t.priority IN (${names.join(", ")})`);
    }
  }
  if (filters.labelIds !== undefined) {
    if (filters.labelIds.length === 0) {
      clauses.push("0 = 1");
    } else {
      const names = filters.labelIds.map((labelId, index) => {
        const name = `label${index}`;
        parameters[name] = labelId;
        return `@${name}`;
      });
      clauses.push(`EXISTS (
        SELECT 1 FROM task_labels tl
        WHERE tl.task_id = t.id AND tl.label_id IN (${names.join(", ")})
      )`);
    }
  }
  if (filters.activeOnly === true) {
    clauses.push(`EXISTS (
      SELECT 1 FROM task_threads tt
      WHERE tt.task_id = t.id AND tt.live_status IN ('starting', 'working')
    )`);
  }
  if (filters.parentTaskId !== undefined) {
    if (filters.parentTaskId === null) {
      clauses.push("t.parent_task_id IS NULL");
    } else {
      clauses.push("t.parent_task_id = @parentTaskId");
      parameters.parentTaskId = filters.parentTaskId;
    }
  }
  const search = filters.search?.trim();
  if (search) {
    clauses.push(
      search
        .split(/\s+/u)
        .map((term, index) => {
          const name = `search${index}`;
          parameters[name] = `%${escapeLike(term)}%`;
          return `(
            t.title LIKE @${name} ESCAPE '\\'
            OR t.description LIKE @${name} ESCAPE '\\'
            OR (p.prefix || '-' || t.number) LIKE @${name} ESCAPE '\\'
          )`;
        })
        .join(" AND "),
    );
  }

  if (filters.dependency !== undefined) {
    const openBlocker = `EXISTS (
      SELECT 1 FROM task_dependencies d
      JOIN tasks b ON b.id = d.blocker_task_id
      WHERE d.blocked_task_id = t.id AND b.status ${OPEN_STATUS_SQL}
    )`;
    clauses.push(filters.dependency === "blocked" ? openBlocker : `NOT ${openBlocker}`);
  }
  return { clauses, parameters };
};

export interface TasksStoreOptions {
  onTasksUnblocked?: (taskIds: readonly string[]) => void;
  onCreatorBackfill?: (report: CreatorBackfillReport) => void;
}

export const createTasksStore = function createTasksStore(
  db: PluginDatabase,
  options: TasksStoreOptions = {},
) {
  const backfill = initializeTasksSchema(db);
  if (backfill) {
    options.onCreatorBackfill?.(backfill);
  }

  const getFolderRow = db.prepare<[string], FolderRow>("SELECT * FROM folders WHERE id = ?");
  const getProjectRow = db.prepare<[string], ProjectRow>("SELECT * FROM projects WHERE id = ?");
  const taskSelect = `
    SELECT t.*, p.prefix AS project_prefix
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
  `;
  const getTaskRow = db.prepare<[string], TaskRow>(`${taskSelect} WHERE t.id = ?`);
  const taskStatusTransitions = db.prepare<[string], TaskStatusTransition>(`
    SELECT id, task_id AS taskId, from_status AS fromStatus,
      to_status AS toStatus, changed_at AS changedAt
    FROM task_status_transitions WHERE task_id = ? ORDER BY id ASC
  `);
  const getLabelRow = db.prepare<[string], LabelRow>("SELECT * FROM labels WHERE id = ?");
  const getAttachmentRow = db.prepare<[string], AttachmentRow>(
    "SELECT * FROM attachments WHERE id = ?",
  );
  const getTaskThreadRow = db.prepare<[string], TaskThreadRow>(
    "SELECT * FROM task_threads WHERE id = ?",
  );
  const getPresetRow = db.prepare<[string], PresetRow>("SELECT * FROM presets WHERE id = ?");

  const getFolder = function getFolder(id: string): Folder | undefined {
    const row = getFolderRow.get(id);
    return row ? folderFromRow(row) : undefined;
  };

  const requireFolder = function requireFolder(id: string): Folder {
    const folder = getFolder(id);
    if (!folder) {
      throw new Error(`Folder not found: ${id}`);
    }
    return folder;
  };

  const validateFolderParent = function validateFolderParent(
    folderId: string | null,
    ownId?: string,
  ): void {
    if (folderId === null) {
      return;
    }
    if (folderId === ownId) {
      throw new Error("A folder cannot contain itself");
    }
    const parent = requireFolder(folderId);
    if (parent.parentFolderId !== null) {
      throw new Error("Folders support at most one level of nesting");
    }
    if (ownId) {
      const hasChildren = db
        .prepare<[string], { found: number }>(
          "SELECT 1 AS found FROM folders WHERE parent_folder_id = ? LIMIT 1",
        )
        .get(ownId);
      if (hasChildren) {
        throw new Error("A folder with children cannot be nested");
      }
    }
  };

  const createFolder = function createFolder(input: CreateFolderInput): Folder {
    const id = createOrValidateUlid(input.id);
    const parentFolderId = input.parentFolderId ?? null;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string, string | null, string]>(
      "INSERT INTO folders (id, name, parent_folder_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, requireNonEmpty(input.name, "Folder name"), parentFolderId, nowIso());
    return requireFolder(id);
  };

  const listFolders = function listFolders(): Folder[] {
    return db
      .prepare<[], FolderRow>(
        "SELECT * FROM folders ORDER BY parent_folder_id IS NOT NULL, name COLLATE NOCASE, id",
      )
      .all()
      .map(folderFromRow);
  };

  const updateFolder = function updateFolder(id: string, input: UpdateFolderInput): Folder {
    const current = requireFolder(id);
    const parentFolderId =
      input.parentFolderId === undefined ? current.parentFolderId : input.parentFolderId;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string | null, string]>(
      "UPDATE folders SET name = ?, parent_folder_id = ? WHERE id = ?",
    ).run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Folder name"),
      parentFolderId,
      id,
    );
    return requireFolder(id);
  };

  const selectFolderProjectIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const selectChildFolderIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM folders WHERE parent_folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const deleteFolderRow = db.prepare<[string]>("DELETE FROM folders WHERE id = ?");

  const deleteFolderTransaction = db.transaction((id: string): DeleteFolderResult => {
    const movedProjectIds = selectFolderProjectIds.all(id).map((row) => row.id);
    const movedFolderIds = selectChildFolderIds.all(id).map((row) => row.id);
    const deleted = deleteFolderRow.run(id).changes > 0;
    return deleted
      ? { deleted, movedFolderIds, movedProjectIds }
      : { deleted, movedFolderIds: [], movedProjectIds: [] };
  });

  const deleteFolder = function deleteFolder(id: string): DeleteFolderResult {
    return deleteFolderTransaction(id);
  };

  const getProject = function getProject(id: string): Project | undefined {
    const row = getProjectRow.get(id);
    return row ? projectFromRow(row) : undefined;
  };

  const requireProject = function requireProject(id: string): Project {
    const project = getProject(id);
    if (!project) {
      throw new Error(`Project not found: ${id}`);
    }
    return project;
  };

  const createProject = function createProject(input: CreateProjectInput): Project {
    const id = createOrValidateUlid(input.id);
    const folderId = input.folderId ?? null;
    if (folderId !== null) {
      requireFolder(folderId);
    }
    db.prepare<[string, string, string, string, string | null, string | null, string]>(
      `
      INSERT INTO projects
        (id, name, prefix, next_task_number, color, folder_id, linked_bb_project_id, created_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?)
    `,
    ).run(
      id,
      requireNonEmpty(input.name, "Project name"),
      validatePrefix(input.prefix),
      requireNonEmpty(input.color, "Project color"),
      folderId,
      validateLinkedBbProjectId(input.linkedBbProjectId ?? null),
      nowIso(),
    );
    return requireProject(id);
  };

  const listProjects = function listProjects(folderId?: string | null): Project[] {
    if (folderId === undefined) {
      return db
        .prepare<[], ProjectRow>("SELECT * FROM projects ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(projectFromRow);
    }
    const rows =
      folderId === null
        ? db
            .prepare<[], ProjectRow>(
              "SELECT * FROM projects WHERE folder_id IS NULL ORDER BY name COLLATE NOCASE, id",
            )
            .all()
        : db
            .prepare<[string], ProjectRow>(
              "SELECT * FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id",
            )
            .all(folderId);
    return rows.map(projectFromRow);
  };

  const updateProject = function updateProject(id: string, input: UpdateProjectInput): Project {
    const current = requireProject(id);
    const folderId = input.folderId === undefined ? current.folderId : input.folderId;
    if (folderId !== null) {
      requireFolder(folderId);
    }
    db.prepare<[string, string, string, string | null, string | null, string]>(
      `
      UPDATE projects
      SET name = ?, prefix = ?, color = ?, folder_id = ?, linked_bb_project_id = ?
      WHERE id = ?
    `,
    ).run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Project name"),
      input.prefix === undefined ? current.prefix : validatePrefix(input.prefix),
      input.color === undefined ? current.color : requireNonEmpty(input.color, "Project color"),
      folderId,
      input.linkedBbProjectId === undefined
        ? current.linkedBbProjectId
        : validateLinkedBbProjectId(input.linkedBbProjectId),
      id,
    );
    return requireProject(id);
  };

  const trackedThreads = createTrackedThreadIndex(db);

  const transaction = function transaction<T>(operation: () => T): T {
    try {
      return db.transaction(operation)();
    } catch (error) {
      trackedThreads.invalidate();
      throw error;
    }
  };

  const deleteProject = function deleteProject(id: string): boolean {
    const deleted = db.prepare<[string]>("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
    if (deleted) {
      trackedThreads.invalidate();
    }
    return deleted;
  };

  const getTask = function getTask(id: string): Task | undefined {
    const row = getTaskRow.get(id);
    return row ? taskFromRow(row) : undefined;
  };

  const listTaskStatusTransitions = function listTaskStatusTransitions(
    taskId: string,
  ): TaskStatusTransition[] {
    return taskStatusTransitions.all(taskId);
  };

  const readTaskStatsInputs = db.transaction(
    (
      projectId?: string,
    ): {
      tasks: StatsTaskInput[];
      projects: StatsProject[];
    } => {
      const parameters = projectId === undefined ? [] : [projectId];
      const projects = db
        .prepare<string[], StatsProject>(`
        SELECT id, name, color FROM projects ${projectId === undefined ? "" : "WHERE id = ?"}
        ORDER BY name COLLATE NOCASE, id
      `)
        .all(...parameters);
      type StatsHistoryRow = Omit<StatsTaskInput, "transitions"> &
        (
          | { transitionId: null; fromStatus: null; toStatus: null; changedAt: null }
          | {
              transitionId: number;
              fromStatus: TaskStatusTransition["fromStatus"];
              toStatus: TaskStatusTransition["toStatus"];
              changedAt: string;
            }
        );
      const rows = db
        .prepare<string[], StatsHistoryRow>(`
        SELECT t.id, p.prefix || '-' || t.number AS key, t.title,
          t.project_id AS projectId, t.priority, t.status,
          h.id AS transitionId, h.from_status AS fromStatus,
          h.to_status AS toStatus, h.changed_at AS changedAt
        FROM tasks t JOIN projects p ON p.id = t.project_id
        LEFT JOIN task_status_transitions h ON h.task_id = t.id
        ${projectId === undefined ? "" : "WHERE t.project_id = ?"}
        ORDER BY t.id, h.id ASC
      `)
        .all(...parameters);
      const tasks = new Map<string, StatsTaskInput & { transitions: TaskStatusTransition[] }>();
      for (const row of rows) {
        let task = tasks.get(row.id);
        if (!task) {
          const { id, key, title, projectId: taskProjectId, priority, status } = row;
          task = { id, key, priority, projectId: taskProjectId, status, title, transitions: [] };
          tasks.set(id, task);
        }
        if (row.transitionId !== null) {
          task.transitions.push({
            changedAt: row.changedAt,
            fromStatus: row.fromStatus,
            id: row.transitionId,
            taskId: row.id,
            toStatus: row.toStatus,
          });
        }
      }
      return { projects, tasks: [...tasks.values()] };
    },
  );

  const getTaskByKeyRow = db.prepare<[string, number], TaskRow>(
    `${taskSelect} WHERE p.prefix = ? COLLATE NOCASE AND t.number = ?`,
  );

  const getTaskByKey = function getTaskByKey(key: string): Task | undefined {
    const match = /^(?<prefix>[A-Za-z][A-Za-z0-9]{0,9})-(?<number>\d+)$/u.exec(key.trim());
    if (!match) {
      return undefined;
    }
    const [, prefix, number] = match;
    if (prefix === undefined || number === undefined) {
      return undefined;
    }
    const row = getTaskByKeyRow.get(prefix, Number(number));
    return row ? taskFromRow(row) : undefined;
  };

  const requireTask = function requireTask(id: string): Task {
    const task = getTask(id);
    if (!task) {
      throw new Error(`Task not found: ${id}`);
    }
    return task;
  };

  const validateTaskParent = function validateTaskParent(
    projectId: string,
    parentTaskId: string | null,
    ownId?: string,
  ): void {
    if (parentTaskId === null) {
      return;
    }
    if (parentTaskId === ownId) {
      throw new Error("A task cannot be its own parent");
    }
    const parent = requireTask(parentTaskId);
    if (parent.projectId !== projectId) {
      throw new Error("A sub-task must belong to the same project as its parent");
    }
    if (parent.parentTaskId !== null) {
      throw new Error("Tasks support at most one level of sub-tasks");
    }
    if (ownId) {
      const hasChildren = db
        .prepare<[string], { found: number }>(
          "SELECT 1 AS found FROM tasks WHERE parent_task_id = ? LIMIT 1",
        )
        .get(ownId);
      if (hasChildren) {
        throw new Error("A task with sub-tasks cannot itself become a sub-task");
      }
    }
  };

  const createTaskTransaction = db.transaction((input: CreateTaskInput): Task => {
    const project = requireProject(input.projectId);
    const id = createOrValidateUlid(input.id);
    const status = input.status ?? "backlog";
    const creatorThreadId = validateThreadId(input.createdByThreadId ?? null);
    const parentTaskId = input.parentTaskId ?? null;
    validateTaskParent(project.id, parentTaskId, id);
    const position =
      db
        .prepare<[string, Task["status"]], { position: number }>(
          `
          SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
          FROM tasks WHERE project_id = ? AND status = ?
        `,
        )
        .get(project.id, status)?.position ?? POSITION_STEP;
    const createdAt = nowIso();

    const allocated = db
      .prepare<[string, number]>(
        `
        UPDATE projects
        SET next_task_number = next_task_number + 1
        WHERE id = ? AND next_task_number = ?
      `,
      )
      .run(project.id, project.nextTaskNumber);
    if (allocated.changes !== 1) {
      throw new Error(`Could not allocate the next task number for ${project.id}`);
    }

    db.prepare<
      [
        string,
        string,
        number,
        string,
        string,
        Task["status"],
        Task["priority"],
        string | null,
        string | null,
        number,
        string,
        string,
      ]
    >(
      `
      INSERT INTO tasks (
        id, project_id, number, title, description, status, priority, due_date,
        parent_task_id, position, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      project.id,
      project.nextTaskNumber,
      requireNonEmpty(input.title, "Task title"),
      input.description ?? "",
      status,
      input.priority ?? "none",
      validateDueDate(input.dueDate ?? null),
      parentTaskId,
      position,
      createdAt,
      createdAt,
    );
    if (creatorThreadId) {
      db.prepare<[string, string]>("UPDATE tasks SET created_by_thread_id = ? WHERE id = ?").run(
        creatorThreadId,
        id,
      );
    }
    return requireTask(id);
  });

  const createTask = function createTask(input: CreateTaskInput): Task {
    return createTaskTransaction(input);
  };

  const listTasksPage = function listTasksPage(filters: ListTasksFilters = {}): ListTasksPage {
    const { clauses, parameters } = taskPageFilters(filters);

    const limit = filters.limit ?? TASKS_PAGE_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > TASKS_PAGE_MAX_LIMIT) {
      throw new Error(`Task page limit must be an integer from 1 to ${TASKS_PAGE_MAX_LIMIT}`);
    }
    const sort = filters.sort ?? "manual";
    const query = taskQueryFingerprint(filters, sort);
    const cursor = filters.cursor === undefined ? null : decodeTaskCursor(filters.cursor);
    if (cursor !== null && cursor.sort !== sort) {
      throw new TasksPageCursorError(
        "cursor_query_mismatch",
        "task-list cursor does not match --sort; start again without --cursor",
      );
    }
    if (cursor !== null && cursor.query !== query) {
      throw new TasksPageCursorError(
        "cursor_query_mismatch",
        "task-list cursor does not match the current filters; start again without --cursor",
      );
    }

    const order =
      sort === "manual" || sort === "priority" ? cursorColumns[sort] : cursorColumns.due;
    const orderBy = order.map(([column]) => column).join(", ");
    const cursorWhere =
      cursor === null
        ? ""
        : `WHERE (${orderBy}) > (${order.map(([, parameter]) => parameter).join(", ")})`;
    if (cursor !== null) {
      parameters.cursorPriority = cursor.key.priority;
      parameters.cursorDueNull = cursor.key.dueNull;
      parameters.cursorDueDate = cursor.key.dueDate;
      parameters.cursorProjectId = cursor.key.projectId;
      parameters.cursorStatus = cursor.key.status;
      parameters.cursorPosition = cursor.key.position;
      parameters.cursorId = cursor.key.id;
    }
    parameters.pageLimit = limit + 1;
    const filteredWhere = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const readPage = db.transaction((): ListTasksPage => {
      const revision = db
        .prepare<[], TaskListRevisionRow>("SELECT revision FROM task_list_revision WHERE id = 1")
        .get()?.revision;
      if (revision === undefined) {
        throw new Error("Task-list revision state is unavailable");
      }
      if (cursor !== null && cursor.revision !== revision) {
        throw new TasksPageCursorError(
          "stale_cursor",
          "task-list data changed after this cursor was issued; restart pagination without --cursor",
        );
      }

      const rows = db
        .prepare<Record<string, SqlParameter>, TaskPageRow>(
          `
            WITH filtered_tasks AS (
              SELECT
                t.*,
                p.prefix AS project_prefix,
                CASE t.priority
                  WHEN 'urgent' THEN 0
                  WHEN 'high' THEN 1
                  WHEN 'medium' THEN 2
                  WHEN 'low' THEN 3
                  WHEN 'none' THEN 4
                  ELSE 5
                END AS cursor_priority,
                CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END AS cursor_due_null,
                COALESCE(t.due_date, '') AS cursor_due_date,
                t.project_id AS cursor_project_id,
                t.status AS cursor_status,
                t.position AS cursor_position,
                t.id AS cursor_id
              FROM tasks t
              JOIN projects p ON p.id = t.project_id
              ${filteredWhere}
            )
            SELECT *
            FROM filtered_tasks
            ${cursorWhere}
            ORDER BY ${orderBy}
            LIMIT @pageLimit
          `,
        )
        .all(parameters);
      const hasMore = rows.length > limit;
      const pageRows = rows.slice(0, limit);
      const last = pageRows.at(-1);
      return {
        nextCursor:
          hasMore && last !== undefined
            ? encodeTaskCursor({
                key: {
                  dueDate: last.cursor_due_date,
                  dueNull: last.cursor_due_null,
                  id: last.cursor_id,
                  position: last.cursor_position,
                  priority: last.cursor_priority,
                  projectId: last.cursor_project_id,
                  status: last.cursor_status,
                },
                query,
                revision,
                sort,
                version: 1,
              })
            : null,
        tasks: pageRows.map(taskFromRow),
      };
    });

    return readPage();
  };

  const listTasks = function listTasks(filters: ListTasksFilters = {}): Task[] {
    const unpagedFilters: ListTasksFilters = { ...filters };
    delete unpagedFilters.limit;
    delete unpagedFilters.cursor;
    const tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = listTasksPage({
        ...unpagedFilters,
        limit: TASKS_PAGE_MAX_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return tasks;
  };

  const listSubtasks = function listSubtasks(parentTaskId: string): Task[] {
    requireTask(parentTaskId);
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        WHERE t.parent_task_id = ?
        ORDER BY t.position, t.created_at, t.id
      `,
      )
      .all(parentTaskId)
      .map(taskFromRow);
  };

  const selectNewlyReadyTaskIds = db.prepare<[string], { id: string }>(
    `
    SELECT d.blocked_task_id AS id
    FROM task_dependencies d
    WHERE d.blocker_task_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM task_dependencies other
        JOIN tasks b ON b.id = other.blocker_task_id
        WHERE other.blocked_task_id = d.blocked_task_id
          AND b.status ${OPEN_STATUS_SQL}
      )
    ORDER BY d.blocked_task_id
  `,
  );

  const publishUnblockedTasks = function publishUnblockedTasks(before: Task, after: Task): void {
    if (!isOpenStatus(before.status) || isOpenStatus(after.status)) {
      return;
    }
    const taskIds = selectNewlyReadyTaskIds.all(after.id).map((row) => row.id);
    if (taskIds.length > 0) {
      options.onTasksUnblocked?.(taskIds);
    }
  };

  const updateTaskTransaction = db.transaction((id: string, input: UpdateTaskInput): Task => {
    const current = requireTask(id);
    const status = input.status ?? current.status;
    const parentTaskId =
      input.parentTaskId === undefined ? current.parentTaskId : input.parentTaskId;
    validateTaskParent(current.projectId, parentTaskId, id);

    let { position } = current;
    if (status !== current.status) {
      position =
        db
          .prepare<[string, Task["status"]], { position: number }>(
            `
              SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
              FROM tasks WHERE project_id = ? AND status = ?
            `,
          )
          .get(current.projectId, status)?.position ?? POSITION_STEP;
    }

    db.prepare<
      [
        string,
        string,
        Task["status"],
        Task["priority"],
        string | null,
        string | null,
        number,
        string,
        string,
      ]
    >(
      `
        UPDATE tasks SET
          title = ?, description = ?, status = ?, priority = ?, due_date = ?,
          parent_task_id = ?, position = ?, updated_at = ?
        WHERE id = ?
      `,
    ).run(
      input.title === undefined ? current.title : requireNonEmpty(input.title, "Task title"),
      input.description ?? current.description,
      status,
      input.priority ?? current.priority,
      input.dueDate === undefined ? current.dueDate : validateDueDate(input.dueDate),
      parentTaskId,
      position,
      nowIso(),
      id,
    );
    const updated = requireTask(id);
    publishUnblockedTasks(current, updated);
    return updated;
  });

  const updateTask = function updateTask(id: string, input: UpdateTaskInput): Task {
    return updateTaskTransaction(id, input);
  };

  const renormalizeColumn = function renormalizeColumn(
    projectId: string,
    status: Task["status"],
    excludedTaskId: string,
  ): void {
    const rows = db
      .prepare<[string, Task["status"], string], { id: string }>(
        `
        SELECT id FROM tasks
        WHERE project_id = ? AND status = ? AND id <> ?
        ORDER BY position, id
      `,
      )
      .all(projectId, status, excludedTaskId);
    const update = db.prepare<[number, string]>("UPDATE tasks SET position = ? WHERE id = ?");
    for (const [index, row] of rows.entries()) {
      update.run((index + 1) * POSITION_STEP, row.id);
    }
  };

  const updatePositionTransaction = db.transaction(
    (id: string, input: UpdateTaskPositionInput): Task => {
      const task = requireTask(id);
      if (input.beforeTaskId === id || input.afterTaskId === id) {
        throw new Error("A task cannot be its own reorder neighbor");
      }

      const readNeighbor = (neighborId: string | null | undefined): Task | undefined => {
        if (neighborId === null || neighborId === undefined) {
          return;
        }
        const neighbor = requireTask(neighborId);
        if (neighbor.projectId !== task.projectId || neighbor.status !== input.status) {
          throw new Error("Reorder neighbors must be in the destination project and status");
        }
        return neighbor;
      };

      let before = readNeighbor(input.beforeTaskId);
      let after = readNeighbor(input.afterTaskId);
      if (before && after && before.position >= after.position) {
        throw new Error("The before neighbor must sort before the after neighbor");
      }

      const gapIsExhausted =
        after !== undefined && after.position - (before?.position ?? 0) <= MIN_POSITION_GAP;
      if (gapIsExhausted) {
        renormalizeColumn(task.projectId, input.status, id);
        before = readNeighbor(input.beforeTaskId);
        after = readNeighbor(input.afterTaskId);
      }

      let position: number;
      if (before && after) {
        position = (before.position + after.position) / 2;
      } else if (before) {
        position = before.position + POSITION_STEP;
      } else if (after) {
        position = after.position / 2;
      } else {
        position =
          db
            .prepare<[string, Task["status"], string], { position: number }>(
              `
              SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
              FROM tasks WHERE project_id = ? AND status = ? AND id <> ?
            `,
            )
            .get(task.projectId, input.status, id)?.position ?? POSITION_STEP;
      }

      db.prepare<[Task["status"], number, string, string]>(
        `
        UPDATE tasks SET status = ?, position = ?, updated_at = ? WHERE id = ?
      `,
      ).run(input.status, position, nowIso(), id);
      const moved = requireTask(id);
      publishUnblockedTasks(task, moved);
      return moved;
    },
  );

  const updatePosition = function updatePosition(id: string, input: UpdateTaskPositionInput): Task {
    return updatePositionTransaction(id, input);
  };

  const deleteTask = function deleteTask(id: string): boolean {
    const deleted = db.prepare<[string]>("DELETE FROM tasks WHERE id = ?").run(id).changes > 0;
    if (deleted) {
      trackedThreads.invalidate();
    }
    return deleted;
  };

  const findBlockerChain = db.prepare<{ blocker: string; blocked: string }, { path: string }>(
    `
    WITH RECURSIVE chain(task_id, path) AS (
      SELECT @blocker, @blocker
      UNION
      SELECT d.blocker_task_id, d.blocker_task_id || ',' || chain.path
      FROM task_dependencies d
      JOIN chain ON d.blocked_task_id = chain.task_id
      WHERE instr(chain.path, d.blocker_task_id) = 0
    )
    SELECT path FROM chain WHERE task_id = @blocked LIMIT 1
  `,
  );

  const addTaskDependencyTransaction = db.transaction(
    (blockerTaskId: string, blockedTaskId: string): boolean => {
      const blocker = requireTask(blockerTaskId);
      const blocked = requireTask(blockedTaskId);
      if (blocker.id === blocked.id) {
        throw new TaskDependencyError(
          "dependency_self",
          `A task cannot block itself: ${blocker.key}`,
        );
      }
      const chain = findBlockerChain.get({
        blocked: blocked.id,
        blocker: blocker.id,
      });
      if (chain) {
        const keys = chain.path.split(",").map((id) => requireTask(id).key);
        throw new TaskDependencyError(
          "dependency_cycle",
          `${blocker.key} cannot block ${blocked.key}: this makes a cycle (${[
            ...keys,
            blocked.key,
          ].join(" blocks ")})`,
        );
      }
      return (
        db
          .prepare<[string, string, string]>(
            `
            INSERT INTO task_dependencies (blocker_task_id, blocked_task_id, created_at)
            VALUES (?, ?, ?)
            ON CONFLICT (blocker_task_id, blocked_task_id) DO NOTHING
          `,
          )
          .run(blocker.id, blocked.id, nowIso()).changes > 0
      );
    },
  );

  const addTaskDependency = function addTaskDependency(
    blockerTaskId: string,
    blockedTaskId: string,
  ): boolean {
    return addTaskDependencyTransaction(blockerTaskId, blockedTaskId);
  };

  const removeTaskDependency = function removeTaskDependency(
    blockerTaskId: string,
    blockedTaskId: string,
  ): boolean {
    return (
      db
        .prepare<[string, string]>(
          "DELETE FROM task_dependencies WHERE blocker_task_id = ? AND blocked_task_id = ?",
        )
        .run(blockerTaskId, blockedTaskId).changes > 0
    );
  };

  const listBlockers = function listBlockers(taskId: string): Task[] {
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        JOIN task_dependencies d ON d.blocker_task_id = t.id
        WHERE d.blocked_task_id = ?
        ORDER BY p.prefix, t.number
      `,
      )
      .all(taskId)
      .map(taskFromRow);
  };

  const listBlockedTasks = function listBlockedTasks(taskId: string): Task[] {
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        JOIN task_dependencies d ON d.blocked_task_id = t.id
        WHERE d.blocker_task_id = ?
        ORDER BY p.prefix, t.number
      `,
      )
      .all(taskId)
      .map(taskFromRow);
  };

  const dependencyState = function dependencyState(
    taskIds: readonly string[],
  ): Map<string, TaskDependencyState> {
    const states = new Map<string, TaskDependencyState>();
    for (const taskId of taskIds) {
      states.set(taskId, {
        blockedBy: [],
        blocks: [],
        openBlockedIds: [],
        openBlockerIds: [],
      });
    }
    for (let offset = 0; offset < taskIds.length; offset += 500) {
      const ids = taskIds.slice(offset, offset + 500);
      if (ids.length === 0) {
        continue;
      }
      const placeholders = ids.map(() => "?").join(", ");
      const rows = db
        .prepare<string[], DependencyRow>(
          `
          SELECT
            b.id AS blocker_id,
            bp.prefix || '-' || b.number AS blocker_key,
            b.title AS blocker_title,
            b.status AS blocker_status,
            t.id AS blocked_id,
            tp.prefix || '-' || t.number AS blocked_key,
            t.title AS blocked_title,
            t.status AS blocked_status
          FROM task_dependencies d
          JOIN tasks b ON b.id = d.blocker_task_id
          JOIN projects bp ON bp.id = b.project_id
          JOIN tasks t ON t.id = d.blocked_task_id
          JOIN projects tp ON tp.id = t.project_id
          WHERE d.blocked_task_id IN (${placeholders})
            OR d.blocker_task_id IN (${placeholders})
          ORDER BY d.created_at, d.blocker_task_id, d.blocked_task_id
        `,
        )
        .all(...ids, ...ids);
      for (const row of rows) {
        const blocked = states.get(row.blocked_id);
        if (blocked && !blocked.blockedBy.some((r) => r.id === row.blocker_id)) {
          blocked.blockedBy.push({
            id: row.blocker_id,
            key: row.blocker_key,
            status: row.blocker_status,
            title: row.blocker_title,
          });
          if (isOpenStatus(row.blocker_status)) {
            blocked.openBlockerIds.push(row.blocker_id);
          }
        }
        const blocker = states.get(row.blocker_id);
        if (blocker && !blocker.blocks.some((r) => r.id === row.blocked_id)) {
          blocker.blocks.push({
            id: row.blocked_id,
            key: row.blocked_key,
            status: row.blocked_status,
            title: row.blocked_title,
          });
          if (isOpenStatus(row.blocker_status) && isOpenStatus(row.blocked_status)) {
            blocker.openBlockedIds.push(row.blocked_id);
          }
        }
      }
    }
    return states;
  };

  const getLabel = function getLabel(id: string): Label | undefined {
    const row = getLabelRow.get(id);
    return row ? labelFromRow(row) : undefined;
  };

  const requireLabel = function requireLabel(id: string): Label {
    const label = getLabel(id);
    if (!label) {
      throw new Error(`Label not found: ${id}`);
    }
    return label;
  };

  const createLabel = function createLabel(input: CreateLabelInput): Label {
    const id = createOrValidateUlid(input.id);
    requireProject(input.projectId);
    db.prepare<[string, string, string, string]>(
      `
      INSERT INTO labels (id, project_id, name, color) VALUES (?, ?, ?, ?)
    `,
    ).run(
      id,
      input.projectId,
      requireNonEmpty(input.name, "Label name"),
      requireNonEmpty(input.color, "Label color"),
    );
    return requireLabel(id);
  };

  const listLabels = function listLabels(projectId: string): Label[] {
    return db
      .prepare<[string], LabelRow>(
        "SELECT * FROM labels WHERE project_id = ? ORDER BY name COLLATE NOCASE, id",
      )
      .all(projectId)
      .map(labelFromRow);
  };

  const updateLabel = function updateLabel(id: string, input: UpdateLabelInput): Label {
    const current = requireLabel(id);
    db.prepare<[string, string, string]>("UPDATE labels SET name = ?, color = ? WHERE id = ?").run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Label name"),
      input.color === undefined ? current.color : requireNonEmpty(input.color, "Label color"),
      id,
    );
    return requireLabel(id);
  };

  const deleteLabel = function deleteLabel(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM labels WHERE id = ?").run(id).changes > 0;
  };

  const addTaskLabel = function addTaskLabel(taskId: string, labelId: string): TaskLabel {
    const task = requireTask(taskId);
    const label = requireLabel(labelId);
    if (task.projectId !== label.projectId) {
      throw new Error("A task can only use labels from its own project");
    }
    db.prepare<[string, string]>(
      `
      INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)
      ON CONFLICT (task_id, label_id) DO NOTHING
    `,
    ).run(taskId, labelId);
    return { labelId, taskId };
  };

  const removeTaskLabel = function removeTaskLabel(taskId: string, labelId: string): boolean {
    return (
      db
        .prepare<[string, string]>("DELETE FROM task_labels WHERE task_id = ? AND label_id = ?")
        .run(taskId, labelId).changes > 0
    );
  };

  const listTaskLabels = function listTaskLabels(taskId: string): TaskLabel[] {
    return db
      .prepare<[string], TaskLabelRow>(
        "SELECT task_id, label_id FROM task_labels WHERE task_id = ? ORDER BY label_id",
      )
      .all(taskId)
      .map(taskLabelFromRow);
  };

  const listLabelsForTask = function listLabelsForTask(taskId: string): Label[] {
    return db
      .prepare<[string], LabelRow>(
        `
        SELECT l.* FROM labels l
        JOIN task_labels tl ON tl.label_id = l.id
        WHERE tl.task_id = ?
        ORDER BY l.name COLLATE NOCASE, l.id
      `,
      )
      .all(taskId)
      .map(labelFromRow);
  };

  const getAttachment = function getAttachment(id: string): Attachment | undefined {
    const row = getAttachmentRow.get(id);
    return row ? attachmentFromRow(row) : undefined;
  };

  const requireAttachment = function requireAttachment(id: string): Attachment {
    const attachment = getAttachment(id);
    if (!attachment) {
      throw new Error(`Attachment not found: ${id}`);
    }
    return attachment;
  };

  const createAttachment = function createAttachment(input: CreateAttachmentInput): Attachment {
    requireTask(input.taskId);
    const id = createOrValidateUlid(input.id);
    db.prepare<[string, string, string, string, number, string, number, string]>(
      `
      INSERT INTO attachments (
        id, task_id, file_name, mime, size_bytes, blob_path, is_image, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      input.taskId,
      requireNonEmpty(input.fileName, "Attachment fileName"),
      requireNonEmpty(input.mime, "Attachment mime"),
      input.sizeBytes,
      validateBlobPath(input.blobPath),
      input.isImage ? 1 : 0,
      nowIso(),
    );
    return requireAttachment(id);
  };

  function listTaskAttachments(taskId: string): AttachmentMetadata[];
  function listTaskAttachments(taskId: string, options: { includeBlobPath: true }): Attachment[];
  function listTaskAttachments(
    taskId: string,
    attachmentOptions?: { includeBlobPath: true },
  ): AttachmentMetadata[] | Attachment[] {
    const sql = `
      SELECT id, task_id, file_name, mime, size_bytes, is_image, created_at
        ${attachmentOptions?.includeBlobPath ? ", blob_path" : ""}
      FROM attachments WHERE task_id = ? ORDER BY created_at, id
    `;
    if (attachmentOptions?.includeBlobPath) {
      return db.prepare<[string], AttachmentRow>(sql).all(taskId).map(attachmentFromRow);
    }
    return db
      .prepare<[string], Omit<AttachmentRow, "blob_path">>(sql)
      .all(taskId)
      .map(attachmentMetadataFromRow);
  }

  const listAttachmentsForTask = function listAttachmentsForTask(taskId: string): Attachment[] {
    return listTaskAttachments(taskId, { includeBlobPath: true });
  };
  const updateAttachment = function updateAttachment(
    id: string,
    input: UpdateAttachmentInput,
  ): Attachment {
    const current = requireAttachment(id);
    db.prepare<[string, string, number, string, number, string]>(
      `
      UPDATE attachments
      SET file_name = ?, mime = ?, size_bytes = ?, blob_path = ?, is_image = ?
      WHERE id = ?
    `,
    ).run(
      input.fileName === undefined
        ? current.fileName
        : requireNonEmpty(input.fileName, "Attachment fileName"),
      input.mime === undefined ? current.mime : requireNonEmpty(input.mime, "Attachment mime"),
      input.sizeBytes ?? current.sizeBytes,
      input.blobPath === undefined ? current.blobPath : validateBlobPath(input.blobPath),
      (input.isImage ?? current.isImage) ? 1 : 0,
      id,
    );
    return requireAttachment(id);
  };

  const deleteAttachment = function deleteAttachment(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM attachments WHERE id = ?").run(id).changes > 0;
  };

  const getTaskThread = function getTaskThread(id: string): TaskThread | undefined {
    const row = getTaskThreadRow.get(id);
    return row ? taskThreadFromRow(row) : undefined;
  };

  const getTaskThreadByThreadId = function getTaskThreadByThreadId(
    taskId: string,
    threadId: string,
  ): TaskThread | undefined {
    const row = db
      .prepare<[string, string], TaskThreadRow>(
        `
        SELECT * FROM task_threads WHERE task_id = ? AND thread_id = ?
      `,
      )
      .get(taskId, threadId);
    return row ? taskThreadFromRow(row) : undefined;
  };

  const listNonTerminalTaskThreads = function listNonTerminalTaskThreads(): TaskThread[] {
    const threads = db
      .prepare<[], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE live_status != 'completed'
        ORDER BY task_id, id
      `,
      )
      .all()
      .map(taskThreadFromRow);
    trackedThreads.populate(threads);
    return threads;
  };

  const hasNonTerminalTaskThreads = function hasNonTerminalTaskThreads(): boolean {
    return trackedThreads.hasAny();
  };

  const hasPendingThreadStatusTransition = function hasPendingThreadStatusTransition(
    threadId: string,
    liveStatus: TaskThreadLiveStatus,
  ): boolean {
    return trackedThreads.hasPendingTransition(threadId, liveStatus);
  };

  const listTaskThreadsByThreadId = function listTaskThreadsByThreadId(
    threadId: string,
  ): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE thread_id = ?
        ORDER BY task_id, id
      `,
      )
      .all(threadId)
      .map(taskThreadFromRow);
  };

  const listTasksForThread = function listTasksForThread(threadId: string): Task[] {
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        JOIN task_threads tt ON tt.task_id = t.id
        WHERE tt.thread_id = ?
        ORDER BY tt.attached_at, tt.id
      `,
      )
      .all(threadId)
      .map(taskFromRow);
  };

  const requireTaskThread = function requireTaskThread(id: string): TaskThread {
    const thread = getTaskThread(id);
    if (!thread) {
      throw new Error(`Task thread not found: ${id}`);
    }
    return thread;
  };

  const upsertTaskThread = function upsertTaskThread(input: UpsertTaskThreadInput): TaskThread {
    requireTask(input.taskId);
    const id = createOrValidateUlid(input.id);
    const timestamp = nowIso();
    db.prepare<[string, string, string, string, string, TaskThreadLiveStatus, string, string]>(
      `
      INSERT INTO task_threads (
        id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task_id, thread_id) DO UPDATE SET
        preset_name = excluded.preset_name,
        title = excluded.title,
        live_status = excluded.live_status,
        updated_at = excluded.updated_at
    `,
    ).run(
      id,
      input.taskId,
      validateThreadId(input.threadId),
      requireNonEmpty(input.presetName, "Task thread presetName"),
      requireNonEmpty(input.title, "Task thread title"),
      input.liveStatus,
      timestamp,
      timestamp,
    );
    const thread = getTaskThreadByThreadId(input.taskId, input.threadId);
    if (!thread) {
      throw new Error("Task thread upsert failed");
    }
    trackedThreads.setRow(thread);
    return thread;
  };

  const listTaskThreads = function listTaskThreads(taskId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE task_id = ?
        ORDER BY
          CASE WHEN live_status IN ('completed', 'failed') THEN 1 ELSE 0 END,
          attached_at DESC,
          id DESC
      `,
      )
      .all(taskId)
      .map(taskThreadFromRow);
  };

  const updateTaskThreadStatus = function updateTaskThreadStatus(
    id: string,
    liveStatus: TaskThreadLiveStatus,
  ): TaskThread {
    const current = requireTaskThread(id);
    db.prepare<[string, string, TaskThreadLiveStatus, string, string]>(
      `
      UPDATE task_threads
      SET preset_name = ?, title = ?, live_status = ?, updated_at = ?
      WHERE id = ?
    `,
    ).run(current.presetName, current.title, liveStatus, nowIso(), id);
    const updated = requireTaskThread(id);
    trackedThreads.setRow(updated);
    return updated;
  };

  const deleteTaskThread = function deleteTaskThread(id: string): boolean {
    const deleted =
      db.prepare<[string]>("DELETE FROM task_threads WHERE id = ?").run(id).changes > 0;
    if (deleted) {
      trackedThreads.removeRow(id);
    }
    return deleted;
  };

  const hasAnyTaskThreads = function hasAnyTaskThreads(): boolean {
    return Boolean(
      db.prepare<[], { found: number }>("SELECT 1 AS found FROM task_threads LIMIT 1").get(),
    );
  };

  const threadInheritance = createThreadInheritanceStore(db, { nowIso, validateThreadId });
  const pullRequestLinks = createPullRequestLinksStore(db, {
    createOrValidateUlid,
    nowIso,
    requireNonEmpty,
    requireTask,
    validateThreadId,
  });

  const getPreset = function getPreset(id: string): Preset | undefined {
    const row = getPresetRow.get(id);
    return row ? presetFromRow(row) : undefined;
  };

  const requirePreset = function requirePreset(id: string): Preset {
    const preset = getPreset(id);
    if (!preset) {
      throw new Error(`Preset not found: ${id}`);
    }
    return preset;
  };

  const createPreset = function createPreset(input: CreatePresetInput): Preset {
    const id = createOrValidateUlid(input.id);
    const environment = validatePresetEnvironment(input);
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        PresetServiceTier | null,
        string,
        PresetEnvironmentKind,
        string | null,
        string | null,
        string,
        number,
        string,
      ]
    >(
      `
      INSERT INTO presets (
        id, name, provider_id, model_id, reasoning_level, service_tier,
        permission_mode,
        environment_kind, base_branch, machine_id, instructions, builtin,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      requireNonEmpty(input.name, "Preset name"),
      requireNonEmpty(input.providerId, "Preset providerId"),
      requireNonEmpty(input.modelId, "Preset modelId"),
      requireNonEmpty(input.reasoningLevel, "Preset reasoningLevel"),
      input.serviceTier,
      requireNonEmpty(input.permissionMode, "Preset permissionMode"),
      environment.environmentKind,
      environment.baseBranch,
      environment.machineId,
      input.instructions,
      input.builtin ? 1 : 0,
      nowIso(),
    );
    return requirePreset(id);
  };

  const listPresets = function listPresets(): Preset[] {
    return db
      .prepare<[], PresetRow>(
        "SELECT * FROM presets ORDER BY builtin DESC, name COLLATE NOCASE, id",
      )
      .all()
      .map(presetFromRow);
  };

  const updatePreset = function updatePreset(id: string, input: UpdatePresetInput): Preset {
    const current = requirePreset(id);
    const environment = validatePresetEnvironment({
      baseBranch: input.baseBranch === undefined ? current.baseBranch : input.baseBranch,
      environmentKind: input.environmentKind ?? current.environmentKind,
      machineId: input.machineId === undefined ? current.machineId : input.machineId,
    });
    db.prepare<
      [
        string,
        string,
        string,
        string,
        PresetServiceTier | null,
        string,
        PresetEnvironmentKind,
        string | null,
        string | null,
        string,
        number,
        string,
      ]
    >(
      `
      UPDATE presets SET
        name = ?, provider_id = ?, model_id = ?, reasoning_level = ?,
        service_tier = ?, permission_mode = ?, environment_kind = ?, base_branch = ?,
        machine_id = ?, instructions = ?, builtin = ?
      WHERE id = ?
    `,
    ).run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Preset name"),
      input.providerId === undefined
        ? current.providerId
        : requireNonEmpty(input.providerId, "Preset providerId"),
      input.modelId === undefined
        ? current.modelId
        : requireNonEmpty(input.modelId, "Preset modelId"),
      input.reasoningLevel === undefined
        ? current.reasoningLevel
        : requireNonEmpty(input.reasoningLevel, "Preset reasoningLevel"),
      input.serviceTier === undefined ? current.serviceTier : input.serviceTier,
      input.permissionMode === undefined
        ? current.permissionMode
        : requireNonEmpty(input.permissionMode, "Preset permissionMode"),
      environment.environmentKind,
      environment.baseBranch,
      environment.machineId,
      input.instructions ?? current.instructions,
      (input.builtin ?? current.builtin) ? 1 : 0,
      id,
    );
    return requirePreset(id);
  };

  const deletePreset = function deletePreset(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM presets WHERE id = ?").run(id).changes > 0;
  };

  return {
    addTaskDependency,
    addTaskLabel,
    createAttachment,
    createFolder,
    createLabel,
    createPreset,
    createProject,
    createTask,
    deleteAttachment,
    deleteFolder,
    deleteLabel,
    deletePreset,
    deleteProject,
    deleteTask,
    deleteTaskPullRequestLink: pullRequestLinks.deleteTaskPullRequestLink,
    deleteTaskThread,
    dependencyState,
    getAttachment,
    getFolder,
    getLabel,
    getPreset,
    getProject,
    getTask,
    getTaskByKey,
    getTaskPullRequestLinkByUrl: pullRequestLinks.getTaskPullRequestLinkByUrl,
    getTaskThread,
    getTaskThreadByThreadId,
    getThreadInheritance: threadInheritance.getThreadInheritance,
    hasAnyTaskThreads,
    hasNonTerminalTaskThreads,
    hasPendingThreadStatusTransition,
    listAttachmentsForTask,
    listBlockedTasks,
    listBlockers,
    listFolders,
    listLabels,
    listLabelsForTask,
    listNonTerminalTaskThreads,
    listPresets,
    listProjects,
    listSubtasks,
    listTaskAttachments,
    listTaskLabels,
    listTaskPullRequestLinks: pullRequestLinks.listTaskPullRequestLinks,
    listTaskPullRequestLinksForTasks: pullRequestLinks.listTaskPullRequestLinksForTasks,
    listTaskStatusTransitions,
    listTaskThreads,
    listTaskThreadsByThreadId,
    listTasks,
    listTasksForThread,
    listTasksPage,
    listThreadPullRequestLinks: pullRequestLinks.listThreadPullRequestLinks,
    readTaskStatsInputs,
    recordThreadInheritance: threadInheritance.recordThreadInheritance,
    removeTaskDependency,
    removeTaskLabel,
    transaction,
    updateAttachment,
    updateFolder,
    updateLabel,
    updatePosition,
    updatePreset,
    updateProject,
    updateTask,
    updateTaskThreadStatus,
    upsertTaskPullRequestLink: pullRequestLinks.upsertTaskPullRequestLink,
    upsertTaskThread,
  };
};

export type TasksStore = ReturnType<typeof createTasksStore>;
