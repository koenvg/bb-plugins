import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

const { extname, isAbsolute, relative, resolve } = path;

const routePrefix = "/project-settings-preview/";
const outputSubdir = "project-settings-preview";
const contentTypes = new Map<string, string>([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
]);

const isMissingFileError = (error: unknown): boolean => {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "EISDIR" || error.code === "ENOTDIR";
};

export const projectSettingsFixtureDir = (
  env: NodeJS.ProcessEnv = process.env,
): string | undefined => {
  const runDir = env.BB_FIXTURE_RUN_DIR?.trim();
  return runDir ? resolve(runDir, outputSubdir) : undefined;
};

export const requireProjectSettingsFixtureDir = (env: NodeJS.ProcessEnv = process.env): string => {
  const directory = projectSettingsFixtureDir(env);
  if (!directory) {
    throw new Error("Use bun run test:browser to start this checkout's owned fixture");
  }
  return directory;
};

export const serveProjectSettingsFixture = async (
  directory: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (!url.pathname.startsWith(routePrefix)) {
    return false;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.statusCode = 404;
    response.end();
    return true;
  }
  let relativePath: string;
  try {
    relativePath = decodeURIComponent(url.pathname.slice(routePrefix.length));
  } catch {
    response.statusCode = 404;
    response.end();
    return true;
  }
  const rootDir = resolve(directory);
  const candidate = resolve(rootDir, relativePath);
  const within = relative(rootDir, candidate);
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    !within ||
    within.startsWith("..") ||
    isAbsolute(within)
  ) {
    response.statusCode = 404;
    response.end();
    return true;
  }
  try {
    const body = await readFile(candidate);
    response.statusCode = 200;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Type",
      contentTypes.get(extname(candidate)) ?? "application/octet-stream",
    );
    response.setHeader("Content-Length", body.byteLength);
    if (request.method === "HEAD") {
      response.end();
    } else {
      response.end(body);
    }
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      response.statusCode = 404;
      response.end();
      return true;
    }
    throw error;
  }
};
