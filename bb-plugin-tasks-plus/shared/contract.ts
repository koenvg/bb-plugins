import type { TaskDurationResult } from "./task-duration.js";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { TASK_SORTS, TASKS_PAGE_DEFAULT_LIMIT, TASKS_PAGE_MAX_LIMIT } from "./pagination.js";

// Zod emits fields and validation issues in shape order.
const orderedFields = function orderedFields<const Entry extends readonly [string, unknown]>(
  ...entries: Entry[]
) {
  return Object.fromEntries(entries) as { [Field in Entry as Field[0]]: Field[1] };
};

const orderedStrictObject = function orderedStrictObject<
  const Entry extends readonly [string, z.ZodType],
>(...entries: Entry[]) {
  return z.strictObject(orderedFields(...entries));
};

export const TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
] as const;

export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

export const TASK_THREAD_LIVE_STATUSES = [
  "starting",
  "working",
  "idle",
  "completed",
  "failed",
] as const;

export const PRESET_ENVIRONMENT_KINDS = ["project-default", "new-worktree"] as const;

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
export const PROJECT_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/u;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

export const idSchema = z.string().regex(ULID_PATTERN, "must be a ULID");
const nonBlankStringSchema = z.string().trim().min(1, "must not be blank");
export const presetReasoningLevelSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
]);
export type PresetReasoningLevel = z.infer<typeof presetReasoningLevelSchema>;
export const presetServiceTierSchema = nonBlankStringSchema;
export type PresetServiceTier = z.infer<typeof presetServiceTierSchema>;
export const PRESET_PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
export const presetPermissionModeSchema = z.enum(PRESET_PERMISSION_MODES);
export type PresetPermissionMode = z.infer<typeof presetPermissionModeSchema>;
const presetEnvironmentKindSchema = z.enum(PRESET_ENVIRONMENT_KINDS);
const nullablePresetTargetSchema = nonBlankStringSchema.nullable();
const projectPrefixSchema = z
  .string()
  .regex(
    PROJECT_PREFIX_PATTERN,
    "must be uppercase alphanumeric, start with a letter, and contain at most 10 characters",
  );
const dueDateSchema = z
  .string()
  .regex(ISO_DATE_PATTERN)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
  }, "must be a valid calendar date in YYYY-MM-DD format");
const taskStatusSchema = z.enum(TASK_STATUSES);
const taskPrioritySchema = z.enum(TASK_PRIORITIES);
const statsMeasuresFields = orderedFields(
  ["count", z.number().int().nonnegative()],
  ["medianMs", z.number().nonnegative().nullable()],
  ["averageMs", z.number().nonnegative().nullable()],
);
const statsTaskSchema = orderedStrictObject(
  ["id", idSchema],
  ["key", z.string()],
  ["title", z.string()],
  ["projectId", idSchema],
  ["priority", taskPrioritySchema],
  ["milliseconds", z.number().nonnegative()],
);
const taskStatsSchema = orderedStrictObject(
  ["summary", z.object(statsMeasuresFields).strict()],
  [
    "byProject",
    z.array(
      z
        .object({
          ...orderedFields(["id", idSchema], ["name", z.string()], ["color", z.string()]),
          ...statsMeasuresFields,
        })
        .strict(),
    ),
  ],
  [
    "byPriority",
    z.array(z.object({ priority: taskPrioritySchema, ...statsMeasuresFields }).strict()),
  ],
  ["slowest", z.array(statsTaskSchema).max(5)],
  [
    "interrupted",
    z
      .object({
        count: z.number().int().nonnegative(),
        tasks: z.array(statsTaskSchema).optional(),
      })
      .strict(),
  ],
  ["canceledCount", z.number().int().nonnegative()],
  ["unavailableCompletedCount", z.number().int().nonnegative()],
);
export type TaskStats = z.infer<typeof taskStatsSchema>;
export type StatsDurationRow = z.infer<typeof statsTaskSchema>;
export type StatsMeasures = TaskStats["summary"];
const taskSortSchema = z.enum(TASK_SORTS);
const threadSearchStatusSchema = z.enum([
  "pending",
  "idle",
  "starting",
  "active",
  "stopping",
  "error",
]);

