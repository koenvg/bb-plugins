import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path2 from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkUpstream, runOutput } from "./checker.ts";
import type { Transport } from "./checker.ts";

const { dirname, join } = path2;

const base = "a".repeat(40);
const head = "b".repeat(40);
const baseline = {
  branch: "main",
  repository: "https://github.com/get-bb/bb.git",
  revision: base,
  schemaVersion: 1,
  sourcePath: "plugins/provider-pi",
  watchedContractPaths: ["packages/plugin-sdk", "docs/provider-plugin-api.md"],
};
const treeFixtures = new Map<
  string,
  {
    sha: string;
    truncated: false;
    tree: { path: string; type: string; mode: string; sha: string }[];
  }
>();
// Git generates fixture trees independently. No checker implementation builds its own expected data.
const gitTree = function gitTree(paths: string[], content: string) {
  const key = JSON.stringify([paths, content]);
  const cached = treeFixtures.get(key);
  if (cached) {
    return cached;
  }
  const root = mkdtempSync(join(tmpdir(), "bbp76-tree-fixture-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf-8",
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: root,
        PATH: process.env.PATH,
      },
    });
  try {
    git("init", "-q", "--object-format=sha1");
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    git("add", ".");
    const sha = git("write-tree").trim();
    const tree = git("ls-tree", "-r", "-t", "-z", sha)
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const [metadata, path] = row.split("\t");
        const [mode, type, revisionSha] = metadata.split(" ");
        return { mode, path, sha: revisionSha, type };
      });
    const data = { sha, tree, truncated: false as const };
    treeFixtures.set(key, data);
    return data;
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

const fixture = function fixture(paths: string[], before: string[] = []): Transport {
  const oldTree = gitTree(before, "before");
  const newTree = gitTree(paths, "after");
  return (path) =>
    Promise.try(() => {
      if (path.includes("/branches/")) {
        return { data: { commit: { sha: head } }, next: false, status: 200 };
      }
      if (path.includes("/compare/")) {
        return {
          data: {
            ahead_by: 1,
            base_commit: { sha: base },
            commits: [{ sha: head }],
            merge_base_commit: { sha: base },
            status: "ahead",
            total_commits: 1,
          },
          next: false,
          status: 200,
        };
      }
      if (path.includes("/git/trees/")) {
        const tree = path.includes(oldTree.sha) ? oldTree : newTree;
        return { data: tree, next: false, status: 200 };
      }
      const old = path.includes(base);
      const page = Number(new URL(path, "https://example.test").searchParams.get("page"));
      const files = old
        ? []
        : paths
            .slice((page - 1) * 100, page * 100)
            .map((filename) => ({ filename, status: "modified" }));
      return {
        data: {
          commit: { tree: { sha: old ? oldTree.sha : newTree.sha } },
          files,
          parents: [{ sha: base }],
          sha: old ? base : head,
        },
        next: !old && paths.length > page * 100,
        status: 200,
      };
    });
};

