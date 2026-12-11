import { cliCommand } from "@get-bb/plugin-sdk";
import { tasksRpcContract } from "../shared/contract";
import { resolveTask } from "./boundary";
import {
  CliError,
  JSON_OPTION,
  KEY_POSITIONAL,
  groupCommand,
  guard,
  orderedCliFields,
  resolveContextThreadId,
} from "./common";
import type { TasksDomain } from "./common";
import { table } from "./format";

const URL_POSITIONAL = {
  description: "GitHub pull request URL (https://github.com/<owner>/<repo>/pull/<number>)",
  name: "url",
  required: true,
} as const;

export const pullRequestCommands = function pullRequestCommands(domain: TasksDomain) {
  return orderedCliFields([
    [
      "pr",
      groupCommand("pr", "Link, unlink, or list explicit pull requests on a task", [
        ["link", "Link a GitHub pull request URL to a task"],
        ["unlink", "Remove an explicit pull request link from a task"],
        ["list", "List explicit pull request links on a task"],
      ]),
    ],
    [
      "pr link",
      cliCommand({
        constraints: [{ kind: "at-most-one", options: ["thread", "no-thread"] }],
        options: orderedCliFields([
          [
            "thread",
            {
              aliases: ["thread-id"],
              description:
                "Thread to associate with this PR; defaults to BB_THREAD_ID or the invoking thread",
              placeholder: "thread-id",
              type: "string",
            },
          ],
          [
            "no-thread",
            {
              description: "Link the PR to the task without binding a specific thread",
              type: "boolean",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [KEY_POSITIONAL, URL_POSITIONAL],
        run(input, ctx) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const threadId = input.options["no-thread"]
              ? null
              : resolveContextThreadId(input.options.thread, ctx);
            const result = tasksRpcContract.linkTaskPullRequest.output.parse(
              await domain.linkTaskPullRequest(
                tasksRpcContract.linkTaskPullRequest.input.parse({
                  taskId: task.id,
                  threadId,
                  url: input.positionals.url,
                }),
              ),
            );
            if (!result.ok) {
              throw new CliError(result.error.message, { code: result.error.code });
            }
            return input.options.json
              ? JSON.stringify({
                  pullRequestLink: result.pullRequestLink,
                  task,
                })
              : `Linked ${result.pullRequestLink.url} to ${task.key}${
                  result.pullRequestLink.threadId
                    ? ` (thread ${result.pullRequestLink.threadId})`
                    : ""
                }`;
          });
        },
        summary: "Link a GitHub pull request URL to a task",
      }),
    ],
    [
      "pr unlink",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [KEY_POSITIONAL, URL_POSITIONAL],
        run(input) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = tasksRpcContract.unlinkTaskPullRequest.output.parse(
              await domain.unlinkTaskPullRequest(
                tasksRpcContract.unlinkTaskPullRequest.input.parse({
                  taskId: task.id,
                  url: input.positionals.url,
                }),
              ),
            );
            if (input.options.json) {
              return JSON.stringify({ ...result, task });
            }
            if (result.removed) {
              return `Unlinked ${result.url ?? input.positionals.url} from ${task.key}`;
            }
            return `Pull request link not found on ${task.key}: ${input.positionals.url}`;
          });
        },
        summary: "Remove an explicit pull request link from a task",
      }),
    ],
    [
      "pr list",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [KEY_POSITIONAL],
        run(input) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = tasksRpcContract.listTaskPullRequestLinks.output.parse(
              await domain.listTaskPullRequestLinks(
                tasksRpcContract.listTaskPullRequestLinks.input.parse({
                  taskId: task.id,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({
                  pullRequestLinks: result.pullRequestLinks,
                  task,
                })
              : table(
                  ["PR", "THREAD", "URL", "LINKED AT"],
                  result.pullRequestLinks.map((link) => [
                    `#${link.number}`,
                    link.threadId ?? "-",
                    link.url,
                    link.createdAt,
                  ]),
                  "No explicit pull request links.",
                );
          });
        },
        summary: "List explicit pull request links on a task",
      }),
    ],
  ]);
};