const folderSchema = orderedStrictObject(
  ["id", idSchema],
  ["name", z.string()],
  ["parentFolderId", idSchema.nullable()],
  ["createdAt", z.string()],
);

const projectSchema = orderedStrictObject(
  ["id", idSchema],
  ["name", z.string()],
  ["prefix", projectPrefixSchema],
  ["nextTaskNumber", z.number().int().positive()],
  ["color", z.string()],
  ["folderId", idSchema.nullable()],
  ["linkedBbProjectId", z.string().startsWith("proj_").nullable()],
  ["createdAt", z.string()],
);

const taskDependencyRefSchema = orderedStrictObject(
  ["id", idSchema],
  ["key", z.string()],
  ["title", z.string()],
  ["status", taskStatusSchema],
);

export const taskDurationSchema = z.union([
  orderedStrictObject(
    ["kind", z.literal("completed")],
    ["startedAt", z.string()],
    ["completedAt", z.string()],
    ["milliseconds", z.number().finite().nonnegative()],
    ["interrupted", z.literal(false)],
    ["statisticsEligible", z.literal(true)],
  ),
  orderedStrictObject(
    ["kind", z.literal("completed")],
    ["startedAt", z.string()],
    ["completedAt", z.string()],
    ["milliseconds", z.number().finite().nonnegative()],
    ["interrupted", z.literal(true)],
    ["statisticsEligible", z.literal(false)],
  ),
  orderedStrictObject(
    ["kind", z.literal("unfinished")],
    ["startedAt", z.string()],
    ["interrupted", z.boolean()],
    ["statisticsEligible", z.literal(false)],
  ),
  orderedStrictObject(
    ["kind", z.literal("excluded")],
    ["reason", z.literal("canceled")],
    ["interrupted", z.boolean()],
    ["statisticsEligible", z.literal(false)],
  ),
  orderedStrictObject(
    ["kind", z.literal("unavailable")],
    ["reason", z.enum(["missing-start", "missing-completion", "invalid-timestamp"])],
    ["interrupted", z.boolean()],
    ["statisticsEligible", z.literal(false)],
  ),
]) satisfies z.ZodType<TaskDurationResult>;

const taskSchema = orderedStrictObject(
  ["id", idSchema],
  ["projectId", idSchema],
  ["number", z.number().int().positive()],
  ["key", z.string()],
  ["title", z.string()],
  ["description", z.string()],
  ["status", taskStatusSchema],
  ["priority", taskPrioritySchema],
  ["dueDate", dueDateSchema.nullable()],
  ["parentTaskId", idSchema.nullable()],
  ["createdByThreadId", z.string().startsWith("thr_").nullable().default(null)],
  ["position", z.number()],
  ["createdAt", z.string()],
  ["updatedAt", z.string()],
  ["labelIds", z.array(idSchema)],
  ["blockedBy", z.array(taskDependencyRefSchema).optional()],
  ["blocks", z.array(taskDependencyRefSchema).optional()],
  ["openBlockerCount", z.number().int().nonnegative().optional()],
  ["openBlockedCount", z.number().int().nonnegative().optional()],
  ["blocked", z.boolean().optional()],
  ["duration", taskDurationSchema.optional()],
);

const singleTaskSchema = taskSchema.extend({ duration: taskDurationSchema });

const labelSchema = orderedStrictObject(
  ["id", idSchema],
  ["projectId", idSchema],
  ["name", z.string()],
  ["color", z.string()],
);

const attachmentSchema = orderedStrictObject(
  ["id", idSchema],
  ["taskId", idSchema],
  ["fileName", z.string()],
  ["mime", z.string()],
  ["sizeBytes", z.number().int().nonnegative()],
  ["isImage", z.boolean()],
  ["createdAt", z.string()],
);

const taskThreadSchema = orderedStrictObject(
  ["id", idSchema],
  ["taskId", idSchema],
  ["threadId", z.string().startsWith("thr_")],
  ["presetName", z.string()],
  ["title", z.string()],
  ["liveStatus", z.enum(TASK_THREAD_LIVE_STATUSES)],
  ["attachedAt", z.string()],
  ["updatedAt", z.string()],
);
export const WORK_STATUS_TASK_LIMIT = 500;

