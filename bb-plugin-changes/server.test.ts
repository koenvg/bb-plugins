import { textContextResultSchema } from "./core/text-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { z } from "zod";
import type { GitStatus, GitFiles } from "./git-rpc";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server";

type StatusResult = GitStatus;
type DiffFilesResult = GitFiles;
interface DiffPatchResult {
  outcome: "available";
  patches: {
    path: string;
    patch: string;
    truncated: boolean;
  }[];
}
type SendResult = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["send"]>>;
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
const status = function status(
  mergeBase:
    | {
        sha: string;
        shortSha: string;
        subject: string;
      }[]
    | null,
): StatusResult {
  return {
    outcome: "available",
    workspace: {
      branch: { currentBranch: "feature", defaultBranch: "main" },
      checkout: { kind: "unknown", reason: "fixture has no head" },
      mergeBase:
        mergeBase === null
          ? null
          : {
              commits: mergeBase.map((commit) => ({ ...commit, authorName: "Ann", authoredAt: 0 })),
            },
    },
  } as unknown as StatusResult;
};
const COMMIT = { sha: "abc1234def", shortSha: "abc1234", subject: "feat: add a" };
const AVAILABLE_FILES = {
  files: [
    {
      additions: 3,
      binary: false,
      changeKind: "modified",
      deletions: 1,
      loadMode: "auto",
      origin: "tracked",
      path: "src/a.ts",
      previousPath: null,
      revision: "fixture-revision",
    },
    {
      additions: 0,
      binary: true,
      changeKind: "added",
      deletions: 0,
      loadMode: "auto",
      origin: "untracked",
      path: "logo.png",
      previousPath: null,
      revision: "fixture-revision",
    },
    {
      additions: 9000,
      binary: false,
      changeKind: "added",
      deletions: 0,
      loadMode: "too_large",
      origin: "tracked",
      path: "big.json",
      previousPath: null,
      revision: "fixture-revision",
    },
    {
      additions: 2,
      binary: false,
      changeKind: "renamed",
      deletions: 2,
      loadMode: "on_demand",
      origin: "tracked",
      path: "src/new.ts",
      previousPath: "src/old.ts",
      revision: "fixture-revision",
    },
  ],
  initialPatches: [{ patch: "@@ -1 +1 @@\n-a\n+b\n", path: "src/a.ts", truncated: false }],
  mergeBaseRef: "main",
  outcome: "available",
  shortstat: "4 files changed",
  truncated: false,
} satisfies DiffFilesResult;
interface Calls {
  status: unknown[];
  branches: unknown[];
  diffFiles: unknown[];
  diffPatch: { keys: string[] }[];
  send: unknown[];
}
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});
const setup = async function setup(
  options: {
    environmentId?: string | null;
    status?: (args: { mergeBaseBranch?: string }) => StatusResult | Promise<StatusResult>;
    diffFiles?: DiffFilesResult | Error | (() => Promise<DiffFilesResult>);
    diffPatch?: DiffPatchResult;
    diffFile?: (args: unknown) => Promise<{
      content: string;
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The bb--git wire contract uses the literal "utf8".
      contentEncoding: "base64" | "utf8";
      sizeBytes: number;
      path?: string;
    }>;
    send?: SendResult | Error;
    remoteBranches?: string[] | Error;
    kv?: Record<string, unknown>;
  } = {},
) {
  const calls: Calls = { branches: [], diffFiles: [], diffPatch: [], send: [], status: [] };
  const { bb, harness } = createFakePluginHost({
    pluginId: "changes",
    sdk: {
      environments: {
        get: (input) =>
          Promise.try(() => ({
            baseBranch: null,
            branchName: null,
            createdAt: 0,
            defaultBranch: null,
            environmentProviderId: null,
            environmentProviderInstanceKey: null,
            environmentProviderSelection: null,
            hostId: "host-1",
            hostLifecycle: "active",
            id: input.environmentId,
            isGitRepo: true,
            isWorktree: false,
            lifecycle: { phase: "active", retireAt: null, teardown: null },
            managed: false,
            mergeBaseBranch: null,
            name: null,
            path: "/w",
            projectId: "project-1",
            status: "ready",
            updatedAt: 0,
            workspaceProvisionType: "unmanaged",
          })),
      },
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          expect(pluginId).toBe("bb--git");
          let output: unknown;
          switch (method) {
            case "workspaceStatus": {
              const args = z
                .object({ environmentId: z.string(), mergeBaseBranch: z.string().optional() })
                .parse(input);
              calls.status.push(args);
              output = await (
                options.status ??
                ((query) => status(query.mergeBaseBranch === undefined ? null : [COMMIT]))
              )(args);
              break;
            }
            case "branches": {
              calls.branches.push(input);
              if (options.remoteBranches instanceof Error) {
                throw options.remoteBranches;
              }
              output = { remoteBranches: options.remoteBranches ?? ["origin/main"] };
              break;
            }
            case "files": {
              const args = z
                .object({
                  environmentId: z.string(),
                  ignoreWhitespace: z.boolean(),
                  target: z.object({ type: z.string() }).passthrough(),
                })
                .parse(input);
              calls.diffFiles.push(args);
              if (options.diffFiles instanceof Error) {
                throw options.diffFiles;
              }
              output =
                typeof options.diffFiles === "function"
                  ? await options.diffFiles()
                  : (options.diffFiles ?? AVAILABLE_FILES);
              break;
            }
            case "fileSide": {
              const args = z
                .object({
                  environmentId: z.string(),
                  query: z.object({ path: z.string() }).passthrough(),
                })
                .parse(input);
              const file = options.diffFile
                ? await options.diffFile({ environmentId: args.environmentId, ...args.query })
                : {
                    content: "iVBORw0KGgoAAAAA",
                    contentEncoding: "base64",
                    path: args.query.path,
                    sizeBytes: 12,
                  };
              output = {
                file: { ...file, path: `/w/${file.path ?? args.query.path}` },
                outcome: "available",
              };
              break;
            }
            case "patches": {
              const args = z.object({ keys: z.array(z.string()).min(1).max(50) }).parse(input);
              calls.diffPatch.push(args);
              const result = options.diffPatch ?? {
                outcome: "available",
                patches: [{ patch: "@@ -1 +1 @@\n-x\n+y\n", path: "src/new.ts", truncated: false }],
              };
              output = Object.fromEntries(
                args.keys.map((key) => {
                  const tuple = z
                    .tuple([z.string(), z.unknown(), z.boolean(), z.string(), z.string()])
                    .parse(JSON.parse(key));
                  return [
                    key,
                    {
                      outcome: "available",
                      patch: result.patches.find((patch) => patch.path === tuple[3]),
                    },
                  ];
                }),
              );
              break;
            }
            default: {
              throw new Error(`Unexpected Git RPC: ${method}`);
            }
          }
          const parsed = await outputSchema["~standard"].validate(output);
          if (parsed.issues) {
            throw new Error(JSON.stringify(parsed.issues));
          }
          return parsed.value;
        },
      },
      threads: {
        get: (input) =>
          Promise.try(() =>
            makeThreadResponse({
              environmentId: options.environmentId === undefined ? "env-1" : options.environmentId,
              id: input.threadId,
            }),
          ),
        send: (args) =>
          Promise.try(() => {
            calls.send.push(args);
            if (options.send instanceof Error) {
              throw options.send;
            }
            return options.send ?? { delivery: "sent" as const, ok: true as const };
          }),
      },
    },
  });
  const kvWrites = function* kvWrites() {
    for (const [key, value] of Object.entries(options.kv ?? {})) {
      yield bb.storage.kv.set(key, value);
    }
  };
  for await (const written of kvWrites()) {
    void written;
  }
  await plugin(bb);
  dispose = () => harness.dispose();
  return { calls, harness, kv: bb.storage.kv };
};
describe("getTextContext", () => {
  const file = {
    additions: 1,
    binary: false,
    deletions: 1,
    loadMode: "auto",
    path: "a.txt",
    previousPath: null,
    status: "modified",
  };
  const basis = {
    environmentId: "env-1",
    headSha: "a".repeat(40),
    mergeBaseRef: "b".repeat(40),
    target: { kind: "all" },
  };
  const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -2 +2 @@\n-old\n+new\n";
  const request = { basis, file, patch, threadId: "thr-1" };
  const readArgs: Record<string, unknown>[] = [];
  const read = (args: unknown) =>
    Promise.try(() => {
      const input = args as Record<string, unknown>;
      readArgs.push(input);
      const content = input.target === "commit" ? "prefix\nold\nsuffix\n" : "prefix\nnew\nsuffix\n";
      return {
        content,
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The bb--git wire contract uses the literal "utf8".
        contentEncoding: "utf8" as const,
        path: String(input.path),
        sizeBytes: Buffer.byteLength(content),
      };
    });
  beforeEach(() => {
    readArgs.length = 0;
  });
  it("loads context from Git fileSide's utf8 wire response with an absolute host path", async () => {
    const { harness } = await setup({ diffFile: read });
    const result = textContextResultSchema.parse(await harness.callRpc("getTextContext", request));
    expect(result).toMatchObject({
      kind: "ready",
      new: { contents: "prefix\nnew\nsuffix\n", kind: "text" },
      old: { contents: "prefix\nold\nsuffix\n", kind: "text" },
    });
  });
  it.each(["all", "uncommitted", "branch_committed", "commit"])(
    "reads the captured %s revisions",
    async (kind) => {
      const reader = (args: unknown) =>
        Promise.try(() => {
          const input = args as Record<string, unknown>;
          readArgs.push(input);
          const content = readArgs.length === 1 ? "prefix\nold\nsuffix\n" : "prefix\nnew\nsuffix\n";
          return {
            content: Buffer.from(content).toString("base64"),
            contentEncoding: "base64" as const,
            path: "a.txt",
            sizeBytes: Buffer.byteLength(content),
          };
        });
      const { harness } = await setup({ diffFile: reader });
      const target = kind === "commit" ? { kind, sha: "c".repeat(40) } : { kind };
      const result = textContextResultSchema.parse(
        await harness.callRpc("getTextContext", { ...request, basis: { ...basis, target } }),
      );
      expect(result.kind).toBe("ready");
      if (result.kind !== "ready") {
        throw new Error(result.message);
      }
      expect(result.new.kind === "text" ? result.new.contents : "absent").toBe(
        "prefix\nnew\nsuffix\n",
      );
      const beforeSha = kind === "uncommitted" ? "a".repeat(40) : "b".repeat(40);
      expect(readArgs).toEqual([
        {
          environmentId: "env-1",
          path: "a.txt",
          sha: kind === "commit" ? "c".repeat(40) : beforeSha,
          side: kind === "commit" ? "old" : "new",
          target: "commit",
        },
        kind === "all" || kind === "uncommitted"
          ? { environmentId: "env-1", path: "a.txt", side: "new", target: "uncommitted" }
          : {
              environmentId: "env-1",
              path: "a.txt",
              sha: kind === "commit" ? "c".repeat(40) : "a".repeat(40),
              side: "new",
              target: "commit",
            },
      ]);
    },
  );
  it("reads the previous rename path", async () => {
    const { harness } = await setup({ diffFile: read });
    const result = await harness.callRpc("getTextContext", {
      ...request,
      file: { ...file, previousPath: "old.txt", status: "renamed" },
      patch: patch.replaceAll("a/a.txt", "a/old.txt"),
    });
    expect(textContextResultSchema.parse(result).kind).toBe("ready");
    expect(readArgs.map((args) => args.path)).toEqual(["old.txt", "a.txt"]);
  });
  it.each(["added", "untracked", "deleted"])(
    "does not read the absent %s side",
    async (fileStatus) => {
      const content = fileStatus === "deleted" ? "old\n" : "new\n";
      const { harness } = await setup({
        diffFile: (args) =>
          Promise.try(() => {
            readArgs.push(args as Record<string, unknown>);
            // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The bb--git wire contract uses the literal "utf8".
            return { content, contentEncoding: "utf8", path: "a.txt", sizeBytes: 4 };
          }),
      });
      const p =
        fileStatus === "deleted"
          ? "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n"
          : "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+new\n";
      const result = textContextResultSchema.parse(
        await harness.callRpc("getTextContext", {
          ...request,
          file: { ...file, status: fileStatus },
          patch: p,
        }),
      );
      expect(result.kind).toBe("ready");
      if (result.kind !== "ready") {
        throw new Error(result.message);
      }
      expect(result[fileStatus === "deleted" ? "new" : "old"]).toEqual({ kind: "absent" });
      expect(readArgs).toHaveLength(1);
    },
  );
  it("refuses an environment mismatch before any file read", async () => {
    const { harness } = await setup({ diffFile: read, environmentId: "other" });
    expect(await harness.callRpc("getTextContext", request)).toEqual({
      code: "stale",
      kind: "error",
      message: "Environment changed. Refresh changes.",
    });
    expect(readArgs).toEqual([]);
  });
  it("checks environment ownership again after reading both sides", async () => {
    const options = {
      diffFile: (args: unknown) =>
        Promise.try(() => {
          options.environmentId = "env-moved";
          return read(args);
        }),
      environmentId: "env-1",
    };
    const { harness } = await setup(options);
    expect(await harness.callRpc("getTextContext", request)).toEqual({
      code: "stale",
      kind: "error",
      message: "Environment changed. Refresh changes.",
    });
    expect(readArgs.map((args) => args.path)).toEqual(["a.txt", "a.txt"]);
  });
  it("requires immutable revisions rather than branch names", async () => {
    const { harness } = await setup({ diffFile: read });
    expect(
      await harness.callRpc("getTextContext", {
        ...request,
        basis: { ...basis, mergeBaseRef: "main" },
      }),
    ).toEqual({
      code: "stale",
      kind: "error",
      message: "Context revision unavailable. Refresh changes.",
    });
  });
  it.each([
    ["wrong path", { path: "other" }, "Context path changed. Refresh changes."],
    ["byte mismatch", { sizeBytes: 0 }, "Context is not valid UTF-8 text."],
    [
      "invalid base64",
      { content: "!!!!", contentEncoding: "base64" },
      "Context is not valid UTF-8 text.",
    ],
    [
      "invalid UTF-8",
      { content: "/w==", contentEncoding: "base64", sizeBytes: 1 },
      "Context is not valid UTF-8 text.",
    ],
    [
      "oversized side",
      { sizeBytes: 1024 * 1024 + 1 },
      "Context exceeds the 1 MiB or 20,000 line limit.",
    ],
    [
      "too many lines",
      { content: "x\n".repeat(20_001), sizeBytes: 40_002 },
      "Context exceeds the 1 MiB or 20,000 line limit.",
    ],
    [
      "outside-hunk drift",
      { content: "drift\nnew\nsuffix\n", sizeBytes: 17 },
      "Context does not match this diff. Refresh changes.",
    ],
  ])("rejects %s and retains a recoverable error", async (_label, override, message) => {
    const { harness } = await setup({
      diffFile: async (args) =>
        ({ ...(await read(args)), ...override }) as Awaited<ReturnType<typeof read>>,
    });
    const result = await harness.callRpc("getTextContext", request);
    expect(result).toMatchObject({ kind: "error", message });
  });
});
describe("getImage", () => {
  const file = {
    additions: 0,
    binary: true,
    deletions: 0,
    loadMode: "auto",
    path: "new.png",
    previousPath: "old.png",
    status: "renamed",
  };
  const headSha = "1111111111111111111111111111111111111111";
  const mergeBaseRef = "2222222222222222222222222222222222222222";
  it.each([
    ["all", "before", { path: "old.png", sha: mergeBaseRef, side: "new", target: "commit" }],
    ["all", "after", { path: "new.png", side: "new", target: "uncommitted" }],
    ["uncommitted", "before", { path: "old.png", sha: headSha, side: "new", target: "commit" }],
    ["branch_committed", "after", { path: "new.png", sha: headSha, side: "new", target: "commit" }],
    ["commit", "before", { path: "old.png", sha: mergeBaseRef, side: "old", target: "commit" }],
    ["uncommitted", "after", { path: "new.png", side: "new", target: "uncommitted" }],
    [
      "branch_committed",
      "before",
      { path: "old.png", sha: mergeBaseRef, side: "new", target: "commit" },
    ],
    ["commit", "after", { path: "new.png", sha: mergeBaseRef, side: "new", target: "commit" }],
  ])("pins %s %s", async (kind, side, expected) => {
    const calls: unknown[] = [];
    const { harness } = await setup({
      diffFile: (args) =>
        Promise.try(() => {
          calls.push(args);
          return { content: "iVBORw0KGgoAAAAA", contentEncoding: "base64", sizeBytes: 12 };
        }),
    });
    const result = await harness.callRpc("getImage", {
      basis: {
        environmentId: "env-1",
        headSha,
        mergeBaseRef,
        target: kind === "commit" ? { kind, sha: mergeBaseRef } : { kind },
      },
      file,
      side,
      threadId: "thr_1",
    });
    expect(result).toEqual({
      content: "iVBORw0KGgoAAAAA",
      kind: "ready",
      mime: "image/png",
      sizeBytes: 12,
    });
    expect(calls).toEqual([{ environmentId: "env-1", ...expected }]);
  });
  it.each([
    ["added", "before"],
    ["untracked", "before"],
    ["deleted", "after"],
  ])("does not read absent %s %s", async (fileStatusValue, side) => {
    const calls: unknown[] = [];
    const { harness } = await setup({
      diffFile: (args) =>
        Promise.try(() => {
          calls.push(args);
          throw new Error("not called");
        }),
    });
    expect(
      await harness.callRpc("getImage", {
        basis: { environmentId: "env-1", headSha, mergeBaseRef, target: { kind: "all" } },
        file: { ...file, status: fileStatusValue },
        side,
        threadId: "thr_1",
      }),
    ).toEqual({ kind: "absent" });
    expect(calls).toEqual([]);
  });
  it("rejects environment mismatches", async () => {
    const { harness } = await setup();
    expect(
      await harness.callRpc("getImage", {
        basis: { environmentId: "other", headSha, mergeBaseRef, target: { kind: "all" } },
        file,
        side: "after",
        threadId: "thr_1",
      }),
    ).toMatchObject({ code: "stale", kind: "error" });
  });
  it("reads a copied image from its previous path", async () => {
    const calls: unknown[] = [];
    const { harness } = await setup({
      diffFile: (args) =>
        Promise.try(() => {
          calls.push(args);
          return { content: "iVBORw0KGgoAAAAA", contentEncoding: "base64", sizeBytes: 12 };
        }),
    });
    await harness.callRpc("getImage", {
      basis: { environmentId: "env-1", headSha, mergeBaseRef, target: { kind: "all" } },
      file: { ...file, status: "copied" },
      side: "before",
      threadId: "thr_1",
    });
    expect(calls).toEqual([
      { environmentId: "env-1", path: "old.png", sha: mergeBaseRef, side: "new", target: "commit" },
    ]);
  });
  it.each(["../secret.png", "/absolute.png", "dir/../secret.png", "dir\\secret.png"])(
    "rejects unsafe paths without an SDK content read: %s",
    async (path) => {
      const calls: unknown[] = [];
      const { harness } = await setup({
        diffFile: (args) =>
          Promise.try(() => {
            calls.push(args);
            throw new Error("not called");
          }),
      });
      expect(
        await harness.callRpc("getImage", {
          basis: { environmentId: "env-1", headSha, mergeBaseRef, target: { kind: "all" } },
          file: { ...file, path },
          side: "after",
          threadId: "thr_1",
        }),
      ).toMatchObject({ code: "read", kind: "error" });
      expect(calls).toEqual([]);
    },
  );
});
describe("getChanges", () => {
  it.each([
    ["origin/main", { kind: "branch_committed" }],
    ["origin/release", undefined],
  ] as const)(
    "uses the composer's %s and keeps default Viewed marks when it matches",
    async (mergeBaseBranch, viewedTarget) => {
      const { harness, calls } = await setup();
      const result = await harness.callRpc("getChanges", {
        target: { kind: "branch_committed", mergeBaseBranch },
        threadId: "thr_1",
      });
      expect(result).toMatchObject({ kind: "ok" });
      if (viewedTarget === undefined) {
        expect(result).not.toHaveProperty("viewedTarget");
      } else {
        expect(result).toHaveProperty("viewedTarget", viewedTarget);
      }
      expect(calls.diffFiles[0]).toMatchObject({
        target: { mergeBaseBranch, type: "branch_committed" },
      });
    },
  );
  it("runs branch commits alongside the sequential checkout/file-list bracket", async () => {
    const commits = deferred<StatusResult>();
    const files = deferred<DiffFilesResult>();
    const events: string[] = [];
    let statusReads = 0;
    const { harness } = await setup({
      diffFiles: () => {
        events.push("files");
        return files.promise;
      },
      status: ({ mergeBaseBranch }) => {
        if (mergeBaseBranch !== undefined) {
          events.push("commits");
          return commits.promise;
        }
        if ((statusReads += 1) > 1) {
          events.push("head");
        }
        return {
          ...status(null),
          workspace: {
            branch: { currentBranch: "feature", defaultBranch: "main" },
            checkout: {
              branchName: "feature",
              headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              kind: "branch",
            },
            mergeBase: null,
          },
        } as StatusResult;
      },
    });
    const loading = harness.callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" });
    try {
      await vi.waitFor(() => expect(events).toEqual(["commits", "files"]));
      files.resolve({
        ...AVAILABLE_FILES,
        mergeBaseRef: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      } as DiffFilesResult);
      await vi.waitFor(() => expect(events).toEqual(["commits", "files", "head"]));
    } finally {
      files.resolve(AVAILABLE_FILES);
      commits.resolve(status([COMMIT]));
      await loading;
    }
    expect(await loading).toMatchObject({
      commits: [{ sha: "abc1234def", shortSha: "abc1234", subject: "feat: add a" }],
      imageBasis: {
        environmentId: "env-1",
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        mergeBaseRef: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        target: { kind: "all" },
      },
      kind: "ok",
      patches: { "src/a.ts": "@@ -1 +1 @@\n-a\n+b\n" },
    });
  });
  it("returns a bracket failure while branch commits are pending and handles their later failure", async () => {
    const commits = deferred<StatusResult>();
    let commitsStarted = false;
    const { harness } = await setup({
      diffFiles: new Error("files unavailable"),
      status: ({ mergeBaseBranch }) => {
        if (mergeBaseBranch !== undefined) {
          commitsStarted = true;
          return commits.promise.then(() => {
            throw new Error("commits unavailable");
          });
        }
        return status(null);
      },
    });
    let result: unknown = null;
    const loading = harness
      .callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" })
      .then((value) => {
        result = value;
        return value;
      });
    try {
      await vi.waitFor(() =>
        expect(result).toEqual({ kind: "error", message: "files unavailable" }),
      );
      expect(commitsStarted).toBe(true);
    } finally {
      commits.resolve(status(null));
      await loading;
    }
  });
  it("brackets moving checkout heads, retries once and retains the actual merge base", async () => {
    let read = 0;
    const { harness, calls } = await setup({
      diffFiles: {
        ...AVAILABLE_FILES,
        mergeBaseRef: "cccccccccccccccccccccccccccccccccccccccc",
      } as DiffFilesResult,
      status: ({ mergeBaseBranch }) => {
        const sha =
          mergeBaseBranch === undefined && (read += 1) >= 2
            ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            : "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const base = status(null);
        return {
          ...base,
          workspace: {
            branch: { currentBranch: "feature", defaultBranch: "main" },
            checkout: { branchName: "feature", headSha: sha, kind: "branch" },
            mergeBase: null,
          },
        } as StatusResult;
      },
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "branch_committed" },
      threadId: "thr_1",
    });
    expect(result).toMatchObject({
      imageBasis: {
        environmentId: "env-1",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        mergeBaseRef: "cccccccccccccccccccccccccccccccccccccccc",
        target: { kind: "branch_committed" },
      },
      kind: "ok",
    });
    expect(calls.diffFiles).toEqual([
      {
        environmentId: "env-1",
        ignoreWhitespace: false,
        target: { mergeBaseBranch: "origin/main", type: "branch_committed" },
      },
      {
        environmentId: "env-1",
        ignoreWhitespace: false,
        target: { mergeBaseBranch: "origin/main", type: "branch_committed" },
      },
    ]);
  });
  it("keeps text available but disables images if checkout keeps moving", async () => {
    let read = 0;
    const { harness } = await setup({
      status: () =>
        ({
          outcome: "available",
          workspace: {
            branch: { currentBranch: "feature", defaultBranch: "main" },
            checkout: { headSha: String((read += 1)).padStart(40, "0"), kind: "detached" },
            mergeBase: null,
          },
        }) as StatusResult,
    });
    expect(
      await harness.callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" }),
    ).toMatchObject({
      imageBasis: null,
      kind: "ok",
      patches: { "src/a.ts": "@@ -1 +1 @@\n-a\n+b\n" },
    });
  });
  it.each([
    [{ kind: "all" }, { environmentId: "env-1", mergeBaseBranch: "origin/main", target: "all" }],
    [{ kind: "uncommitted" }, { environmentId: "env-1", target: "uncommitted" }],
    [
      { kind: "branch_committed" },
      { environmentId: "env-1", mergeBaseBranch: "origin/main", target: "branch_committed" },
    ],
    [
      { kind: "commit", sha: "abc1234def" },
      { environmentId: "env-1", sha: "abc1234def", target: "commit" },
    ],
  ])("maps target %j to the environment diff query", async (target, expected) => {
    const { harness, calls } = await setup();
    await harness.callRpc("getChanges", { target, threadId: "thr_1" });
    const { environmentId, target: type, ...rest } = expected;
    expect(calls.diffFiles).toEqual([
      { environmentId, ignoreWhitespace: false, target: { type, ...rest } },
    ]);
  });
  it("returns the environment resolved from the requested thread", async () => {
    const { harness } = await setup({ environmentId: "env-thread-2" });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "uncommitted" },
      threadId: "thr_2",
    });
    expect(result).toMatchObject({
      environmentId: "env-thread-2",
      kind: "ok",
      query: { target: "uncommitted" },
    });
  });
  it("returns files, initial patches, and branch commits", async () => {
    const { harness } = await setup();
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({
      commits: [COMMIT],
      environmentId: "env-1",
      files: [
        {
          additions: 3,
          binary: false,
          deletions: 1,
          loadMode: "auto",
          path: "src/a.ts",
          previousPath: null,
          status: "modified",
        },
        {
          additions: 0,
          binary: true,
          deletions: 0,
          loadMode: "auto",
          path: "logo.png",
          previousPath: null,
          status: "untracked",
        },
        {
          additions: 9000,
          binary: false,
          deletions: 0,
          loadMode: "too_large",
          path: "big.json",
          previousPath: null,
          status: "added",
        },
        {
          additions: 2,
          binary: false,
          deletions: 2,
          loadMode: "on_demand",
          path: "src/new.ts",
          previousPath: "src/old.ts",
          status: "renamed",
        },
      ],
      imageBasis: null,
      kind: "ok",
      patches: { "src/a.ts": "@@ -1 +1 @@\n-a\n+b\n" },
      query: { mergeBaseBranch: "origin/main", target: "all" },
    });
  });
  it("compares against the remote default branch", async () => {
    const { harness, calls } = await setup();
    await harness.callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" });
    expect(calls.status).toEqual([
      { environmentId: "env-1" },
      { environmentId: "env-1", mergeBaseBranch: "origin/main" },
      { environmentId: "env-1" },
    ]);
  });
  it("falls back to the local default branch without a remote one", async () => {
    const { harness, calls } = await setup({ remoteBranches: [] });
    await harness.callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" });
    expect(calls.diffFiles).toEqual([
      {
        environmentId: "env-1",
        ignoreWhitespace: false,
        target: { mergeBaseBranch: "main", type: "all" },
      },
    ]);
  });
  it("still returns the diff when bb fails to list the branch commits", async () => {
    const { harness } = await setup({
      status: (query) => {
        if (query.mergeBaseBranch !== undefined) {
          throw new Error("HTTP 502: invalid commits");
        }
        return status(null);
      },
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toMatchObject({ commits: [], kind: "ok" });
  });
  it("reports a thread without an environment as an error", async () => {
    const { harness } = await setup({ environmentId: null });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "error", message: "This thread has no environment" });
  });
  it("reports a non-git environment as no_git", async () => {
    const { harness } = await setup({
      status: () =>
        ({
          message: "Not a git environment",
          outcome: "not_applicable",
          reason: "non_git_environment",
        }) as StatusResult,
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "no_git" });
  });
  it("reports no_git when the branch list fails in a non-git environment", async () => {
    const { harness } = await setup({
      remoteBranches: new Error("not a git repository"),
      status: () =>
        ({
          message: "Not a git environment",
          outcome: "not_applicable",
          reason: "non_git_environment",
        }) as StatusResult,
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "no_git" });
  });
  it("asks for the branch list while the workspace status is still loading", async () => {
    const first = deferred<StatusResult>();
    const { harness, calls } = await setup({
      status: (query) =>
        calls.status.length === 1
          ? first.promise
          : status(query.mergeBaseBranch === undefined ? null : [COMMIT]),
    });
    const loading = harness.callRpc("getChanges", { target: { kind: "all" }, threadId: "thr_1" });
    await vi.waitFor(() => expect(calls.branches).toEqual([{ environmentId: "env-1" }]));
    first.resolve(status(null));
    expect(await loading).toMatchObject({ kind: "ok" });
  });
  it("reports a deleted file as deleted", async () => {
    const { harness } = await setup({
      diffFiles: {
        ...AVAILABLE_FILES,
        files: [
          {
            additions: 0,
            binary: false,
            changeKind: "deleted",
            deletions: 4,
            loadMode: "auto",
            origin: "tracked",
            path: "gone.ts",
            previousPath: null,
            revision: "fixture-revision",
          },
        ],
      } as DiffFilesResult,
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toMatchObject({ files: [{ path: "gone.ts", status: "deleted" }], kind: "ok" });
  });
  it("keeps the message of an unavailable diff", async () => {
    const { harness } = await setup({
      diffFiles: {
        failure: { code: "permission_denied", message: "permission denied", workspacePath: "/w" },
        outcome: "unavailable",
      },
    });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "error", message: "permission denied" });
  });
  it("returns a thrown error as an error result", async () => {
    const { harness } = await setup({ diffFiles: new Error("daemon gone") });
    const result = await harness.callRpc("getChanges", {
      target: { kind: "all" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "error", message: "daemon gone" });
  });
});
describe("getPatches", () => {
  it("loads more than 50 requested patches through the bounded Git API", async () => {
    const files = Array.from({ length: 51 }, (_, index) => ({
      ...AVAILABLE_FILES.files[0],
      path: `file-${index}.ts`,
      revision: `revision-${index}`,
    }));
    const patches = files.map(({ path }, index) => ({
      patch: `patch ${index}`,
      path,
      truncated: false,
    }));
    const { harness, calls } = await setup({
      diffFiles: { ...AVAILABLE_FILES, files, outcome: "available" },
      diffPatch: { outcome: "available", patches },
    });
    expect(
      await harness.callRpc("getPatches", {
        paths: files.map(({ path }) => path),
        query: { target: "uncommitted" },
        threadId: "thr_1",
      }),
    ).toEqual({
      kind: "ok",
      patches: Object.fromEntries(patches.map(({ path, patch }) => [path, patch])),
    });
    expect(calls.diffPatch.map(({ keys }) => keys.length)).toEqual([50, 1]);
    expect(calls.diffPatch.flatMap(({ keys }) => keys.map((key) => JSON.parse(key)[3]))).toEqual(
      files.map(({ path }) => path),
    );
  });
  it.each([
    [
      { mergeBaseBranch: "origin/main", target: "all" },
      { mergeBaseBranch: "origin/main", type: "all" },
    ],
    [{ target: "uncommitted" }, { type: "uncommitted" }],
    [
      { sha: "abc1234def", target: "commit" },
      { sha: "abc1234def", type: "commit" },
    ],
  ])("asks for the patches of the requested paths with query %j", async (query, target) => {
    const { harness, calls } = await setup();
    await harness.callRpc("getPatches", { paths: ["src/new.ts"], query, threadId: "thr_1" });
    expect(calls.diffPatch).toEqual([
      { keys: [JSON.stringify(["env-1", target, false, "src/new.ts", "fixture-revision"])] },
    ]);
    expect(calls.status).toEqual([]);
  });
  it("returns the patches per path", async () => {
    const { harness } = await setup();
    const result = await harness.callRpc("getPatches", {
      paths: ["src/new.ts"],
      query: { target: "uncommitted" },
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "ok", patches: { "src/new.ts": "@@ -1 +1 @@\n-x\n+y\n" } });
  });
});
describe("sendFeedback", () => {
  it.each(["sent", "queued"] as const)("returns the %s delivery", async (delivery) => {
    const { harness, calls } = await setup({ send: { delivery, ok: true } as SendResult });
    const result = await harness.callRpc("sendFeedback", { text: "Fix it", threadId: "thr_1" });
    expect(result).toEqual({ delivery, kind: "sent" });
    expect(calls.send).toEqual([
      { input: [{ mentions: [], text: "Fix it", type: "text" }], mode: "auto", threadId: "thr_1" },
    ]);
  });
  it("rejects blank text", async () => {
    const { harness, calls } = await setup();
    await expect(
      harness.callRpc("sendFeedback", { text: "  ", threadId: "thr_1" }),
    ).rejects.toThrow();
    expect(calls.send).toEqual([]);
  });
  it("returns a thrown error as an error result", async () => {
    const { harness } = await setup({ send: new Error("thread archived") });
    const result = await harness.callRpc("sendFeedback", { text: "Fix it", threadId: "thr_1" });
    expect(result).toEqual({ kind: "error", message: "thread archived" });
  });
});
describe("viewed marks", () => {
  const ALL = { kind: "all" } as const;
  const KEY = "viewed:v1:thr_1:all";
  it("reads the marks of a thread and target", async () => {
    const { harness } = await setup({
      kv: {
        [KEY]: { marks: { "src/a.ts": "5:aaaa" }, v: 1 },
        "viewed:v1:thr_1:uncommitted": { marks: { "src/b.ts": "5:bbbb" }, v: 1 },
      },
    });
    const result = await harness.callRpc("getViewed", { target: ALL, threadId: "thr_1" });
    expect(result).toEqual({ kind: "ok", marks: { "src/a.ts": "5:aaaa" } });
  });
  it("reads a bad stored value as no marks", async () => {
    const { harness } = await setup({ kv: { [KEY]: { marks: "?", v: 2 } } });
    const result = await harness.callRpc("getViewed", { target: ALL, threadId: "thr_1" });
    expect(result).toEqual({ kind: "ok", marks: {} });
  });
  it("sets and removes marks in one update, per commit sha", async () => {
    const commit = { kind: "commit", sha: "abc1234def" } as const;
    const { harness, kv } = await setup({
      kv: {
        "viewed:v1:thr_1:commit:abc1234def": {
          marks: { "src/a.ts": "5:aaaa", "src/b.ts": "5:bbbb" },
          v: 1,
        },
      },
    });
    const result = await harness.callRpc("updateViewed", {
      remove: ["src/a.ts"],
      set: { "src/c.ts": "5:cccc" },
      target: commit,
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "ok" });
    expect(await kv.get("viewed:v1:thr_1:commit:abc1234def")).toEqual({
      marks: { "src/b.ts": "5:bbbb", "src/c.ts": "5:cccc" },
      v: 1,
    });
  });
  it("keeps the default comparison's Viewed marks separate from the composer's comparison", async () => {
    const { harness } = await setup({
      kv: { "viewed:v1:thr_1:branch_committed": { marks: { "src/main.ts": "5:aaaa" }, v: 1 } },
    });
    const target = { kind: "branch_committed", mergeBaseBranch: "origin/release" } as const;
    await harness.callRpc("updateViewed", {
      remove: ["src/main.ts"],
      set: { "src/release.ts": "5:bbbb" },
      target,
      threadId: "thr_1",
    });
    expect(await harness.callRpc("getViewed", { target, threadId: "thr_1" })).toEqual({
      kind: "ok",
      marks: { "src/release.ts": "5:bbbb" },
    });
    expect(
      await harness.callRpc("getViewed", {
        target: { kind: "branch_committed" },
        threadId: "thr_1",
      }),
    ).toEqual({ kind: "ok", marks: { "src/main.ts": "5:aaaa" } });
  });
  it("deletes the key when no marks are left", async () => {
    const { harness, kv } = await setup({
      kv: { [KEY]: { marks: { "src/a.ts": "5:aaaa" }, v: 1 } },
    });
    await harness.callRpc("updateViewed", {
      remove: ["src/a.ts"],
      set: {},
      target: ALL,
      threadId: "thr_1",
    });
    expect(await kv.list("viewed:")).toEqual([]);
  });
  it("keeps both changes of two parallel updates", async () => {
    const { harness, kv } = await setup();
    await Promise.all([
      harness.callRpc("updateViewed", {
        remove: [],
        set: { "src/a.ts": "5:aaaa" },
        target: ALL,
        threadId: "thr_1",
      }),
      harness.callRpc("updateViewed", {
        remove: [],
        set: { "src/b.ts": "5:bbbb" },
        target: ALL,
        threadId: "thr_1",
      }),
    ]);
    expect(await kv.get(KEY)).toEqual({
      marks: { "src/a.ts": "5:aaaa", "src/b.ts": "5:bbbb" },
      v: 1,
    });
  });
  it("returns a storage error as an error result", async () => {
    const { harness, kv } = await setup();
    kv.set = () =>
      Promise.try(() => {
        throw new Error("disk full");
      });

    const result = await harness.callRpc("updateViewed", {
      remove: [],
      set: { "src/a.ts": "5:aaaa" },
      target: ALL,
      threadId: "thr_1",
    });
    expect(result).toEqual({ kind: "error", message: "disk full" });
  });
});
