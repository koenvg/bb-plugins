import { cliCommand } from "@get-bb/plugin-sdk";
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import { blockedWorkWarnings } from "../api";
import type { TasksApiStore } from "../api";
import { delegationRpcContract } from "../delegate/contract";
import { handlers as delegationHandlers } from "../delegate";
import { tasksRpcContract } from "../shared/contract";
import {
  orderedCliFields,
  JSON_OPTION,
  KEY_POSITIONAL,
  CliError,
  guard,
  resolveContextThreadId,
  withWarnings,
} from "./common";
import type { TasksDomain } from "./common";
import { resolveTask, resolvePreset, listPresets } from "./boundary";
import { table } from "./format";

const resolveInvokingThreadId = function resolveInvokingThreadId(
  thread: string | undefined,
  ctx: PluginCliContext,
): string {
  const threadId = resolveContextThreadId(thread, ctx);
  if (!threadId) {
    throw new CliError("missing --thread and BB_THREAD_ID is not set", {
      code: "missing_required",
    });
  }
  return threadId;
};

export const delegationCommands = function delegationCommands(
  bb: BbPluginApi,
  store: TasksApiStore,
  domain: TasksDomain,
) {
  return orderedCliFields([
    [
      "dispatch",
      cliCommand({
        aliases: ["delegate"],
        options: orderedCliFields([
          [
            "preset",
            {
              description: "Dispatch preset name or id; run bb tasks preset list to see them",
              placeholder: "name-or-id",
              required: true,
              type: "string",
            },
          ],
          [
            "instructions",
            {
              aliases: ["extra-instructions"],
              description: "Extra instructions for this dispatch only",
              placeholder: "text",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [KEY_POSITIONAL],
        run(input) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const preset = resolvePreset(await listPresets(domain), input.options.preset);
            const result = delegationRpcContract.delegate.output.parse(
              await delegationHandlers(bb, store).delegate(
                delegationRpcContract.delegate.input.parse({
                  extraInstructions: input.options.instructions,
                  presetId: preset.id,
                  taskId: task.id,
                }),
              ),
            );
            const warnings = blockedWorkWarnings(task);
            if (input.options.json) {
              return JSON.stringify({
                ...orderedCliFields([
                  ["task", task],
                  ["preset", preset],
                ]),
                ...result,
                ...(warnings.length > 0 ? { warnings } : {}),
              });
            }
            return withWarnings(result.threadId, warnings);
          });
        },
        suggestFor: ["start", "run", "spawn"],
        summary: "Dispatch a task to a new agent thread",
      }),
    ],
    [
      "attach",
      cliCommand({
        options: orderedCliFields([
          [
            "thread",
            {
              aliases: ["thread-id"],
              description: "Thread to attach; defaults to BB_THREAD_ID or the invoking thread",
              placeholder: "thread-id",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [KEY_POSITIONAL],
        run(input, ctx) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const threadId = resolveInvokingThreadId(input.options.thread, ctx);
            const result = delegationRpcContract.taskThreadsAttach.output.parse(
              await delegationHandlers(bb, store).taskThreadsAttach(
                delegationRpcContract.taskThreadsAttach.input.parse({
                  taskId: task.id,
                  threadId,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({ task, ...result })
              : `Attached ${result.threadId} to ${task.key}`;
          });
        },
        summary: "Attach an existing agent thread to a task",
      }),
    ],
    [
      "detach",
      cliCommand({
        options: orderedCliFields([
          [
            "thread",
            {
              aliases: ["thread-id"],
              description: "Thread to detach; defaults to BB_THREAD_ID or the invoking thread",
              placeholder: "thread-id",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [KEY_POSITIONAL],
        run(input, ctx) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const threadId = resolveInvokingThreadId(input.options.thread, ctx);
            const result = delegationRpcContract.taskThreadsDetach.output.parse(
              await delegationHandlers(bb, store).taskThreadsDetach(
                delegationRpcContract.taskThreadsDetach.input.parse({
                  taskId: task.id,
                  threadId,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({ task, ...result })
              : `Detached ${result.threadId} from ${task.key}`;
          });
        },
        summary: "Detach an agent thread from a task",
      }),
    ],
    [
      "threads",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [KEY_POSITIONAL],
        run(input) {
          return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = tasksRpcContract.listTaskThreads.output.parse(
              await domain.listTaskThreads(
                tasksRpcContract.listTaskThreads.input.parse({
                  taskId: task.id,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({ task, taskThreads: result.taskThreads })
              : table(
                  ["THREAD", "STATUS", "PRESET", "TITLE"],
                  result.taskThreads.map((thread) => [
                    thread.threadId,
                    thread.liveStatus,
                    thread.presetName,
                    thread.title,
                  ]),
                  "No attached threads.",
                );
          });
        },
        summary: "List agent threads attached to a task",
      }),
    ],
  ]);
};
