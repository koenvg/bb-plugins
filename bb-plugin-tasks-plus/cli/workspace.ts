import { cliCommand } from "@get-bb/plugin-sdk";
import { orderedCliFields, CliError, JSON_OPTION, guard } from "./common";
import type { TasksDomain, PluginStatus } from "./common";
import { detail } from "./format";
import { seedDemo } from "./seed";

export const workspaceCommands = function workspaceCommands(
  domain: TasksDomain,
  status: PluginStatus,
) {
  return orderedCliFields([
    [
      "status",
      cliCommand({
        description:
          "Plugin health only. To filter tasks by workflow status run bb tasks list --status <status>; to change one run bb tasks update <key-or-id> --status <status>.",
        options: { json: JSON_OPTION },
        run(input) {
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify(status)
              : `${status.name} ${status.version}`,
          };
        },
        summary: "Show the Tasks plugin name and version",
      }),
    ],
    [
      "seed-demo",
      cliCommand({
        options: orderedCliFields([
          [
            "yes",
            {
              description: "Confirm writing sample data into this workspace",
              type: "boolean",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        run(input, ctx) {
          return guard(async () => {
            if (!input.options.yes) {
              throw new CliError("seed-demo creates sample data; re-run with --yes", {
                code: "confirmation_required",
              });
            }
            const result = await seedDemo(domain, ctx.projectId);
            return input.options.json
              ? JSON.stringify(result)
              : detail([
                  ["Folders", result.foldersCreated],
                  ["Projects", result.projectsCreated],
                  ["Labels", result.labelsCreated],
                  ["Tasks", result.tasksCreated],
                  ["BB project", result.linkedBbProjectId ?? "-"],
                ]);
          });
        },
        summary: "Create sample folders, projects, labels, tasks",
      }),
    ],
  ]);
};
