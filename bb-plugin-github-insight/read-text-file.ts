import { constants } from "node:fs";
import { open } from "node:fs/promises";
import nodePath from "node:path";
import type { ReadTextFileRequest, ReadTextFileResult } from "./contract";

const { isAbsolute, resolve } = nodePath;

export const MAX_TEXT_FILE_BYTES = 64 * 1024;

const errorCode = function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
};

export const readTextFile = async function readTextFile({
  path,
  cwd,
}: ReadTextFileRequest): Promise<ReadTextFileResult> {
  if (!isAbsolute(path) && cwd === null) {
    return { message: `Relative path without a working directory: ${path}`, ok: false };
  }
  try {
    // O_NONBLOCK: opening a named pipe must not wait for a writer.
    const handle = await open(
      cwd === null ? path : resolve(cwd, path),
      constants.O_RDONLY + (constants.O_NONBLOCK ?? 0),
    );
    try {
      const result = await handle.stat();
      if (!result.isFile()) {
        return { message: `Not a regular file: ${path}`, ok: false };
      }
      const buffer = Buffer.alloc(MAX_TEXT_FILE_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_TEXT_FILE_BYTES) {
        return {
          message: `File is larger than ${MAX_TEXT_FILE_BYTES / 1024} KB: ${path}`,
          ok: false,
        };
      }
      return { ok: true, text: buffer.toString("utf-8", 0, bytesRead) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { message: `File not found: ${path}`, ok: false };
    }
    return {
      message: `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
      ok: false,
    };
  }
};