describe("read-only upstream comparison", () => {
  it("reports provider changes with incorporated baseline and pinned head", async () => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: fixture(["plugins/provider-pi/src/bridge.ts"]),
    });
    expect(result).toEqual({
      baseline: base,
      changes: [{ commit: head, paths: ["plugins/provider-pi/src/bridge.ts"] }],
      head,
      status: "review-required",
    });
    expect(runOutput(result)).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `{"status":"review-required","baseline":"${base}","head":"${head}","changes":[{"commit":"${head}","paths":["plugins/provider-pi/src/bridge.ts"]}]}\n`,
    });
  });
  it("reports contract-only changes and excludes path-prefix lookalikes", async () => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: fixture(["packages/plugin-sdk/api.ts", "plugins/provider-pi-other/a.ts"]),
    });
    expect(result).toMatchObject({
      changes: [{ commit: head, paths: ["packages/plugin-sdk/api.ts"] }],
      status: "review-required",
    });
  });

  it("keeps a complete irrelevant comparison silent", async () => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: fixture(["other/file.ts"]),
    });
    expect(runOutput(result)).toEqual({ exitCode: 0, stderr: "", stdout: "" });
  });

  it.each([
    undefined,
    {},
    { ...baseline, revision: "bad" },
    { ...baseline, watchedContractPaths: [] },
  ])("fails visibly for invalid baseline %j", async (input) => {
    const transport = vi.fn(fixture([]));
    const result = await checkUpstream(input, { now: () => 0, transport });
    expect(runOutput(result)).toMatchObject({ exitCode: 1, stdout: "" });
    expect(runOutput(result).stderr).toContain("inconclusive");
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([403, 404, 429, 500])("fails visibly for upstream HTTP %s", async (status) => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: () => Promise.try(() => ({ data: { token: "secret" }, next: false, status })),
    });
    expect(runOutput(result).exitCode).toBe(1);
    expect(runOutput(result).stderr).not.toContain("secret");
  });

  it("does not print transport errors or credentials", async () => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: () =>
        Promise.try(() => {
          throw new Error("token=secret");
        }),
    });
    expect(runOutput(result).stderr).toContain("inconclusive");
    expect(runOutput(result).stderr).not.toContain("secret");
  });

  it.each(["behind", "diverged"])("rejects %s or rewritten history", async (status) => {
    const normal = fixture([]);
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: async (p, s) => {
        const r = await normal(p, s);
        return p.includes("compare")
          ? {
              ...r,
              data: { ...(r.data as object), merge_base_commit: { sha: "c".repeat(40) }, status },
            }
          : r;
      },
    });
    expect(result).toMatchObject({ baseline: base, head, status: "inconclusive" });
  });

  it.each([
    { ahead_by: 2, total_commits: 2 },
    { commits: [] },
    { commits: [{ sha: head }, { sha: head }] },
    { ahead_by: 2001, total_commits: 2001 },
  ])("rejects incomplete commit lists %j", async (patch) => {
    const normal = fixture([]);
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: async (p, s) => {
        const r = await normal(p, s);
        return p.includes("compare") ? { ...r, data: { ...(r.data as object), ...patch } } : r;
      },
    });
    expect(result.status).toBe("inconclusive");
  });

  it("checks renamed paths leaving a watched directory", async () => {
    const normal = fixture(["other/moved.ts"], ["plugins/provider-pi/a.ts"]);
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: async (p, s) => {
        if (!p.includes(`/commits/${head}`)) {
          return normal(p, s);
        }
        const response = await normal(p, s);
        const { data } = await normal(p, s);
        return {
          ...response,
          data: {
            ...(data as object),
            files: [
              {
                filename: "other/moved.ts",
                previous_filename: "plugins/provider-pi/a.ts",
                status: "renamed",
              },
            ],
          },
        };
      },
    });
    expect(result).toMatchObject({
      changes: [{ paths: ["plugins/provider-pi/a.ts"] }],
      status: "review-required",
    });
  });

  it("requires full file pagination before silent success", async () => {
    const normal = fixture([
      ...Array.from({ length: 100 }, (_, i) => `other/${i}`),
      "packages/plugin-sdk/api.ts",
    ]);
    const result = await checkUpstream(baseline, { now: () => 0, transport: normal });
    expect(result).toMatchObject({
      changes: [{ paths: ["packages/plugin-sdk/api.ts"] }],
      status: "review-required",
    });
  });

  it("fails on missing file pages, duplicate files, and exhausted bounds", async () => {
    await Array.fromAsync(["missing", "duplicate", "bound"], async (mode) => {
      const normal = fixture([]);
      const result = await checkUpstream(baseline, {
        bounds: mode === "bound" ? { pages: 1 } : {},
        now: () => 0,
        transport: (p, s) =>
          Promise.try(() => {
            if (!p.includes("/commits/")) {
              return normal(p, s);
            }
            const last = p.endsWith("page=2");
            return {
              data: {
                files: last
                  ? [{ filename: "other/0", status: "modified" }]
                  : Array.from({ length: 100 }, (_, i) => ({
                      filename: `other/${i}`,
                      status: "modified",
                    })),
                sha: head,
              },
              next: mode !== "missing" && !last,
              status: 200,
            };
          }),
      });
      expect(result.status).toBe("inconclusive");
    });
  });

  it("bounds requests, elapsed time, and stalled requests", async () => {
    const result = await checkUpstream(baseline, {
      bounds: { requests: 1 },
      now: () => 0,
      transport: fixture([]),
    });
    expect(result.status).toBe("inconclusive");
    let time = 0;
    const result2 = await checkUpstream(baseline, {
      now: () => (time += 90_000),
      transport: fixture([]),
    });
    expect(result2.status).toBe("inconclusive");
    const result3 = await checkUpstream(baseline, {
      bounds: { requestMs: 1 },
      now: () => 0,
      transport: () =>
        Promise.withResolvers<{ status: number; data: unknown; next: boolean }>().promise,
    });
    expect(result3.status).toBe("inconclusive");
  });
  it("does not accept a file list that omits changed paths", async () => {
    const normal = fixture(["plugins/provider-pi/a.ts"]);
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: async (p, s) => {
        const r = await normal(p, s);
        return p.includes(`/commits/${head}`)
          ? { ...r, data: { ...(r.data as object), files: [] } }
          : r;
      },
    });
    expect(result).toMatchObject({
      reason: "Commit file list disagrees with complete trees",
      status: "inconclusive",
    });
  });
  it("reads every comparison commit page before silent success", async () => {
    const ids = [
      ...Array.from({ length: 100 }, (_, i) => (i + 1).toString(16).padStart(40, "0")),
      head,
    ];
    const transport: Transport = (p) =>
      Promise.try(() => {
        if (p.includes("branches")) {
          return { data: { commit: { sha: head } }, next: false, status: 200 };
        }
        if (p.includes("compare")) {
          const last = p.endsWith("page=2");
          return {
            data: {
              ahead_by: 101,
              base_commit: { sha: base },
              commits: (last ? ids.slice(100) : ids.slice(0, 100)).map((sha) => ({ sha })),
              merge_base_commit: { sha: base },
              status: "ahead",
              total_commits: 101,
            },
            next: !last,
            status: 200,
          };
        }
        if (p.includes("git/trees")) {
          return {
            data: { sha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", tree: [], truncated: false },
            next: false,
            status: 200,
          };
        }
        const [commit] = p.split("/commits/")[1].split("?");
        return {
          data: {
            commit: { tree: { sha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904" } },
            files: [],
            parents: [{ sha: base }],
            sha: commit,
          },
          next: false,
          status: 200,
        };
      });
    const result = await checkUpstream(baseline, { now: () => 0, transport });
    expect(result.status).toBe("no-relevant-change");
    const result2 = await checkUpstream(baseline, {
      bounds: { pages: 1 },
      now: () => 0,
      transport,
    });
    expect(result2.status).toBe("inconclusive");
  });

  it("rejects truncated or unavailable complete trees", async () => {
    const normal = fixture(["other/file.ts"]);
    await Array.fromAsync(
      [{ truncated: true }, { tree: undefined }, { sha: "bad" }],
      async (patch) => {
        const result = await checkUpstream(baseline, {
          now: () => 0,
          transport: async (p, s) => {
            const r = await normal(p, s);
            return p.includes("git/trees")
              ? { ...r, data: { ...(r.data as object), ...patch } }
              : r;
          },
        });
        expect(result.status).toBe("inconclusive");
      },
    );
  });
  it("rejects missing paths even when file and tree omissions agree", async () => {
    const normal = fixture(["plugins/provider-pi/a.ts"]);
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: async (p, s) => {
        const r = await normal(p, s);
        if (p.includes(`/commits/${head}`)) {
          return { ...r, data: { ...(r.data as object), files: [] } };
        }
        if (p.includes("git/trees")) {
          return { ...r, data: { ...(r.data as object), tree: [] } };
        }
        return r;
      },
    });
    expect(result.status).toBe("inconclusive");
  });
  it("accepts an exact full last file page only after independent tree coverage", async () => {
    const result = await checkUpstream(baseline, {
      now: () => 0,
      transport: fixture(Array.from({ length: 100 }, (_, i) => `other/${i}`)),
    });
    expect(result.status).toBe("no-relevant-change");
  });

  it("reports relevant commits even when a later commit reverts their paths", async () => {
    const final = "c".repeat(40);
    const file = "plugins/provider-pi/changed.ts";
    const empty = gitTree([], "empty");
    const changed = gitTree([file], "changed");
    const transport: Transport = (p) =>
      Promise.try(() => {
        if (p.includes("branches")) {
          return { data: { commit: { sha: final } }, next: false, status: 200 };
        }
        if (p.includes("compare")) {
          return {
            data: {
              ahead_by: 2,
              base_commit: { sha: base },
              commits: [{ sha: head }, { sha: final }],
              merge_base_commit: { sha: base },
              status: "ahead",
              total_commits: 2,
            },
            next: false,
            status: 200,
          };
        }
        if (p.includes("git/trees")) {
          return { data: p.includes(changed.sha) ? changed : empty, next: false, status: 200 };
        }
        const revision = [head, final].find((sha) => p.includes(sha)) ?? base;
        return {
          data: {
            commit: { tree: { sha: revision === head ? changed.sha : empty.sha } },
            files:
              revision === base
                ? []
                : [{ filename: file, status: revision === head ? "added" : "removed" }],
            parents: [{ sha: revision === final ? head : base }],
            sha: revision,
          },
          next: false,
          status: 200,
        };
      });
    expect(await checkUpstream(baseline, { now: () => 0, transport })).toMatchObject({
      baseline: base,
      changes: [
        { commit: head, paths: [file] },
        { commit: final, paths: [file] },
      ],
      head: final,
      status: "review-required",
    });
  });
});