const workStatusRefreshSchema = z
  .object({
    id: z.string().uuid(),
    step: z.enum(["start", "continue", "finish"]),
  })
  .strict();
export type WorkStatusRefresh = z.infer<typeof workStatusRefreshSchema>;
export const THREAD_EXECUTIONS = [
  "starting",
  "working",
  "idle",
  "failed",
  "removed",
  "unavailable",
] as const;

const taskWorkThreadSchema = orderedStrictObject(
  ["threadId", z.string().startsWith("thr_")],
  ["title", z.string()],
  ["presetName", z.string()],
  ["execution", z.enum(THREAD_EXECUTIONS)],
  ["archive", z.enum(["archived", "unarchived", "unknown"])],
);

export const prChecksSchema = orderedStrictObject(
  ["failed", z.number().int().nonnegative()],
  ["waiting", z.number().int().nonnegative().optional()],
  ["running", z.number().int().nonnegative()],
  ["cancelled", z.number().int().nonnegative()],
  ["passed", z.number().int().nonnegative()],
  ["skipped", z.number().int().nonnegative()],
  ["failedNames", z.array(z.string()).max(5)],
);
export const prReviewersSchema = orderedStrictObject(
  ["pending", z.number().int().nonnegative()],
  ["approved", z.number().int().nonnegative()],
  ["changesRequested", z.number().int().nonnegative()],
  ["pendingNames", z.array(z.string()).max(5)],
);
const prRichSchema = orderedStrictObject(
  ["refreshedAt", z.string().datetime({ offset: true })],
  ["checks", prChecksSchema],
  ["reviewers", prReviewersSchema],
  ["conditions", z.array(z.string())],
  ["readiness", z.enum(["ready", "blocked", "unknown"]).optional()],
  ["mergeObservations", z.array(z.string()).max(4).optional()],
  [
    "queue",
    orderedStrictObject(
      ["state", z.enum(["queued", "awaiting_checks", "merging", "failed", "unknown"])],
      ["position", z.number().int().positive().nullable()],
      ["reported", z.string().max(4096)],
    ).optional(),
  ],
);
const workPullRequestSchema = orderedStrictObject(
  ["url", z.string().url()],
  ["number", z.number().int().positive()],
  ["title", z.string()],
  ["state", z.enum(["open", "draft", "merged", "closed", "unknown"])],
  ["updatedAt", z.string()],
  ["threadIds", z.array(z.string().startsWith("thr_"))],
  ["details", z.enum(["available", "incomplete", "stale", "unavailable"])],
  [
    "detailsReason",
    z
      .enum([
        "integration_absent",
        "integration_disabled",
        "integration_error",
        "metadata_absent",
        "metadata_error",
        "invalid_metadata",
        "unsupported_version",
        "unsupported_conditions",
        "unsupported_queue",
        "missing_prerequisites",
        "contradictory_evidence",
        "refresh_error",
        "conflict",
        "identity_mismatch",
        "lifecycle_mismatch",
        "association_unavailable",
        "expired",
        "refresh_failed",
        "budget_exceeded",
      ])
      .optional(),
  ],
  ["rich", prRichSchema.optional()],
);

const taskWorkStatusSchema = orderedStrictObject(
  ["availability", z.enum(["available", "unavailable"])],
  ["threads", z.array(taskWorkThreadSchema)],
  [
    "pullRequests",
    z
      .object({
        availability: z.enum(["available", "partial", "unavailable"]),
        items: z.array(workPullRequestSchema),
        unavailableThreadIds: z.array(z.string().startsWith("thr_")),
      })
      .strict(),
  ],
  ["observedAt", z.string().datetime()],
);
const taskPullRequestSchema = orderedStrictObject(
  ["url", z.string().url()],
  ["number", z.number().int().positive()],
  ["title", z.string()],
  ["state", z.enum(["open", "draft", "merged", "closed", "unknown"])],
  ["updatedAt", z.string()],
  ["threadIds", z.array(z.string().startsWith("thr_"))],
);
const taskPullRequestLinkSchema = orderedStrictObject(
  ["id", idSchema],
  ["taskId", idSchema],
  ["url", z.string().url()],
  ["owner", z.string().min(1)],
  ["repo", z.string().min(1)],
  ["number", z.number().int().positive()],
  ["threadId", z.string().startsWith("thr_").nullable()],
  ["createdAt", z.string()],
);
const threadPullRequestRefSchema = orderedStrictObject(
  ["url", z.string().url()],
  ["owner", z.string().min(1)],
  ["repo", z.string().min(1)],
  ["number", z.number().int().positive()],
);
const threadPullRequestLinksSchema = orderedStrictObject(
  ["direct", threadPullRequestRefSchema.nullable()],
  ["taskFallback", threadPullRequestRefSchema.nullable()],
);

