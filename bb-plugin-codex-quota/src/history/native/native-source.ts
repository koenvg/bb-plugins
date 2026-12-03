import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import nodePath from "node:path";
import type { FileHandle } from "node:fs/promises";

const { dirname, isAbsolute, resolve, sep } = nodePath;

const identity = (s: { dev: number; ino: number }) => `${s.dev}:${s.ino}`;
export const stamp = (s: { mtimeMs: number; ctimeMs: number }) => `${s.mtimeMs}:${s.ctimeMs}`;
/** Prove every ancestor, not only the last directory. No header path becomes a read destination. */
export const proveDirectory = async function proveDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep) {
    throw new Error("Native source unavailable");
  }
  const proofs: string[] = [];
  const proveAncestor = async function proveAncestor(ancestor: string): Promise<void> {
    const parent = dirname(ancestor);
    if (ancestor === parent) {
      return;
    }
    const stat = await lstat(ancestor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Native source unavailable");
    }
    proofs.push(`${ancestor}:${identity(stat)}`);
    await proveAncestor(parent);
  };
  await proveAncestor(path);
  return proofs.join("\n");
};
export const openSource = async function openSource(path: string): Promise<{
  file: FileHandle;
  identity: string;
  size: number;
  stamp: string;
  verify: () => Promise<void>;
}> {
  const parent = dirname(path);
  const proof = await proveDirectory(parent);
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error("Native source unavailable");
  }
  // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const verify = async () => {
    const current = await file.stat();
    const named = await lstat(path);
    if (
      !current.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      identity(current) !== identity(before) ||
      identity(named) !== identity(before) ||
      current.size !== before.size ||
      stamp(current) !== stamp(before) ||
      stamp(named) !== stamp(before) ||
      (await proveDirectory(parent)) !== proof
    ) {
      throw new Error("Native source changed");
    }
  };
  try {
    await verify();
    return { file, identity: identity(before), size: before.size, stamp: stamp(before), verify };
  } catch (error) {
    await file.close();
    throw error;
  }
};
export const missing = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
