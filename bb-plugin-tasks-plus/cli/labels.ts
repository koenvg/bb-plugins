import { cliCommand } from "@get-bb/plugin-sdk";
import { tasksRpcContract } from "../shared/contract";
import {
  orderedCliFields,
  JSON_OPTION,
  REQUIRED_PROJECT_OPTION,
  guard,
  groupCommand,
} from "./common";
import type { TasksDomain } from "./common";
import { requiredProject, projectLabels, resolveLabel } from "./boundary";
import { table } from "./format";

const DEFAULT_LABEL_COLOR = "gray";

export const labelCommands = function labelCommands(domain: TasksDomain) {
  return orderedCliFields([
    [
      "label",
      groupCommand("label", "Create, list, or delete project labels", [
        ["create", "Create a label in a project"],
        ["list", "List a project's labels"],
        ["delete", "Delete a label"],
      ]),
    ],
    [
      "label create",
      cliCommand({
        options: orderedCliFields([
          ["project", REQUIRED_PROJECT_OPTION],
          ["name", { description: "Label name", required: true, type: "string" }],
          [
            "color",
            {
              default: DEFAULT_LABEL_COLOR,
              description: "Label color name",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        run(input, ctx) {
          return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const result = tasksRpcContract.createLabel.output.parse(
              await domain.createLabel(
                tasksRpcContract.createLabel.input.parse({
                  color: input.options.color,
                  name: input.options.name,
                  projectId: project.id,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify(result)
              : `Created label ${result.label.name}  ${result.label.id}`;
          });
        },
        summary: "Create a project label",
        unexpectedPositionalHint: "the label name belongs in --name <name>.",
      }),
    ],
    [
      "label list",
      cliCommand({
        options: orderedCliFields([
          ["project", REQUIRED_PROJECT_OPTION],
          ["json", JSON_OPTION],
        ]),
        run(input, ctx) {
          return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const labels = await projectLabels(domain, project.id);
            return input.options.json
              ? JSON.stringify({ labels })
              : table(
                  ["NAME", "COLOR", "ID"],
                  labels.map((label) => [label.name, label.color, label.id]),
                  "No labels.",
                );
          });
        },
        summary: "List a project's labels",
      }),
    ],
    [
      "label delete",
      cliCommand({
        options: orderedCliFields([
          ["project", REQUIRED_PROJECT_OPTION],
          ["json", JSON_OPTION],
        ]),
        positionals: [
          {
            description: "Label name or its ULID",
            name: "name-or-id",
            required: true,
          },
        ],
        run(input, ctx) {
          return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const label = resolveLabel(
              await projectLabels(domain, project.id),
              input.positionals["name-or-id"],
            );
            const result = tasksRpcContract.deleteLabel.output.parse(
              await domain.deleteLabel(
                tasksRpcContract.deleteLabel.input.parse({
                  labelId: label.id,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({ ...result, label })
              : `Deleted label ${label.name}`;
          });
        },
        summary: "Delete a project label",
      }),
    ],
  ]);
};
