import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import nodePath from "node:path";
import { randomUUID } from "node:crypto";
import {
  inspectCollectorAsset,
  packagedCollectorAsset,
  COLLECTOR_NAME,
  validHostDataDir,
} from "./collector-compatibility.js";
import type { CollectorAction } from "../history-contract.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { recordPause } from "../storage/history-projection.js";
const { join } = nodePath;
export const safeDirectory = async function safeDirectory(path: string) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Collector path unavailable");
  }
};
export type CollectorControl =
  | {
      protocol: 1;
      enabled: boolean;
    }
  | {
      protocol: 2;
      enabled: boolean;
      revision: string;
    };
export const readControlRecord = async function readControlRecord(
  directory: string,
): Promise<CollectorControl | null> {
  let file;
  try {
    file = await open(
      join(directory, "collector-control-v1.json"),
      // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
  }
  if (!file) {
    throw new Error("Collector control unavailable");
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024) {
      throw new Error("Collector control unavailable");
    }
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf-8"));
    const legacy = value?.protocol === 1 && Object.keys(value).length === 2;
    const fenced =
      value?.protocol === 2 &&
      Object.keys(value).length === 3 &&
      typeof value.revision === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.revision);
    if (bytesRead > 1024 || typeof value?.enabled !== "boolean" || (!legacy && !fenced)) {
      throw new Error("Collector control unavailable");
    }
    return value as CollectorControl;
  } finally {
    await file.close();
  }
};
export const readControl = async function readControl(directory: string): Promise<boolean | null> {
  const controlRecord = await readControlRecord(directory);
  return controlRecord?.enabled ?? null;
};
/** Canonical read safety for both readiness and asset-independent reports. */
export const readHistoryControl = async function readHistoryControl(
  db: HistoryDatabase,
  directory: string,
): Promise<boolean | null> {
  const enabled = await readControl(directory);
  const established = db.prepare("SELECT first_observed FROM collector_meta WHERE id=1").get();
  if ((enabled === null && established) || (enabled !== null && !established)) {
    throw new Error("Collector control unavailable");
  }
  return enabled;
};
export const atomicWrite = async function atomicWrite(
  path: string,
  value: string,
  signal: AbortSignal,
  beforeReplace?: () => Promise<void>,
) {
  signal.throwIfAborted();
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Collector path unavailable");
    }
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    await beforeReplace?.();
    signal.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
};
export const publishControl = async function publishControl(
  directory: string,
  enabled: boolean,
  signal: AbortSignal,
) {
  const control = { enabled, protocol: 2 as const, revision: randomUUID() };
  await atomicWrite(join(directory, "collector-control-v1.json"), JSON.stringify(control), signal);
  return control;
};
export const controlCollector = async function controlCollector(
  action: CollectorAction,
  db: HistoryDatabase,
  dataDir: string,
  agentDir: string,
  now: string,
  signal: AbortSignal,
  initialSetup: boolean,
) {
  if (action === "prepare-legacy" || action === "retire-legacy") {
    throw new Error("Collector control unavailable");
  }
  if (!validHostDataDir(agentDir)) {
    throw new Error("Collector path unavailable");
  }
  const directory = join(dataDir, "history");
  const current = await readControl(directory);
  signal.throwIfAborted();
  if ((!initialSetup || action !== "install") && current === null) {
    throw new Error("Collector control unavailable");
  }
  if (action === "install" || action === "repair") {
    await safeDirectory(agentDir);
    signal.throwIfAborted();
    await safeDirectory(join(agentDir, "extensions"));
    signal.throwIfAborted();
    const extension = join(agentDir, "extensions", COLLECTOR_NAME);
    await safeDirectory(extension);
    await atomicWrite(join(extension, "index.js"), packagedCollectorAsset(dataDir), signal);
  }
  let enabled;
  if (action === "pause") {
    enabled = false;
  } else if (action === "resume") {
    enabled = true;
  } else {
    enabled = current ?? true;
  }
  // Record the pause before publishing control. Interrupted transitions are conservative coverage gaps.
  if (!enabled && current !== false) {
    recordPause(db, now);
  }
  await publishControl(directory, enabled, signal);
  if (enabled && current === false) {
    db.prepare("UPDATE collector_pauses SET ended=? WHERE ended IS NULL").run(now);
  }
};
export const replaceExistingCollector = async function replaceExistingCollector(
  dataDir: string,
  agentDir: string,
  enabled: boolean,
  signal: AbortSignal,
): Promise<CollectorControl> {
  const directory = join(dataDir, "history");
  const current = await readControlRecord(directory);
  if (!current || current.enabled !== enabled) {
    throw new Error("Collector control unavailable");
  }
  const check = async (asset: "repairable-existing" | "compatible") => {
    signal.throwIfAborted();
    const checkDirectory = async (path: string) => {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("Collector path unavailable");
      }
    };
    await checkDirectory(dataDir);
    await checkDirectory(directory);
    await checkDirectory(agentDir);
    if (
      (await inspectCollectorAsset(agentDir, dataDir, true)) !== asset ||
      JSON.stringify(await readControlRecord(directory)) !== JSON.stringify(current)
    ) {
      throw new Error("Collector control unavailable");
    }
  };
  await check("repairable-existing");
  await atomicWrite(
    join(agentDir, "extensions", COLLECTOR_NAME, "index.js"),
    packagedCollectorAsset(dataDir),
    signal,
    () => check("repairable-existing"),
  );
  const control = { enabled, protocol: 2 as const, revision: randomUUID() };
  await atomicWrite(
    join(directory, "collector-control-v1.json"),
    JSON.stringify(control),
    signal,
    () => check("compatible"),
  );
  return control;
};
