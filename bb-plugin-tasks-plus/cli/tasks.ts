import path2 from "node:path";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishAttachmentChanged, saveAttachmentFromBytes } from "../attachments";
import { tasksRpcContract, TASK_PRIORITIES, TASK_STATUSES } from "../shared/contract";
import type {
  Attachment,
  Task,
  TaskDependencyRef,
  TaskMutationResult,
  Label,
  Project,
} from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { TASK_SORTS, TASKS_PAGE_DEFAULT_LIMIT, TASKS_PAGE_MAX_LIMIT } from "../shared/pagination";
import {
  orderedCliFields,
  CliError,
  JSON_OPTION,
  PROJECT_OPTION,
  MACHINE_OPTION,
  KEY_POSITIONAL,
  guard,
  withWarnings,
} from "./common";
import type { TasksDomain } from "./common";
import {
  selectedProject,
  listProjects,
  resolveProject,
  resolveTask,
  resolveTaskIds,
  projectLabels,
  resolveLabel,
} from "./boundary";
import {
  resolveClientHostId,
  readAttachmentSource,
  readTextOption,
  attachmentFileName,
} from "./client-files";
import { bytes, detail, table } from "./format";

const { resolve } = path2;

const ACTIVE_THREAD_STATUSES = new Set(["starting", "working"]);

type ListTasksInput = Parameters<TasksDomain["listTasks"]>[0];

const unwrapTask = function unwrapTask(result: TaskMutationResult): Task {
  if (!result.ok) {
    throw new CliError(result.error.message, { code: result.error.code });
  }
  return result.task;
};

const dependencyTable = function dependencyTable(refs: readonly TaskDependencyRef[]): string {
  return table(
    ["KEY", "STATUS", "TITLE"],
    refs.map((ref) => [ref.key, ref.status, ref.title]),
    "(none)",
  );
};

const openBlockerKeys = function openBlockerKeys(task: Task): string[] {
  return (task.blockedBy ?? [])
    .filter((ref) => ref.status !== "done" && ref.status !== "canceled")
    .map((ref) => ref.key);
};

