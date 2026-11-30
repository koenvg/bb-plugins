import { cliCommand } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishProjectsChanged } from "../api";
import type { TasksApiStore } from "../api";
import { tasksRpcContract } from "../shared/contract";
import type { Project, Folder } from "../shared/contract";
import { orderedCliFields, CliError, JSON_OPTION, guard, groupCommand } from "./common";
import type { TasksDomain } from "./common";
import { listProjects, normalizePrefix, resolveProject, resolveFolder } from "./boundary";
import { detail, table } from "./format";
import { allocatePrefix } from "./prefix";

const DEFAULT_PROJECT_COLOR = "blue";

const derivePrefix = function derivePrefix(name: string, projects: readonly Project[]): string {
  let base = name.toUpperCase().replace(/[^A-Z0-9]/gu, "");
  if (!base || !/^[A-Z]/u.test(base)) {
    base = `P${base}`;
  }
  base = base.slice(0, 10);
  const prefix = allocatePrefix(base, new Set(projects.map((project) => project.prefix)));
  if (prefix === null) {
    throw new CliError(`could not derive a unique prefix from ${name}`);
  }
  return prefix;
};

const projectTable = function projectTable(
  projects: readonly Project[],
  folders: readonly Folder[],
) {
  const folderNames = new Map(folders.map((folder) => [folder.id, folder.name]));
  return table(
    ["PREFIX", "NAME", "FOLDER", "BB PROJECT", "ID"],
    projects.map((project) => [
      project.prefix,
      project.name,
      project.folderId ? (folderNames.get(project.folderId) ?? project.folderId) : "-",
      project.linkedBbProjectId ?? "-",
      project.id,
    ]),
    "No projects.",
  );
};

