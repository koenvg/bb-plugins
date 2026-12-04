import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import nodePath from "node:path";
import type { HistoryReadiness } from "../history-contract.js";
import { COLLECTOR_ENTRY } from "./collector-entry.js";

const { isAbsolute, join } = nodePath;
export const COLLECTOR_NAME = "bb-codex-usage";
export const COLLECTOR_PROTOCOL = 2;
const MAX_ASSET_BYTES = 64 * 1024;
export const validHostDataDir = function validHostDataDir(path: string): boolean {
  // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
  return isAbsolute(path) && path.length <= 16_384 && !/[\u0000-\u001F]/u.test(path);
};
/** Self-contained Pi asset. It fails closed until explicit compatible control metadata exists. */
export const packagedCollectorAsset = function packagedCollectorAsset(dataDir: string): string {
  if (!validHostDataDir(dataDir)) {
    throw new Error("Invalid collector configuration");
  }
  // Compatibility checks hash the full asset, including the configuration key order.
  const configuration = JSON.stringify({ dataDir, protocol: COLLECTOR_PROTOCOL }, [
    "protocol",
    "dataDir",
  ]);
  return (
    `// BB Codex usage collector protocol ${COLLECTOR_PROTOCOL}. No checkout or server dependency.\n` +
    `export const configuration = Object.freeze(${configuration});\n` +
    `export default function bbCodexUsage(pi) { return (${COLLECTOR_ENTRY})(pi, configuration); }\n`
  );
};
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const allSafeDirectories = async (paths: readonly string[], index = 0): Promise<boolean> => {
  const path = paths[index];
  if (path === undefined) {
    return true;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return false;
  }
  return allSafeDirectories(paths, index + 1);
};
export const inspectCollectorAsset = async function inspectCollectorAsset(
  agentDir: string,
  dataDir: string,
  runtimeSupported: boolean,
): Promise<"compatible" | "repairable-existing" | "missing" | "unsafe" | "runtime-unsupported"> {
  if (!runtimeSupported) {
    return "runtime-unsupported";
  }
  if (!validHostDataDir(agentDir) || !validHostDataDir(dataDir)) {
    return "unsafe";
  }
  const directory = join(agentDir, "extensions", COLLECTOR_NAME);
  try {
    if (!(await allSafeDirectories([agentDir, join(agentDir, "extensions"), directory]))) {
      return "unsafe";
    }
    const existing = await lstat(join(directory, "index.js"));
    if (!existing.isFile() || existing.isSymbolicLink() || existing.size > MAX_ASSET_BYTES) {
      return "unsafe";
    }
    const file = await open(
      join(directory, "index.js"),
      // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) {
        return "unsafe";
      }
      const bytes = Buffer.alloc(MAX_ASSET_BYTES + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > MAX_ASSET_BYTES) {
        return "unsafe";
      }
      return hash(bytes.subarray(0, bytesRead)) === hash(packagedCollectorAsset(dataDir))
        ? "compatible"
        : "repairable-existing";
    } finally {
      await file.close();
    }
  } catch (error) {
    return error && typeof error === "object" && "code" in error && error.code === "ENOENT"
      ? "missing"
      : "unsafe";
  }
};
export const readCollectorCompatibility = async function readCollectorCompatibility(
  agentDir: string,
  dataDir: string,
  runtimeSupported: boolean,
): Promise<HistoryReadiness["collector"]> {
  const asset = await inspectCollectorAsset(agentDir, dataDir, runtimeSupported);
  if (asset === "compatible") {
    return "compatible-v1";
  }
  if (asset === "missing") {
    return "missing";
  }
  return "incompatible";
};