const listAllTasks = async function listAllTasks(
  domain: TasksDomain,
  input: ListTasksInput,
): Promise<Task[]> {
  const tasks: Task[] = [];
  let { cursor } = input;
  {
    const runStep = async () => {
      const page = tasksRpcContract.listTasks.output.parse(
        await domain.listTasks(
          tasksRpcContract.listTasks.input.parse({
            ...input,
            limit: TASKS_PAGE_MAX_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ),
      );
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    };
    for await (const _ of (async function* paginateTaskPages() {
      for (;;) {
        yield runStep();
        if (cursor === undefined) {
          return;
        }
      }
    })()) {
      continue;
    }
  }
  return tasks;
};

const labelsForTaskList = async function labelsForTaskList(
  domain: TasksDomain,
  projects: readonly Project[],
): Promise<Map<string, Label>> {
  const labels = new Map<string, Label>();
  await Array.fromAsync(projects, async (project) => {
    for (const label of await projectLabels(domain, project.id)) {
      labels.set(label.id, label);
    }
  });
  return labels;
};

export const taskCommands = function taskCommands(
  bb: BbPluginApi,
  store: TasksApiStore,
  domain: TasksDomain,
) {
  return {
    create: cliCommand({
      constraints: [
        {
          kind: "at-most-one",
          options: ["description", "description-file"],
        },
      ],
      options: orderedCliFields([
        ["project", PROJECT_OPTION],
        [
          "title",
          {
            aliases: ["name", "subject"],
            description: "Task title",
            required: true,
            type: "string",
          },
        ],
        [
          "description",
          {
            aliases: ["body", "details", "text", "content"],
            description: "Markdown description; use --description-file for long text",
            placeholder: "markdown",
            type: "string",
          },
        ],
        [
          "description-file",
          {
            description:
              "Read the description from this regular UTF-8 file on the invoking machine; stdin paths are not supported",
            placeholder: "path",
            type: "string",
          },
        ],
        [
          "priority",
          {
            default: "none",
            description: "Task priority",
            type: "enum",
            values: TASK_PRIORITIES,
          },
        ],
        [
          "label",
          {
            aliases: ["labels"],
            description: "Existing label name; repeat the flag or pass a comma-separated list",
            placeholder: "name",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        [
          "due",
          {
            aliases: ["due-date"],
            description: "Due date as a calendar date, YYYY-MM-DD",
            placeholder: "YYYY-MM-DD",
            type: "string",
          },
        ],
        [
          "parent",
          {
            description: "Parent task key or id; tasks support at most one level of sub-tasks",
            placeholder: "key-or-id",
            type: "string",
          },
        ],
        [
          "attach",
          {
            aliases: ["file", "attachment"],
            description:
              "File to attach, repeatable; read from the invoking machine, at most 25 MB each",
            placeholder: "path",
            repeatable: true,
            type: "string",
          },
        ],
        ["machine", MACHINE_OPTION],
        ["json", JSON_OPTION],
      ]),
      run(input, ctx) {
        return guard(async () => {
          const attachPaths = input.options.attach.map((path) =>
            resolve(ctx.cwd ?? process.cwd(), path),
          );
          const descriptionFile = input.options["description-file"];
          const usesClientFiles = attachPaths.length > 0 || descriptionFile !== undefined;
          if (input.options.machine !== undefined && !usesClientFiles) {
            throw new CliError("--machine requires --attach or --description-file");
          }
          const clientHostId = usesClientFiles
            ? await resolveClientHostId(bb, domain, input.options.machine, ctx)
            : undefined;
          const attachSources: { path: string; bytes: Buffer }[] = [];
          await Array.fromAsync(attachPaths, async (path) => {
            attachSources.push({
              bytes: await readAttachmentSource(bb, clientHostId, path),
              path,
            });
          });
          const project = await selectedProject(domain, ctx, input.options.project, true);
          if (!project) {
            throw new CliError("project is required");
          }
          const labels = await projectLabels(domain, project.id);
          const labelIds = input.options.label.map((name) => resolveLabel(labels, name).id);
          const parentAddress = input.options.parent;
          const parent = parentAddress ? await resolveTask(domain, parentAddress) : undefined;
          const created = tasksRpcContract.createTask.input.parse({
            createdByThreadId: ctx.threadId ?? null,
            description:
              (await readTextOption(
                bb,
                ctx,
                clientHostId,
                input.options.description,
                descriptionFile,
              )) ?? "",
            dueDate: input.options.due ?? null,
            labelIds,
            parentTaskId: parent?.id ?? null,
            priority: input.options.priority,
            projectId: project.id,
            title: input.options.title,
          });
          const task = unwrapTask(
            tasksRpcContract.createTask.output.parse(await domain.createTask(created)),
          );
          const attachments: Attachment[] = [];
          const failedAttachments: { path: string; error: string }[] = [];
          await Array.fromAsync(attachSources, async (source) => {
            try {
              const attachment = await saveAttachmentFromBytes(store.tasks, source.bytes, {
                fileName: attachmentFileName(source.path),
                taskId: task.id,
              });
              publishAttachmentChanged(bb, store.tasks, attachment);
              attachments.push(attachment);
            } catch (error) {
              failedAttachments.push({
                error: errorMessage(error),
                path: source.path,
              });
            }
          });
          const stdout = input.options.json
            ? JSON.stringify(
                orderedCliFields([
                  ["task", task],
                  ["attachments", attachments],
                  ["failedAttachments", failedAttachments],
                ]),
              )
            : [
                `Created ${task.key}  ${task.title}`,
                ...attachments.map(
                  (attachment) => `Attached ${attachment.fileName}  ${attachment.id}`,
                ),
                ...failedAttachments.map(
                  (entry) => `Failed to attach ${entry.path}: ${entry.error}`,
                ),
                ...failedAttachments.map(
                  (entry) => `Retry with: bb tasks attachment add ${task.key} --file ${entry.path}`,
                ),
              ].join("\n");
          if (failedAttachments.length === 0) {
            return stdout;
          }
          return {
            exitCode: 1,
            stderr: `created ${task.key}, but ${failedAttachments.length} of ${attachPaths.length} attachments failed; see stdout for per-file recovery commands`,
            stdout,
          };
        });
      },
      summary: "Create a task",
      unexpectedPositionalHint: "the task title belongs in --title <title>.",
    }),

    list: cliCommand({
      constraints: [{ kind: "at-most-one", options: ["ready", "blocked"] }],
      options: orderedCliFields([
        ["project", PROJECT_OPTION],
        [
          "status",
          {
            aliases: ["statuses", "state"],
            description:
              "Keep only these workflow statuses; repeat the flag or pass a comma-separated list",
            repeatable: true,
            split: ",",
            type: "enum",
            values: TASK_STATUSES,
          },
        ],
        [
          "priority",
          {
            aliases: ["priorities"],
            description:
              "Keep only these priorities; repeat the flag or pass a comma-separated list",
            repeatable: true,
            split: ",",
            type: "enum",
            values: TASK_PRIORITIES,
          },
        ],
        [
          "label",
          {
            aliases: ["labels"],
            description: "Keep only tasks carrying these label names; repeat or comma-separate",
            placeholder: "name",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        [
          "active",
          {
            description: "Keep only tasks with a live agent thread",
            type: "boolean",
          },
        ],
        [
          "ready",
          {
            description: "Keep only tasks with no open blocker",
            type: "boolean",
          },
        ],
        [
          "blocked",
          {
            description: "Keep only tasks with an open blocker",
            type: "boolean",
          },
        ],
        [
          "search",
          {
            aliases: ["query", "q"],
            description: "Match title and description text",
            placeholder: "query",
            type: "string",
          },
        ],
        [
          "sort",
          {
            default: "manual",
            description: "Row order",
            type: "enum",
            values: TASK_SORTS,
          },
        ],
        [
          "limit",
          {
            default: TASKS_PAGE_DEFAULT_LIMIT,
            description: "Rows per page",
            max: TASKS_PAGE_MAX_LIMIT,
            min: 1,
            type: "integer",
          },
        ],
        [
          "cursor",
          {
            description: "Continue from a previous page's nextCursor with identical filters",
            placeholder: "opaque",
            type: "string",
          },
        ],
        ["json", JSON_OPTION],
      ]),
      run(input, ctx) {
        return guard(async () => {
          const project = await selectedProject(domain, ctx, input.options.project, false);
          const projects = project ? [project] : await listProjects(domain);
          const labelById = await labelsForTaskList(domain, projects);
          const labelIds = input.options.label.map((name) => {
            const matches = [...labelById.values()].filter(
              (label) => label.name.toLowerCase() === name.trim().toLowerCase(),
            );
            if (matches.length === 0) {
              throw new CliError(`label not found: ${name}`, {
                code: "label_not_found",
              });
            }
            if (matches.length > 1 && !project) {
              throw new CliError(
                `label name exists in multiple projects; pass --project: ${name}`,
                { code: "label_ambiguous" },
              );
            }
            const [label] = matches;
            if (!label) {
              throw new Error("Missing matched label");
            }
            return label.id;
          });
          const { limit, ready, blocked } = input.options;
          let dependency: "ready" | "blocked" | undefined;
          if (ready) {
            dependency = "ready";
          } else if (blocked) {
            dependency = "blocked";
          }
          const result = tasksRpcContract.listTasks.output.parse(
            await domain.listTasks(
              tasksRpcContract.listTasks.input.parse({
                activeOnly: input.options.active,
                cursor: input.options.cursor,
                dependency,
                labelIds: labelIds.length > 0 ? labelIds : undefined,
                limit,
                priorities: input.options.priority.length > 0 ? input.options.priority : undefined,
                projectId: project?.id,
                search: input.options.search,
                sort: input.options.sort,
                statuses: input.options.status.length > 0 ? input.options.status : undefined,
              }),
            ),
          );
          const tasks = await Array.fromAsync(result.tasks, async (task) => {
            const threadResult = tasksRpcContract.listTaskThreads.output.parse(
              await domain.listTaskThreads(
                tasksRpcContract.listTaskThreads.input.parse({
                  taskId: task.id,
                }),
              ),
            );
            return {
              ...task,
              agentsWorking: threadResult.taskThreads.filter((thread) =>
                ACTIVE_THREAD_STATUSES.has(thread.liveStatus),
              ).length,
              labels: task.labelIds.map((id) => labelById.get(id)?.name ?? id),
            };
          });
          if (input.options.json) {
            return JSON.stringify(
              orderedCliFields([
                ["tasks", tasks],
                ["nextCursor", result.nextCursor],
                ["limit", limit],
              ]),
            );
          }
          const output = table(
            ["KEY", "STATUS", "PRIORITY", "DUE", "TITLE", "LABELS", "AGENTS", "BLOCKED BY"],
            tasks.map((task) => [
              task.key,
              task.status,
              task.priority,
              task.dueDate ?? "-",
              task.title,
              task.labels.join(", ") || "-",
              task.agentsWorking,
              openBlockerKeys(task).join(", ") || "-",
            ]),
            "No tasks.",
          );
          return result.nextCursor === null
            ? output
            : `${output}\n\nMore results are available. Re-run with the same filters and add: --limit ${limit} --cursor ${result.nextCursor}`;
        });
      },
      summary: "List and filter tasks",
    }),

    show: cliCommand({
      aliases: ["get"],
      options: { json: JSON_OPTION },
      positionals: [KEY_POSITIONAL],
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const project = await resolveProject(domain, task.projectId);
          const allLabels = await projectLabels(domain, project.id);
          const labelById = new Map(allLabels.map((label) => [label.id, label]));
          const labels = task.labelIds.flatMap((id) => {
            const label = labelById.get(id);
            return label ? [label] : [];
          });
          const subtasks = await listAllTasks(
            domain,
            tasksRpcContract.listTasks.input.parse({
              parentTaskId: task.id,
            }),
          );
          const attachments = store.tasks.listTaskAttachments(task.id);
          const { taskThreads } = tasksRpcContract.listTaskThreads.output.parse(
            await domain.listTaskThreads(
              tasksRpcContract.listTaskThreads.input.parse({
                taskId: task.id,
              }),
            ),
          );
          const { pullRequests, unavailableThreadIds } =
            tasksRpcContract.listTaskPullRequests.output.parse(
              await domain.listTaskPullRequests(
                tasksRpcContract.listTaskPullRequests.input.parse({
                  taskId: task.id,
                }),
              ),
            );
          if (input.options.json) {
            return JSON.stringify(
              orderedCliFields([
                ["task", task],
                ["project", project],
                ["labels", labels],
                ["blockedBy", task.blockedBy ?? []],
                ["blocks", task.blocks ?? []],
                ["blocked", task.blocked ?? false],
                ["subtasks", subtasks],
                ["attachments", attachments],
                ["taskThreads", taskThreads],
                ["pullRequests", pullRequests],
                ["pullRequestUnavailableThreadIds", unavailableThreadIds],
              ]),
            );
          }
          return [
            detail([
              ["Task", `${task.key} — ${task.title}`],
              ["ID", task.id],
              ["Project", `${project.prefix} — ${project.name}`],
              ["Status", task.status],
              ["Blocked", task.blocked ? `yes, by ${openBlockerKeys(task).join(", ")}` : "no"],
              ["Priority", task.priority],
              ["Due", task.dueDate ?? "-"],
              ["Parent", task.parentTaskId ?? "-"],
              ["Created by thread", task.createdByThreadId ?? "-"],
              ["Labels", labels.map((label) => label.name).join(", ") || "-"],
              ["Created", task.createdAt],
              ["Updated", task.updatedAt],
            ]),
            `Description\n${task.description || "(none)"}`,
            `Blocked by\n${dependencyTable(task.blockedBy ?? [])}`,
            `Blocks\n${dependencyTable(task.blocks ?? [])}`,
            `Sub-tasks\n${table(
              ["KEY", "STATUS", "PRIORITY", "TITLE"],
              subtasks.map((subtask) => [
                subtask.key,
                subtask.status,
                subtask.priority,
                subtask.title,
              ]),
              "(none)",
            )}`,
            `Attachments\n${table(
              ["ID", "NAME", "SIZE"],
              attachments.map((attachment) => [
                attachment.id,
                attachment.fileName,
                bytes(attachment.sizeBytes),
              ]),
              "(none)",
            )}`,
            `Attached threads\n${table(
              ["THREAD", "STATUS", "PRESET", "TITLE"],
              taskThreads.map((thread) => [
                thread.threadId,
                thread.liveStatus,
                thread.presetName,
                thread.title,
              ]),
              "(none)",
            )}`,
            `Pull requests\n${table(
              ["PR", "STATE", "TITLE", "URL"],
              pullRequests.map((pullRequest) => [
                `#${pullRequest.number}`,
                pullRequest.state,
                pullRequest.title,
                pullRequest.url,
              ]),
              "(none)",
            )}${
              unavailableThreadIds.length > 0
                ? `\nPR lookup unavailable for: ${unavailableThreadIds.join(", ")}`
                : ""
            }`,
          ].join("\n\n");
        });
      },
      suggestFor: ["view", "read", "info", "detail", "details", "describe"],
      summary: "Show full task details",
    }),

    update: cliCommand({
      constraints: [
        {
          kind: "at-most-one",
          options: ["description", "description-file"],
        },
        { kind: "at-most-one", options: ["due", "no-due"] },
        { kind: "at-most-one", options: ["parent", "no-parent"] },
        {
          kind: "requires",
          needs: ["description-file"],
          option: "machine",
        },
      ],
      options: orderedCliFields([
        [
          "status",
          {
            aliases: ["state"],
            description:
              "New workflow status; use in_review while a linked PR is open or draft; done checks linked PRs and requires all criteria met",
            type: "enum",
            values: TASK_STATUSES,
          },
        ],
        [
          "priority",
          {
            description: "New priority",
            type: "enum",
            values: TASK_PRIORITIES,
          },
        ],
        [
          "title",
          {
            aliases: ["name", "subject"],
            description: "New title",
            type: "string",
          },
        ],
        [
          "description",
          {
            aliases: ["body", "details", "text", "content"],
            description: "Replacement markdown description; use --description-file for long text",
            placeholder: "markdown",
            type: "string",
          },
        ],
        [
          "description-file",
          {
            description:
              "Read the replacement description from this regular UTF-8 file on the invoking machine; stdin paths are not supported",
            placeholder: "path",
            type: "string",
          },
        ],
        [
          "due",
          {
            aliases: ["due-date"],
            description: "New due date as a calendar date, YYYY-MM-DD",
            placeholder: "YYYY-MM-DD",
            type: "string",
          },
        ],
        ["no-due", { description: "Clear the due date", type: "boolean" }],
        [
          "parent",
          {
            description: "New parent task key or id; tasks support at most one level of sub-tasks",
            placeholder: "key-or-id",
            type: "string",
          },
        ],
        [
          "no-parent",
          {
            description: "Promote the task to the top level",
            type: "boolean",
          },
        ],
        [
          "add-label",
          {
            description: "Existing label name to add; repeat or comma-separate",
            placeholder: "name",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        [
          "remove-label",
          {
            description: "Label name to remove; repeat or comma-separate",
            placeholder: "name",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        [
          "blocked-by",
          {
            description: "Task that must be done before this task; repeat or comma-separate",
            placeholder: "key-or-id",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        [
          "unblocked-by",
          {
            description: "Remove this task from the blockers; repeat or comma-separate",
            placeholder: "key-or-id",
            repeatable: true,
            split: ",",
            type: "string",
          },
        ],
        ["machine", MACHINE_OPTION],
        ["json", JSON_OPTION],
      ]),
      positionals: [KEY_POSITIONAL],
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dueDate = input.options.due;
          const noDue = input.options["no-due"];
          const parentAddress = input.options.parent;
          const noParent = input.options["no-parent"];
          const parent =
            parentAddress === undefined ? undefined : await resolveTask(domain, parentAddress);
          const descriptionFile = input.options["description-file"];
          const clientHostId =
            descriptionFile === undefined
              ? undefined
              : await resolveClientHostId(bb, domain, input.options.machine, ctx);
          const description = await readTextOption(
            bb,
            ctx,
            clientHostId,
            input.options.description,
            descriptionFile,
          );
          const labels = await projectLabels(domain, task.projectId);
          const nextLabels = new Set(task.labelIds);
          for (const name of input.options["add-label"]) {
            nextLabels.add(resolveLabel(labels, name).id);
          }
          for (const name of input.options["remove-label"]) {
            nextLabels.delete(resolveLabel(labels, name).id);
          }
          const labelsChanged =
            input.options["add-label"].length > 0 || input.options["remove-label"].length > 0;
          const addBlockerTaskIds = await resolveTaskIds(domain, input.options["blocked-by"]);
          const removeBlockerTaskIds = await resolveTaskIds(domain, input.options["unblocked-by"]);
          const changes = [
            input.options.status,
            input.options.priority,
            input.options.title,
            description,
            dueDate,
            parentAddress,
          ];
          const hasChanges = [
            changes.some((value) => value !== undefined),
            noDue,
            noParent,
            labelsChanged,
            addBlockerTaskIds.length > 0,
            removeBlockerTaskIds.length > 0,
          ].some(Boolean);
          if (!hasChanges) {
            throw new CliError("no task changes were provided", {
              code: "no_changes",
            });
          }
          const result = tasksRpcContract.updateTask.output.parse(
            await domain.updateTask(
              tasksRpcContract.updateTask.input.parse({
                addBlockerTaskIds,
                description,
                dueDate: noDue ? null : dueDate,
                labelIds: labelsChanged ? [...nextLabels] : undefined,
                parentTaskId:
                  parentAddress === undefined && !noParent ? undefined : (parent?.id ?? null),
                priority: input.options.priority,
                removeBlockerTaskIds,
                status: input.options.status,
                taskId: task.id,
                title: input.options.title,
              }),
            ),
          );
          const updated = unwrapTask(result);
          const warnings = result.ok ? (result.warnings ?? []) : [];
          if (input.options.json) {
            return JSON.stringify(
              warnings.length > 0 ? { task: updated, warnings } : { task: updated },
            );
          }
          return withWarnings(`Updated ${updated.key}  ${updated.title}`, warnings);
        });
      },
      summary: "Update task fields and labels",
    }),
  };
};