const presetSchema = orderedStrictObject(
  ["id", idSchema],
  ["name", z.string()],
  ["providerId", z.string()],
  ["modelId", z.string()],
  ["reasoningLevel", presetReasoningLevelSchema],
  ["serviceTier", presetServiceTierSchema.nullable()],
  ["permissionMode", presetPermissionModeSchema],
  ["environmentKind", presetEnvironmentKindSchema],
  ["baseBranch", nullablePresetTargetSchema],
  ["machineId", nullablePresetTargetSchema],
  ["instructions", z.string()],
  ["builtin", z.boolean()],
  ["createdAt", z.string()],
);

const tasksDomainErrorSchema = z
  .object({
    code: z.enum([
      "task_parent_invalid",
      "subtask_depth_exceeded",
      "subtask_project_mismatch",
      "label_project_mismatch",
      "project_not_empty",
      "project_prefix_conflict",
      "attachment_referenced",
      "dependency_self",
      "dependency_cycle",
      "task_pr_open",
      "task_pr_unavailable",
      "invalid_pull_request_url",
    ]),
    message: z.string(),
  })
  .strict();

const taskMutationResultSchema = z.discriminatedUnion("ok", [
  orderedStrictObject(
    ["ok", z.literal(true)],
    ["task", singleTaskSchema],
    ["warnings", z.array(z.string()).optional()],
    ["changeId", z.string().optional()],
  ),
  orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
]);

const projectMutationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), project: projectSchema }).strict(),
  orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
]);

const projectDeleteResultSchema = z.discriminatedUnion("ok", [
  orderedStrictObject(["ok", z.literal(true)], ["deleted", z.boolean()]),
  orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
]);

const attachmentDeleteResultSchema = z.union([
  orderedStrictObject(
    ["ok", z.literal(true)],
    ["deleted", z.literal(true)],
    ["attachment", attachmentSchema],
  ),
  orderedStrictObject(
    ["ok", z.literal(true)],
    ["deleted", z.literal(false)],
    ["attachment", z.null()],
  ),
  orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
]);

const taskLabelsSchema = z
  .array(idSchema)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, "must not contain duplicates");

const updateTaskInputSchema = orderedStrictObject(
  ["taskId", idSchema],
  ["title", nonBlankStringSchema.optional()],
  ["description", z.string().optional()],
  ["status", taskStatusSchema.optional()],
  ["priority", taskPrioritySchema.optional()],
  ["dueDate", dueDateSchema.nullable().optional()],
  ["parentTaskId", idSchema.nullable().optional()],
  ["labelIds", taskLabelsSchema.optional()],
  ["addBlockerTaskIds", z.array(idSchema).max(100).optional()],
  ["removeBlockerTaskIds", z.array(idSchema).max(100).optional()],
).refine(
  (input) =>
    input.title !== undefined ||
    input.description !== undefined ||
    input.status !== undefined ||
    input.priority !== undefined ||
    input.dueDate !== undefined ||
    input.parentTaskId !== undefined ||
    input.labelIds !== undefined ||
    (input.addBlockerTaskIds?.length ?? 0) > 0 ||
    (input.removeBlockerTaskIds?.length ?? 0) > 0,
  { message: "at least one task field must be updated" },
);

