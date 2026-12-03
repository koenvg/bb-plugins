import { initializeHistory } from "./history-projection.js";
import { safeDirectory, readHistoryControl } from "../collection/collector-control.js";
import { lstat, readdir } from "node:fs/promises";
import nodePath from "node:path";
import {
  inspectHistoryStorage,
  loadHistoryStorage,
  readHistoryVersionStamp,
} from "./history-storage.js";
import type { HistoryDatabase, HistoryDatabaseFactory } from "./history-storage.js";
import { validHostDataDir } from "../collection/collector-compatibility.js";

const { join } = nodePath;

type Reason = "storage-unavailable" | "storage-incompatible" | "not-configured";
class RetainedHistoryError extends Error {
  override name = "RetainedHistoryError";
  readonly reason: Reason;

  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}
const isMissingFile = function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
};

export const retainedHistoryReason = function retainedHistoryReason(
  error: unknown,
  signal: AbortSignal,
): Reason | "selection-changed" {
  if (signal.aborted) {
    return "selection-changed";
  }
  if (error instanceof RetainedHistoryError) {
    return error.reason;
  }
  if (isMissingFile(error)) {
    return "not-configured";
  }
  return "storage-unavailable";
};
export interface RetainedHistoryMeta {
  snapshotStamp: () => Promise<string | null>;
}
export const withRetainedHistory = async function withRetainedHistory<T>(
  context: { signal: AbortSignal; dataDir: string },
  deps: { storage?: () => Promise<HistoryDatabaseFactory | null> },
  readOnly: boolean,
  work: (db: HistoryDatabase, meta: RetainedHistoryMeta) => T | Promise<T>,
  createAt?: number,
): Promise<T> {
  const { signal, dataDir } = context;
  signal.throwIfAborted();
  if (!validHostDataDir(dataDir)) {
    throw new RetainedHistoryError("storage-unavailable");
  }
  const factory = await (deps.storage ?? loadHistoryStorage)();
  signal.throwIfAborted();
  if (!factory) {
    throw new RetainedHistoryError("storage-unavailable");
  }
  const directory = join(dataDir, "history");
  const path = join(directory, "usage-v1.sqlite");
  if (!readOnly && createAt !== undefined) {
    try {
      await lstat(path);
    } catch (error) {
      if (!isMissingFile(error)) {
        throw error;
      }
      await safeDirectory(dataDir);
      await safeDirectory(directory);
      const directoryEntries = await readdir(directory);
      if (directoryEntries.length) {
        throw new RetainedHistoryError("storage-unavailable");
      }
      signal.throwIfAborted();
      const created = factory(path);
      try {
        initializeHistory(created, new Date(createAt).toISOString(), false);
      } finally {
        created.close();
      }
    }
  }
  const folder = await lstat(directory);
  const file = await lstat(path);
  signal.throwIfAborted();
  if (!folder.isDirectory() || folder.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) {
    throw new RetainedHistoryError("storage-incompatible");
  }
  const state = await inspectHistoryStorage(factory, path);
  signal.throwIfAborted();
  if (state !== "compatible") {
    throw new RetainedHistoryError(
      state === "incompatible" ? "storage-incompatible" : "storage-unavailable",
    );
  }
  const meta: RetainedHistoryMeta = {
    snapshotStamp: () => readHistoryVersionStamp(path),
  };
  // Validate schema and control on a read-only connection before permitting identity writes.
  const checked = factory(path, true);
  try {
    if (
      (checked.prepare("PRAGMA user_version").get() as { user_version: number }).user_version < 4
    ) {
      throw new RetainedHistoryError("storage-incompatible");
    }
    await readHistoryControl(checked, directory);
    signal.throwIfAborted();
    if (readOnly) {
      return await work(checked, meta);
    }
  } finally {
    checked.close();
  }
  signal.throwIfAborted();
  const writable = factory(path);
  try {
    initializeHistory(writable, new Date(createAt ?? Date.now()).toISOString(), false);
    return await work(writable, meta);
  } finally {
    writable.close();
  }
};