export const projectCommands = function projectCommands(
  bb: BbPluginApi,
  store: TasksApiStore,
  domain: TasksDomain,
) {
  return orderedCliFields([
    [
      "project",
      groupCommand("project", "Create, list, show, or update tracker projects", [
        ["create", "Create a tracker project"],
        ["list", "List tracker projects"],
        ["show", "Show one tracker project"],
        ["update", "Rename, recolor, refile, or relink a project"],
      ]),
    ],
    [
      "project create",
      cliCommand({
        options: orderedCliFields([
          [
            "name",
            {
              description: "Human-readable project name",
              required: true,
              type: "string",
            },
          ],
          [
            "prefix",
            {
              description:
                "Task key prefix: uppercase letters and digits, starts with a letter, at most 10 characters (derived from --name when omitted)",
              placeholder: "PREFIX",
              type: "string",
            },
          ],
          [
            "folder",
            {
              description: "Folder that holds the project",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          [
            "link-bb-project",
            {
              aliases: ["bb-project", "link-project"],
              description: "bb project id (proj_...) whose threads track this tracker project",
              placeholder: "proj_id",
              type: "string",
            },
          ],
          [
            "color",
            {
              default: DEFAULT_PROJECT_COLOR,
              description: "Accent color name",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        run(input) {
          return guard(async () => {
            const name = input.options.name;
            const projects = await listProjects(domain);
            const folderAddress = input.options.folder;
            const folder = folderAddress ? await resolveFolder(domain, folderAddress) : undefined;
            const result = tasksRpcContract.createProject.output.parse(
              await domain.createProject(
                tasksRpcContract.createProject.input.parse({
                  color: input.options.color,
                  folderId: folder?.id ?? null,
                  linkedBbProjectId: input.options["link-bb-project"] ?? null,
                  name,
                  prefix: input.options.prefix
                    ? normalizePrefix(input.options.prefix)
                    : derivePrefix(name, projects),
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify(result)
              : `Created project ${result.project.prefix}  ${result.project.name}`;
          });
        },
        summary: "Create a tracker project",
        unexpectedPositionalHint: "the project name belongs in --name <name>.",
      }),
    ],
    [
      "project list",
      cliCommand({
        options: { json: JSON_OPTION },
        run(input) {
          return guard(async () => {
            const projects = await listProjects(domain);
            const folders = tasksRpcContract.listFolders.output.parse(
              await domain.listFolders(tasksRpcContract.listFolders.input.parse(null)),
            ).folders;
            return input.options.json
              ? JSON.stringify({ projects })
              : projectTable(projects, folders);
          });
        },
        summary: "List tracker projects",
      }),
    ],
    [
      "project show",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [
          {
            description: "Tracker project prefix such as ABC, or its ULID",
            name: "prefix-or-id",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const project = await resolveProject(domain, input.positionals["prefix-or-id"]);
            const folder = project.folderId ? await resolveFolder(domain, project.folderId) : null;
            if (input.options.json) {
              return JSON.stringify(
                orderedCliFields([
                  ["project", project],
                  ["folder", folder],
                ]),
              );
            }
            return detail([
              ["Project", `${project.prefix} — ${project.name}`],
              ["ID", project.id],
              ["Color", project.color],
              ["Folder", folder?.name ?? "-"],
              ["BB project", project.linkedBbProjectId ?? "-"],
              ["Next task", `${project.prefix}-${project.nextTaskNumber}`],
              ["Created", project.createdAt],
            ]);
          });
        },
        summary: "Show one tracker project",
      }),
    ],
    [
      "project update",
      cliCommand({
        constraints: [
          { kind: "at-most-one", options: ["folder", "no-folder"] },
          {
            kind: "at-most-one",
            options: ["link-bb-project", "unlink-bb-project"],
          },
        ],
        options: orderedCliFields([
          ["name", { description: "New project name", type: "string" }],
          ["color", { description: "New accent color name", type: "string" }],
          [
            "folder",
            {
              description: "Folder that holds the project",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          [
            "no-folder",
            {
              description: "Move the project to the top level",
              type: "boolean",
            },
          ],
          [
            "link-bb-project",
            {
              aliases: ["bb-project", "link-project"],
              description: "bb project id (proj_...) to link",
              placeholder: "proj_id",
              type: "string",
            },
          ],
          [
            "unlink-bb-project",
            {
              description: "Remove the bb project link",
              type: "boolean",
            },
          ],
          [
            "rename-prefix",
            {
              description: "New task key prefix; existing task keys are rewritten",
              placeholder: "PREFIX",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [
          {
            description: "Tracker project prefix such as ABC, or its ULID",
            name: "prefix-or-id",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const project = await resolveProject(domain, input.positionals["prefix-or-id"]);
            const folderAddress = input.options.folder;
            const folder = folderAddress ? await resolveFolder(domain, folderAddress) : undefined;
            const changes = {
              color: input.options.color,
              folderId: input.options["no-folder"] ? null : folder?.id,
              linkedBbProjectId: input.options["unlink-bb-project"]
                ? null
                : input.options["link-bb-project"],
              name: input.options.name,
            };
            const renamePrefix = input.options["rename-prefix"];
            if (
              renamePrefix === undefined &&
              changes.name === undefined &&
              changes.color === undefined &&
              changes.folderId === undefined &&
              changes.linkedBbProjectId === undefined
            ) {
              throw new CliError("no project changes were provided", {
                code: "no_changes",
              });
            }
            const renameInput =
              renamePrefix === undefined
                ? undefined
                : tasksRpcContract.renameProjectPrefix.input.parse({
                    prefix: normalizePrefix(renamePrefix),
                    projectId: project.id,
                  });
            const hasFieldChanges =
              changes.name !== undefined ||
              changes.color !== undefined ||
              changes.folderId !== undefined ||
              changes.linkedBbProjectId !== undefined;
            const updateInput = hasFieldChanges
              ? tasksRpcContract.updateProject.input.parse({
                  projectId: project.id,
                  ...changes,
                })
              : undefined;
            if (renameInput && store.projectPrefixExists(renameInput.prefix, project.id)) {
              throw new CliError(`Project prefix is already in use: ${renameInput.prefix}`);
            }
            const updated = store.transaction(() =>
              store.tasks.updateProject(project.id, {
                color: updateInput?.color,
                folderId: updateInput?.folderId,
                linkedBbProjectId: updateInput?.linkedBbProjectId,
                name: updateInput?.name,
                prefix: renameInput?.prefix,
              }),
            );
            publishProjectsChanged(bb, updated.id);
            return input.options.json
              ? JSON.stringify({ project: updated })
              : `Updated project ${updated.prefix}  ${updated.name}`;
          });
        },
        summary: "Rename, recolor, refile, or relink a tracker project",
      }),
    ],
    [
      "folder",
      groupCommand("folder", "Create, list, update, or delete project folders", [
        ["create", "Create a folder"],
        ["list", "List folders"],
        ["update", "Rename or move a folder"],
        ["delete", "Delete a folder, keeping its contents"],
      ]),
    ],
    [
      "folder create",
      cliCommand({
        options: orderedCliFields([
          [
            "name",
            {
              description: "Folder name",
              required: true,
              type: "string",
            },
          ],
          [
            "parent",
            {
              description: "Parent folder id or name",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        run(input) {
          return guard(async () => {
            const parentAddress = input.options.parent;
            const parent = parentAddress ? await resolveFolder(domain, parentAddress) : undefined;
            const result = tasksRpcContract.createFolder.output.parse(
              await domain.createFolder(
                tasksRpcContract.createFolder.input.parse({
                  name: input.options.name,
                  parentFolderId: parent?.id ?? null,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify(result)
              : `Created folder ${result.folder.name}  ${result.folder.id}`;
          });
        },
        summary: "Create a project folder",
        unexpectedPositionalHint: "the folder name belongs in --name <name>.",
      }),
    ],
    [
      "folder list",
      cliCommand({
        options: { json: JSON_OPTION },
        run(input) {
          return guard(async () => {
            const result = tasksRpcContract.listFolders.output.parse(
              await domain.listFolders(tasksRpcContract.listFolders.input.parse(null)),
            );
            const names = new Map(result.folders.map((folder) => [folder.id, folder.name]));
            return input.options.json
              ? JSON.stringify(result)
              : table(
                  ["NAME", "PARENT", "ID"],
                  result.folders.map((folder) => [
                    folder.name,
                    folder.parentFolderId
                      ? (names.get(folder.parentFolderId) ?? folder.parentFolderId)
                      : "-",
                    folder.id,
                  ]),
                  "No folders.",
                );
          });
        },
        summary: "List project folders",
      }),
    ],
    [
      "folder update",
      cliCommand({
        constraints: [{ kind: "at-most-one", options: ["parent", "no-parent"] }],
        options: orderedCliFields([
          ["name", { description: "New folder name", type: "string" }],
          [
            "parent",
            {
              description: "New parent folder id or name",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          [
            "no-parent",
            {
              description: "Move the folder to the top level",
              type: "boolean",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [
          {
            description: "Folder id or its unique name",
            name: "id-or-name",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const folder = await resolveFolder(domain, input.positionals["id-or-name"]);
            const parentAddress = input.options.parent;
            const noParent = input.options["no-parent"];
            const name = input.options.name;
            if (name === undefined && parentAddress === undefined && !noParent) {
              throw new CliError("no folder changes were provided", {
                code: "no_changes",
              });
            }
            const parent = parentAddress ? await resolveFolder(domain, parentAddress) : null;
            const renameInput =
              name === undefined
                ? undefined
                : tasksRpcContract.renameFolder.input.parse({
                    folderId: folder.id,
                    name,
                  });
            const moveInput =
              parentAddress === undefined && !noParent
                ? undefined
                : tasksRpcContract.moveFolder.input.parse({
                    folderId: folder.id,
                    parentFolderId: parent?.id ?? null,
                  });
            const updated = store.transaction(() =>
              store.tasks.updateFolder(folder.id, {
                name: renameInput?.name,
                parentFolderId: moveInput?.parentFolderId,
              }),
            );
            publishProjectsChanged(bb, null);
            return input.options.json
              ? JSON.stringify({ folder: updated })
              : `Updated folder ${updated.name}  ${updated.id}`;
          });
        },
        summary: "Rename or move a project folder",
      }),
    ],
    [
      "folder delete",
      cliCommand({
        description:
          "Deleting a folder moves its projects and subfolders to the top level. No tasks are deleted.",
        options: { json: JSON_OPTION },
        positionals: [
          {
            description: "Folder id or its unique name",
            name: "id-or-name",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const address = input.positionals["id-or-name"];
            const folder = await resolveFolder(domain, address);
            const result = tasksRpcContract.deleteFolder.output.parse(
              await domain.deleteFolder(
                tasksRpcContract.deleteFolder.input.parse({
                  folderId: folder.id,
                }),
              ),
            );
            if (!result.deleted) {
              throw new CliError(
                `folder not found: ${address} (it was deleted by another client)`,
                {
                  code: "folder_not_found",
                },
              );
            }
            if (input.options.json) {
              return JSON.stringify({ ...result, folder });
            }
            const projectCount = result.movedProjectIds.length;
            const folderCount = result.movedFolderIds.length;
            const moved = [
              projectCount > 0 ? `${projectCount} project${projectCount > 1 ? "s" : ""}` : null,
              folderCount > 0 ? `${folderCount} subfolder${folderCount > 1 ? "s" : ""}` : null,
            ].filter((part) => part !== null);
            return moved.length === 0
              ? `Deleted folder ${folder.name}`
              : `Deleted folder ${folder.name}; ${moved.join(" and ")} moved to the top level. No tasks were deleted.`;
          });
        },
        summary: "Delete a folder and unfile its contents",
      }),
    ],
  ]);
};