const updateProjectInputSchema = orderedStrictObject(
  ["projectId", idSchema],
  ["name", nonBlankStringSchema.optional()],
  ["color", nonBlankStringSchema.optional()],
  ["folderId", idSchema.nullable().optional()],
  ["linkedBbProjectId", z.string().startsWith("proj_").nullable().optional()],
).refine(
  (input) =>
    input.name !== undefined ||
    input.color !== undefined ||
    input.folderId !== undefined ||
    input.linkedBbProjectId !== undefined,
  { message: "at least one project field must be updated" },
);

const updateLabelInputSchema = orderedStrictObject(
  ["labelId", idSchema],
  ["name", nonBlankStringSchema.optional()],
  ["color", nonBlankStringSchema.optional()],
).refine((input) => input.name !== undefined || input.color !== undefined, {
  message: "at least one label field must be updated",
});

const updatePresetInputSchema = orderedStrictObject(
  ["presetId", idSchema],
  ["name", nonBlankStringSchema.optional()],
  ["providerId", nonBlankStringSchema.optional()],
  ["modelId", nonBlankStringSchema.optional()],
  ["reasoningLevel", presetReasoningLevelSchema.optional()],
  ["serviceTier", presetServiceTierSchema.nullable().optional()],
  ["permissionMode", presetPermissionModeSchema.optional()],
  ["environmentKind", presetEnvironmentKindSchema.optional()],
  ["baseBranch", nullablePresetTargetSchema.optional()],
  ["machineId", nullablePresetTargetSchema.optional()],
  ["instructions", z.string().optional()],
)
  .refine(
    (input) =>
      input.name !== undefined ||
      input.providerId !== undefined ||
      input.modelId !== undefined ||
      input.reasoningLevel !== undefined ||
      input.serviceTier !== undefined ||
      input.permissionMode !== undefined ||
      input.environmentKind !== undefined ||
      input.baseBranch !== undefined ||
      input.machineId !== undefined ||
      input.instructions !== undefined,
    { message: "at least one preset field must be updated" },
  )
  .superRefine((input, ctx) => {
    if (
      input.environmentKind === "project-default" &&
      input.baseBranch !== undefined &&
      input.baseBranch !== null
    ) {
      ctx.addIssue({
        code: "custom",
        message: "requires environmentKind new-worktree",
        path: ["baseBranch"],
      });
    }
    if (
      input.environmentKind === "project-default" &&
      input.machineId !== undefined &&
      input.machineId !== null
    ) {
      ctx.addIssue({
        code: "custom",
        message: "requires environmentKind new-worktree",
        path: ["machineId"],
      });
    }
  });

