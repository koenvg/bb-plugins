import { cliCommand } from "@get-bb/plugin-sdk";
import type { BbPluginApi, PluginCliResult } from "@get-bb/plugin-sdk";
import { WebhookError } from "../webhooks";
import type { Webhooks, WebhookScope } from "../webhooks";
import { resolveProject } from "./boundary";
import { readWebhookConfigFile } from "./client-files";
import {
  orderedCliFields,
  CliError,
  JSON_OPTION,
  MACHINE_OPTION,
  PROJECT_OPTION,
  groupCommand,
} from "./common";
import type { TasksDomain } from "./common";

const safeCommand = async function safeCommand(
  action: () => Promise<unknown>,
): Promise<PluginCliResult> {
  try {
    return { exitCode: 0, stdout: JSON.stringify(await action()) };
  } catch (error) {
    if (error instanceof WebhookError) {
      throw new CliError(error.message, { code: `webhook_${error.code}` });
    }
    if (error instanceof CliError && error.code === "webhook_file_error") {
      throw error;
    }
    throw new CliError("Webhook command failed", { code: "webhook_command_failed" });
  }
};
const endpointPositional = [
  { description: "Webhook endpoint id from webhook list", name: "id", required: true },
] as const;

export const webhookCommands = function webhookCommands(
  bb: BbPluginApi,
  domain: TasksDomain,
  webhooks: Webhooks,
) {
  return orderedCliFields([
    [
      "webhook",
      groupCommand("webhook", "Manage task-created webhooks", [
        ["create", "Register an endpoint from a private JSON file"],
        ["rename", "Change or clear an endpoint's display name"],
        ["list", "List redacted endpoint summaries"],
        ["delete", "Delete an endpoint"],
        ["test", "Send a marked sample without creating a task"],
      ]),
    ],
    [
      "webhook create",
      cliCommand({
        options: orderedCliFields([
          [
            "config-file",
            {
              description:
                "Regular UTF-8 JSON file with url and optional name and authorization; keep secrets out of argv",
              required: true,
              type: "string",
            },
          ],
          ["project", PROJECT_OPTION],
          ["machine", MACHINE_OPTION],
          ["json", JSON_OPTION],
        ]),
        run(input, ctx) {
          return safeCommand(async () => {
            let scope: WebhookScope = { kind: "global" };
            if (input.options.project !== undefined) {
              const project = await resolveProject(domain, input.options.project);
              scope = { kind: "tracker", projectId: project.id };
            }
            const json = await readWebhookConfigFile(
              bb,
              domain,
              ctx,
              input.options["config-file"],
              input.options.machine,
            );
            return { endpoint: await webhooks.create(scope, json) };
          });
        },
        summary: "Register a task-created webhook (global unless --project is explicit)",
      }),
    ],
    [
      "webhook list",
      cliCommand({
        options: { json: JSON_OPTION },
        run() {
          return safeCommand(async () => ({ endpoints: await webhooks.list() }));
        },
        summary: "List webhook ids, optional names, scopes and Authorization presence",
      }),
    ],
    [
      "webhook rename",
      cliCommand({
        options: orderedCliFields([
          [
            "name",
            {
              description: "Display name (80 characters max); pass an empty string to clear it",
              required: true,
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: endpointPositional,
        run(input) {
          return safeCommand(async () => ({
            endpoint: await webhooks.rename(input.positionals.id, input.options.name),
          }));
        },
        summary: "Change a webhook display name without sending a delivery",
      }),
    ],
    [
      "webhook delete",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: endpointPositional,
        run(input) {
          return safeCommand(async () =>
            orderedCliFields([
              ["endpoint", await webhooks.delete(input.positionals.id)],
              ["deleted", true],
            ]),
          );
        },
        summary: "Delete a webhook endpoint",
      }),
    ],
    [
      "webhook test",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: endpointPositional,
        run(input) {
          return safeCommand(() => webhooks.test(input.positionals.id));
        },
        summary: "Send a marked task.created sample and report a safe delivery outcome",
      }),
    ],
  ]);
};
