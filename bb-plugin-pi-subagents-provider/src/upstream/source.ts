import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path2 from "node:path";
import { promisify } from "node:util";
import { parseBaseline } from "./checker.ts";
import type { Baseline } from "./checker.ts";

const { isAbsolute, join, relative, resolve } = path2;

const exec = promisify(execFile);
export const packageName = "bb-plugin-pi-subagents-provider";
export const prerequisites = [
  "UPSTREAM.json",
  "package.json",
  "src/upstream/checker.ts",
  "src/upstream/source.ts",
  "src/upstream/transport.ts",
  "src/upstream/trees.ts",
  "src/upstream/cli.ts",
];
const isolatedGit = function isolatedGit(environment: NodeJS.ProcessEnv) {
  // Git's repository, index, object, discovery, and config overrides must not escape cwd.
  const env = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith("GIT_")),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  });
  return async (cwd: string, args: string[]) => {
    const result = await exec(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        env,
        maxBuffer: 1024 * 1024,
        timeout: 5000,
      },
    );
    return result.stdout;
  };
};
export const readCommittedBaseline = async function readCommittedBaseline(
  packageDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Baseline> {
  const git = isolatedGit(environment);
  try {
    const dir = await realpath(packageDir);
    const result = await git(dir, ["rev-parse", "--show-toplevel"]);
    const root = result.trim();
    const file = relative(root, join(dir, "UPSTREAM.json")).split("\\").join("/");
    if (file.startsWith("../") || file.startsWith("/")) {
      throw new Error("Upstream baseline must be inside the repository");
    }
    return parseBaseline(JSON.parse(await git(root, ["show", `HEAD:${file}`])));
  } catch {
    throw new Error("Missing or invalid committed baseline");
  }
};
export type SourceInspection =
  | { ready: true; root: string; packageDir: string; sourceRevision: string }
  | { ready: false; reason: string };

/** Only inspect. A durable source also needs an explicit server-host inventory attestation. */
export const inspectStableSource = async function inspectStableSource(
  path: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<SourceInspection> {
  const git = isolatedGit(environment);
  try {
    // oxlint-disable-next-line eslint/no-control-regex -- Reject control bytes before resolving the source directory.
    if (!isAbsolute(path) || /[\u0000-\u001F\u007F]/u.test(path)) {
      throw new Error("Source path must be absolute and free of control characters");
    }
    const root = await realpath(path);
    if (root !== resolve(path) || /(?:^|\/)(?:worktrees|thr_[^/]+)(?:\/|$)/u.test(root)) {
      throw new Error("Source path must be a canonical non-worktree directory");
    }
    // A linked worktree has a .git file. Reject it even if its path looks permanent.
    const gitEntry = await lstat(join(root, ".git"));
    if (!gitEntry.isDirectory()) {
      throw new Error("Source must have its own Git directory");
    }
    const gitRoot = await git(root, ["rev-parse", "--show-toplevel"]);
    if (gitRoot.trim() !== root) {
      throw new Error("Source must be the Git repository root");
    }
    const packageDir = join(root, packageName);
    {
      const stepItems = prerequisites;
      const runStep = async (
        file: typeof stepItems extends Iterable<infer Item> ? Item : never,
      ) => {
        const prerequisitePath = join(packageDir, file);
        const prerequisiteStat = await lstat(prerequisitePath);
        if (!prerequisiteStat.isFile() || (await realpath(prerequisitePath)) !== prerequisitePath) {
          throw new Error("Required source file is missing or not canonical");
        }
        await git(root, ["cat-file", "-e", `HEAD:${packageName}/${file}`]);
        const fileHash = await git(root, ["hash-object", "--no-filters", prerequisitePath]);
        const actual = fileHash.trim();
        const headHash = await git(root, ["rev-parse", `HEAD:${packageName}/${file}`]);
        const committed = headHash.trim();
        if (actual !== committed) {
          return {
            kind: "return",
            value: {
              ready: false,
              reason: "Baseline or checker prerequisite bytes differ from committed source",
            },
          } as const;
        }
      };
      for await (const stepResult of (async function* prerequisiteChecks() {
        for (const stepInput of stepItems) {
          yield runStep(stepInput);
        }
      })()) {
        if (stepResult?.kind === "return") {
          return stepResult.value;
        }
      }
    }
    const dirty = await git(root, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ...prerequisites.map((p) => `${packageName}/${p}`),
    ]);
    if (dirty) {
      return { ready: false, reason: "Baseline or checker prerequisites are uncommitted" };
    }
    await readCommittedBaseline(packageDir, environment);
    const revision = await git(root, ["rev-parse", "HEAD"]);
    return {
      packageDir,
      ready: true,
      root,
      sourceRevision: revision.trim(),
    };
  } catch {
    return {
      ready: false,
      reason: "Stable source or committed checker prerequisites are unavailable",
    };
  }
};