export const tasksRpcContract = defineRpcContract(
  orderedFields(
    [
      "getTaskStats",
      {
        input: orderedStrictObject(
          ["projectId", idSchema.optional()],
          ["includeInterrupted", z.boolean().default(false)],
        ),
        output: taskStatsSchema,
      },
    ],
    [
      "createFolder",
      {
        input: z
          .object({
            name: nonBlankStringSchema,
            parentFolderId: idSchema.nullable().default(null),
          })
          .strict(),
        output: z.object({ folder: folderSchema }).strict(),
      },
    ],
    [
      "renameFolder",
      {
        input: z.object({ folderId: idSchema, name: nonBlankStringSchema }).strict(),
        output: z.object({ folder: folderSchema }).strict(),
      },
    ],
    [
      "moveFolder",
      {
        input: z.object({ folderId: idSchema, parentFolderId: idSchema.nullable() }).strict(),
        output: z.object({ folder: folderSchema }).strict(),
      },
    ],
    [
      "deleteFolder",
      {
        input: z.object({ folderId: idSchema }).strict(),
        output: orderedStrictObject(
          ["deleted", z.boolean()],
          ["movedProjectIds", z.array(idSchema)],
          ["movedFolderIds", z.array(idSchema)],
        ),
      },
    ],
    [
      "listFolders",
      {
        input: z.null(),
        output: z.object({ folders: z.array(folderSchema) }).strict(),
      },
    ],
    [
      "createProject",
      {
        input: orderedStrictObject(
          ["name", nonBlankStringSchema],
          ["prefix", projectPrefixSchema],
          ["color", nonBlankStringSchema],
          ["folderId", idSchema.nullable().default(null)],
          ["linkedBbProjectId", z.string().startsWith("proj_").nullable().default(null)],
        ),
        output: z.object({ project: projectSchema }).strict(),
      },
    ],
    [
      "updateProject",
      {
        input: updateProjectInputSchema,
        output: z.object({ project: projectSchema }).strict(),
      },
    ],
    [
      "renameProjectPrefix",
      {
        input: orderedStrictObject(["projectId", idSchema], ["prefix", projectPrefixSchema]),
        output: projectMutationResultSchema,
      },
    ],
    [
      "deleteProject",
      {
        input: orderedStrictObject(["projectId", idSchema], ["force", z.boolean().default(false)]),
        output: projectDeleteResultSchema,
      },
    ],
    [
      "listProjects",
      {
        input: z.object({ folderId: idSchema.nullable().optional() }).strict(),
        output: z.object({ projects: z.array(projectSchema) }).strict(),
      },
    ],
    [
      "createTask",
      {
        input: orderedStrictObject(
          ["projectId", idSchema],
          ["title", nonBlankStringSchema],
          ["description", z.string().default("")],
          ["status", taskStatusSchema.default("backlog")],
          ["priority", taskPrioritySchema.default("none")],
          ["dueDate", dueDateSchema.nullable().default(null)],
          ["parentTaskId", idSchema.nullable().default(null)],
          ["createdByThreadId", z.string().startsWith("thr_").nullable().default(null)],
          ["labelIds", taskLabelsSchema.default([])],
        ),
        output: taskMutationResultSchema,
      },
    ],
    [
      "getTask",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z.object({ task: singleTaskSchema.nullable() }).strict(),
      },
    ],
    [
      "getTaskByKey",
      {
        input: z.object({ taskKey: nonBlankStringSchema }).strict(),
        output: z.object({ task: singleTaskSchema.nullable() }).strict(),
      },
    ],
    [
      "getTasksForThread",
      {
        input: z.object({ threadId: z.string().startsWith("thr_") }).strict(),
        output: z.object({ tasks: z.array(taskSchema) }).strict(),
      },
    ],
    [
      "updateTask",
      {
        input: updateTaskInputSchema,
        output: taskMutationResultSchema,
      },
    ],
    [
      "deleteTask",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z.object({ deleted: z.boolean() }).strict(),
      },
    ],
    [
      "listTasks",
      {
        input: orderedStrictObject(
          ["projectId", idSchema.optional()],
          ["statuses", z.array(taskStatusSchema).optional()],
          ["priorities", z.array(taskPrioritySchema).optional()],
          ["labelIds", z.array(idSchema).optional()],
          ["activeOnly", z.boolean().default(false)],
          ["parentTaskId", idSchema.nullable().optional()],
          ["search", z.string().optional()],
          ["dependency", z.enum(["ready", "blocked"]).optional()],
          ["sort", taskSortSchema.default("manual")],
          [
            "limit",
            z.number().int().min(1).max(TASKS_PAGE_MAX_LIMIT).default(TASKS_PAGE_DEFAULT_LIMIT),
          ],
          ["cursor", nonBlankStringSchema.optional()],
        ),
        output: orderedStrictObject(
          ["tasks", z.array(taskSchema)],
          ["nextCursor", z.string().nullable()],
        ),
      },
    ],
    [
      "addTaskDependency",
      {
        input: orderedStrictObject(["blockerTaskId", idSchema], ["blockedTaskId", idSchema]),
        output: z.discriminatedUnion("ok", [
          orderedStrictObject(
            ["ok", z.literal(true)],
            ["added", z.boolean()],
            ["blocker", taskSchema],
            ["blocked", taskSchema],
          ),
          orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
        ]),
      },
    ],
    [
      "removeTaskDependency",
      {
        input: orderedStrictObject(["blockerTaskId", idSchema], ["blockedTaskId", idSchema]),
        output: z.object({ removed: z.boolean() }).strict(),
      },
    ],
    [
      "boardMove",
      {
        input: orderedStrictObject(
          ["taskId", idSchema],
          ["status", taskStatusSchema],
          ["beforeTaskId", idSchema.nullable().optional()],
          ["afterTaskId", idSchema.nullable().optional()],
        ),
        output: taskMutationResultSchema,
      },
    ],
    [
      "createLabel",
      {
        input: orderedStrictObject(
          ["projectId", idSchema],
          ["name", nonBlankStringSchema],
          ["color", nonBlankStringSchema],
        ),
        output: z.object({ label: labelSchema }).strict(),
      },
    ],
    [
      "updateLabel",
      {
        input: updateLabelInputSchema,
        output: z.object({ label: labelSchema }).strict(),
      },
    ],
    [
      "deleteLabel",
      {
        input: z.object({ labelId: idSchema }).strict(),
        output: z.object({ deleted: z.boolean() }).strict(),
      },
    ],
    [
      "listLabels",
      {
        input: z.object({ projectId: idSchema }).strict(),
        output: z.object({ labels: z.array(labelSchema) }).strict(),
      },
    ],
    [
      "listAttachments",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z.object({ attachments: z.array(attachmentSchema) }).strict(),
      },
    ],
    [
      "deleteAttachment",
      {
        input: z
          .object({
            attachmentId: idSchema,
            removeDescriptionReferences: z.boolean().default(false),
          })
          .strict(),
        output: attachmentDeleteResultSchema,
      },
    ],
    [
      "listTaskWorkStatus",
      {
        input: orderedStrictObject(
          [
            "taskIds",
            z
              .array(idSchema)
              .transform((ids) => [...new Set(ids)])
              .refine((ids) => ids.length <= WORK_STATUS_TASK_LIMIT, "at most 500 unique task IDs"),
          ],
          ["refresh", workStatusRefreshSchema.optional()],
        ),
        output: z.object({ byTaskId: z.record(idSchema, taskWorkStatusSchema) }).strict(),
      },
    ],
    [
      "listTaskThreads",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z.object({ taskThreads: z.array(taskThreadSchema) }).strict(),
      },
    ],
    [
      "listTaskPullRequests",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z
          .object({
            pullRequests: z.array(taskPullRequestSchema),
            unavailableThreadIds: z.array(z.string().startsWith("thr_")),
          })
          .strict(),
      },
    ],
    [
      "linkTaskPullRequest",
      {
        input: orderedStrictObject(
          ["taskId", idSchema],
          ["url", nonBlankStringSchema],
          ["threadId", z.string().startsWith("thr_").nullable().optional()],
        ),
        output: z.discriminatedUnion("ok", [
          orderedStrictObject(
            ["ok", z.literal(true)],
            ["pullRequestLink", taskPullRequestLinkSchema],
          ),
          orderedStrictObject(["ok", z.literal(false)], ["error", tasksDomainErrorSchema]),
        ]),
      },
    ],
    [
      "unlinkTaskPullRequest",
      {
        input: orderedStrictObject(["taskId", idSchema], ["url", nonBlankStringSchema]),
        output: orderedStrictObject(["removed", z.boolean()], ["url", z.string().nullable()]),
      },
    ],
    [
      "listTaskPullRequestLinks",
      {
        input: z.object({ taskId: idSchema }).strict(),
        output: z.object({ pullRequestLinks: z.array(taskPullRequestLinkSchema) }).strict(),
      },
    ],
    [
      "listThreadPullRequestLinks",
      {
        input: z
          .object({
            threadIds: z
              .array(z.string().startsWith("thr_"))
              .max(500)
              .transform((ids) => [...new Set(ids)]),
          })
          .strict(),
        output: z
          .object({
            byThreadId: z.record(z.string(), threadPullRequestLinksSchema),
          })
          .strict(),
      },
    ],
    [
      "createPreset",
      {
        input: orderedStrictObject(
          ["name", nonBlankStringSchema],
          ["providerId", nonBlankStringSchema],
          ["modelId", nonBlankStringSchema],
          ["reasoningLevel", presetReasoningLevelSchema],
          ["serviceTier", presetServiceTierSchema.nullable().default(null)],
          ["permissionMode", presetPermissionModeSchema],
          ["environmentKind", presetEnvironmentKindSchema.default("project-default")],
          ["baseBranch", nullablePresetTargetSchema.default(null)],
          ["machineId", nullablePresetTargetSchema.default(null)],
          ["instructions", z.string().default("")],
        ).superRefine((input, ctx) => {
          if (input.environmentKind === "project-default" && input.baseBranch !== null) {
            ctx.addIssue({
              code: "custom",
              message: "requires environmentKind new-worktree",
              path: ["baseBranch"],
            });
          }
          if (input.environmentKind === "project-default" && input.machineId !== null) {
            ctx.addIssue({
              code: "custom",
              message: "requires environmentKind new-worktree",
              path: ["machineId"],
            });
          }
        }),
        output: z.object({ preset: presetSchema }).strict(),
      },
    ],
    [
      "updatePreset",
      {
        input: updatePresetInputSchema,
        output: z.object({ preset: presetSchema }).strict(),
      },
    ],
    [
      "deletePreset",
      {
        input: z.object({ presetId: idSchema }).strict(),
        output: z.object({ deleted: z.boolean() }).strict(),
      },
    ],
    [
      "listPresets",
      {
        input: z.null(),
        output: z.object({ presets: z.array(presetSchema) }).strict(),
      },
    ],
    [
      "listMachines",
      {
        input: z.object({}).strict(),
        output: z
          .object({
            machines: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
          })
          .strict(),
      },
    ],
    [
      "searchThreads",
      {
        input: orderedStrictObject(
          ["query", z.string()],
          ["limit", z.number().int().positive().optional()],
        ),
        output: z
          .object({
            threads: z.array(
              orderedStrictObject(
                ["id", z.string()],
                ["title", z.string()],
                ["status", threadSearchStatusSchema],
              ),
            ),
          })
          .strict(),
      },
    ],
    [
      "listBbProjects",
      {
        input: z.null(),
        output: z
          .object({
            bbProjects: z.array(
              z.object({ id: z.string().startsWith("proj_"), name: z.string() }).strict(),
            ),
          })
          .strict(),
      },
    ],
    [
      "sidebarOpenTaskCount",
      {
        input: z.null(),
        output: z.object({ openTaskCount: z.number().int().nonnegative() }).strict(),
      },
    ],
    [
      "sidebarSummary",
      {
        input: z.null(),
        output: z
          .object({
            projects: z.array(
              orderedStrictObject(
                ["projectId", idSchema],
                ["taskCount", z.number().int().nonnegative()],
                ["activeAgentCount", z.number().int().nonnegative()],
              ),
            ),
          })
          .strict(),
      },
    ],
  ),
);

