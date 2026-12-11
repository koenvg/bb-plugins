import { PluginCliError, cliCommand } from "@get-bb/plugin-sdk";
import type { PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { registerHandlers } from "../api";
import { errorMessage } from "../shared/errors";
import { oneLine } from "./format";

const JSON_OPTION = {
  description: "Emit machine-readable JSON",
  type: "boolean",
} as const;

const MACHINE_OPTION = {
  description:
    "Enrolled machine that owns the file paths; defaults to the invoking thread's machine, otherwise the server's",
  placeholder: "id-or-name",
  type: "string",
} as const;

const PROJECT_OPTION = {
  description:
    "Tracker project prefix or id such as ABC, never a bb project id (proj_...); run bb tasks project list",
  placeholder: "prefix-or-id",
  type: "string",
} as const;

const REQUIRED_PROJECT_OPTION = {
  ...PROJECT_OPTION,
  description: `${PROJECT_OPTION.description} (required)`,
} as const;

const KEY_POSITIONAL = {
  description: "Task key such as ABC-12 (case-insensitive) or its ULID",
  name: "key-or-id",
  required: true,
} as const;

interface PluginStatus {
  name: string;
  version: string;
}

type TasksDomain = ReturnType<typeof registerHandlers>;

class CliError extends PluginCliError {
  override name = "CliError";
  constructor(message: string, options?: { code?: string; hint?: string; exitCode?: number }) {
    super(oneLine(message), options);
  }
}

const friendlyError = function friendlyError(error: unknown): string {
  if (error instanceof PluginCliError) {
    return error.message;
  }
  if (error instanceof z.ZodError) {
    const [issue] = error.issues;
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return `${path}${issue?.message ?? "invalid input"}`;
  }
  const message = errorMessage(error);
  if (message.includes("UNIQUE constraint failed: projects.prefix")) {
    return "project prefix is already in use";
  }
  if (message.includes("UNIQUE constraint failed: labels.project_id, labels.name")) {
    return "label name is already in use in this project";
  }
  return message;
};

const guard = async function guard(
  action: () => Promise<string | PluginCliResult>,
): Promise<PluginCliResult> {
  try {
    const result = await action();
    return typeof result === "string" ? { exitCode: 0, stdout: result } : result;
  } catch (error) {
    if (error instanceof PluginCliError) {
      throw error;
    }
    throw new CliError(friendlyError(error));
  }
};

const withWarnings = function withWarnings(
  stdout: string,
  warnings: readonly string[],
): string | PluginCliResult {
  if (warnings.length === 0) {
    return stdout;
  }
  return {
    exitCode: 0,
    stderr: warnings.map((warning) => `warning: ${warning}`).join("\n"),
    stdout,
  };
};

const groupCommand = function groupCommand(
  group: string,
  summary: string,
  subcommands: readonly (readonly [string, string])[],
) {
  const width = Math.max(...subcommands.map(([name]) => name.length));
  return cliCommand({
    description: [
      "Subcommands:",
      ...subcommands.map(([name, text]) => `  bb tasks ${group} ${name.padEnd(width)}  ${text}`),
    ].join("\n"),
    hidden: true,
    options: { json: JSON_OPTION },
    positionals: [
      {
        description: `One of: ${subcommands.map(([name]) => name).join(", ")}`,
        name: "subcommand",
        variadic: true,
      },
    ],
    run(input) {
      const [subcommand] = input.positionals.subcommand;
      if (subcommand === undefined) {
        return { exitCode: 1, stdout: input.help };
      }
      throw new CliError(`unknown command: ${group} ${subcommand}`, {
        code: "unknown_command",
        hint: `run bb tasks ${group} --help for its subcommands`,
      });
    },
    summary,
  });
};

const resolveContextThreadId = function resolveContextThreadId(
  thread: string | undefined,
  ctx: PluginCliContext,
): string | null {
  return thread ?? process.env.BB_THREAD_ID ?? ctx.threadId ?? null;
};

// The SDK enumerates command and option keys for help text and parser errors.
const orderedCliFields = function orderedCliFields<
  const T extends readonly (readonly [string, unknown])[],
>(entries: T) {
  return Object.fromEntries(entries) as { [Entry in T[number] as Entry[0]]: Entry[1] };
};

export {
  orderedCliFields,
  JSON_OPTION,
  MACHINE_OPTION,
  PROJECT_OPTION,
  REQUIRED_PROJECT_OPTION,
  KEY_POSITIONAL,
  CliError,
  guard,
  resolveContextThreadId,
  withWarnings,
  groupCommand,
};
export type { PluginStatus, TasksDomain };
