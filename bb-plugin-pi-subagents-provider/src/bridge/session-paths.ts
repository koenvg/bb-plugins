import { homedir } from "node:os";
import path from "node:path";

const { join, resolve } = path;

export const PI_BRIDGE_SESSION_DIR_ENV = "BB_PI_SUBAGENTS_BRIDGE_SESSION_DIR";

interface ResolvePiBridgeSessionDirArgs {
  env: NodeJS.ProcessEnv;
}

interface ResolvePiSessionFilePathArgs extends ResolvePiBridgeSessionDirArgs {
  threadId: string;
}

export const resolvePiBridgeSessionDir = function resolvePiBridgeSessionDir(
  args: ResolvePiBridgeSessionDirArgs,
): string {
  const configuredSessionDir = args.env[PI_BRIDGE_SESSION_DIR_ENV]?.trim();
  if (configuredSessionDir) {
    return resolve(configuredSessionDir);
  }

  return join(homedir(), ".bb", "pi-subagents-bridge-sessions");
};

const sanitizeSessionKey = function sanitizeSessionKey(threadId: string): string {
  return threadId.replaceAll(/[^A-Za-z0-9._-]/gu, (character) => "_".repeat(character.length));
};

export const resolvePiSessionFilePath = function resolvePiSessionFilePath(
  args: ResolvePiSessionFilePathArgs,
): string {
  return join(
    resolvePiBridgeSessionDir({ env: args.env }),
    `${sanitizeSessionKey(args.threadId)}.jsonl`,
  );
};