export type TasksRpcContract = typeof tasksRpcContract;
export type Folder = z.infer<typeof folderSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Task = z.infer<typeof taskSchema>;
export type SingleTask = z.infer<typeof singleTaskSchema>;
export type TaskDependencyRef = z.infer<typeof taskDependencyRefSchema>;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type Label = z.infer<typeof labelSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type TaskThread = z.infer<typeof taskThreadSchema>;
export type TaskPullRequest = z.infer<typeof taskPullRequestSchema>;
export type TaskPullRequestLink = z.infer<typeof taskPullRequestLinkSchema>;
export type ThreadPullRequestRef = z.infer<typeof threadPullRequestRefSchema>;
export type ThreadPullRequestLinks = z.infer<typeof threadPullRequestLinksSchema>;
export type TaskWorkThread = z.infer<typeof taskWorkThreadSchema>;
export type ThreadExecution = TaskWorkThread["execution"];
export type TaskWorkStatus = z.infer<typeof taskWorkStatusSchema>;
export type Preset = z.infer<typeof presetSchema>;
export type TasksDomainError = z.infer<typeof tasksDomainErrorSchema>;
export type TaskMutationResult = z.infer<typeof taskMutationResultSchema>;
export type BbProjectOption = z.infer<
  (typeof tasksRpcContract)["listBbProjects"]["output"]
>["bbProjects"][number];
export type SidebarProjectSummary = z.infer<
  (typeof tasksRpcContract)["sidebarSummary"]["output"]
>["projects"][number];

export interface TasksChangedEvent {
  taskId: string;
  projectId: string;
  resource?: "attachments";
  changeId?: string;
}

export interface ProjectsChangedEvent {
  projectId: string | null;
}

export interface ThreadsChangedEvent {
  taskId: string;
}
