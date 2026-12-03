import { backup, DatabaseSync } from "node:sqlite";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import nodePath from "node:path";
import { parseArgs } from "node:util";
import { upgradeRetainedIdentityStorage } from "../dist/host.js";

const { basename, dirname, join, resolve, relative, isAbsolute, sep } = nodePath;

// Resolve the nearest existing ancestor before creating any backup directories.
const backupDirectory = async function backupDirectory(path) {
  let ancestor = path;
  const missing = [];
  const probeAncestor = async () => {
    let info;
    try {
      info = await lstat(ancestor);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    if (info) {
      if (ancestor === path && info.isSymbolicLink()) {
        throw new Error("Backup directory must not be a symbolic link.");
      }
      const actual = await realpath(ancestor);
      const fileInfo = await lstat(actual);
      if (!fileInfo.isDirectory()) {
        throw new Error("Backup parent is not a directory.");
      }
      return resolve(actual, ...missing);
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      throw new Error("Backup directory is unavailable.");
    }
    missing.unshift(basename(ancestor));
    ancestor = parent;
    return null;
  };
  const probes = function* probes() {
    for (;;) {
      yield probeAncestor();
    }
  };
  for await (const resolved of probes()) {
    if (resolved !== null) {
      return resolved;
    }
  }
  throw new Error("Backup directory is unavailable.");
};

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    apply: { default: false, type: "boolean" },
    backup: { type: "string" },
    "data-dir": { type: "string" },
  },
  strict: true,
});
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
try {
  if (!values["data-dir"]) {
    throw new Error("Provide --data-dir. Default operation is read-only inspection.");
  }
  const context = { dataDir: values["data-dir"], signal: controller.signal };
  const plan = await upgradeRetainedIdentityStorage(context);
  if (!values.apply || plan.state !== "ready") {
    console.log(JSON.stringify(plan));
    if (plan.state === "unavailable") {
      process.exitCode = 1;
    }
  } else {
    if (!values.backup) {
      throw new Error("Applying requires --backup with a new private backup path.");
    }
    const requested = resolve(values.backup);
    const parent = await backupDirectory(dirname(requested));
    const destination = join(parent, basename(requested));
    const directory = await realpath(join(context.dataDir, "history"));
    const within = relative(directory, destination);
    if (!(within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))) {
      throw new Error("Keep the backup outside the live history directory.");
    }
    await mkdir(dirname(destination), { mode: 0o700, recursive: true });
    if ((await realpath(dirname(destination))) !== parent) {
      throw new Error("Backup directory changed before creation.");
    }
    const folder = await lstat(dirname(destination));
    // oxlint-disable-next-line no-bitwise -- Mask group/other POSIX permission bits explicitly.
    if (!folder.isDirectory() || folder.isSymbolicLink() || folder.mode & 0o077) {
      throw new Error("Backup directory must be private and not a symbolic link.");
    }
    const reserved = await open(destination, "wx", 0o600);
    const original = await reserved.stat();
    try {
      const db = new DatabaseSync(join(directory, "usage-v1.sqlite"), { readOnly: true });
      try {
        await backup(db, destination);
      } finally {
        db.close();
      }
      controller.signal.throwIfAborted();
      const saved = await lstat(destination);
      if (
        !saved.isFile() ||
        saved.isSymbolicLink() ||
        saved.ino !== original.ino ||
        saved.dev !== original.dev ||
        // oxlint-disable-next-line no-bitwise -- Mask group/other POSIX permission bits explicitly.
        saved.mode & 0o077
      ) {
        throw new Error("Backup file changed or is not private.");
      }
    } finally {
      await reserved.close();
    }
    const result = await upgradeRetainedIdentityStorage({ ...context, apply: true });
    console.log(JSON.stringify(result));
    if (result.state === "unavailable") {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Upgrade failed.");
  process.exitCode = 1;
}
