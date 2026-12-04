import { videoError, isVideoPath } from "./core/video-content";
import type { VideoWireResult } from "./core/video-content";
import {
  ContextError,
  MAX_CONTEXT_BYTES,
  contextFailure,
  textRevisions,
  validateText,
  validateContext,
} from "./core/text-context";
import type { TextContextResult, TextRevision, TextSide } from "./core/text-context";
import { imageError, imagePath, imageShaSchema, imageWire } from "./core/image-content";
import type { ImageSide, ImageWireResult } from "./core/image-content";
import {
  experimental_joinHostPath,
  experimental_getHostPathComparisonKey,
} from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  gitStatusSchema,
  gitBranchesSchema,
  gitFilesSchema,
  gitFileSideSchema,
  gitPatchesSchema,
} from "./git-rpc";
import type { GitStatus, GitFiles, GitFileSide, GitPatches } from "./git-rpc";
import { rpcContract, hostContract } from "./contract";
import { diffQuery, messageOf, patchTarget, targetKey } from "./core/changes";
import type {
  ChangesBasis,
  ChangedFile,
  BranchCommit,
  ChangesResult,
  DiffQuery,
  DiffTarget,
  PatchesResult,
  SendFeedbackResult,
} from "./core/changes";
import { storedViewedSchema } from "./core/viewed-files";
import type { GetViewedResult, UpdateViewedResult, ViewedMarks } from "./core/viewed-files";

export type { rpcContract } from "./contract";
type Sdk = BbPluginApi["sdk"];
type Kv = BbPluginApi["storage"]["kv"];
class ChangesUnavailableError extends Error {
  override name = "ChangesUnavailableError";
  readonly noGit: boolean;
  constructor(message: string, noGit = false) {
    super(message);
    this.noGit = noGit;
  }
}
const environmentIdOf = async function environmentIdOf(
  sdk: Sdk,
  threadId: string,
): Promise<string> {
  const thread = await sdk.threads.get({ threadId });
  if (thread.environmentId === null) {
    throw new ChangesUnavailableError("This thread has no environment");
  }
  return thread.environmentId;
};
const workspaceBasis = async function workspaceBasis(
  sdk: Sdk,
  environmentId: string,
): Promise<{
  baseBranch: string;
  headSha: string | null;
}> {
  const branches = sdk.plugins.callRpc<{
    remoteBranches: string[];
  }>({
    input: { environmentId },
    method: "branches",
    outputSchema: gitBranchesSchema,
    pluginId: "bb--git",
  });
  branches.catch(() => null);
  const status = await sdk.plugins.callRpc<GitStatus>({
    input: { environmentId },
    method: "workspaceStatus",
    outputSchema: gitStatusSchema,
    pluginId: "bb--git",
  });
  if (status.outcome === "not_applicable") {
    throw new ChangesUnavailableError(status.message, true);
  }
  if (status.outcome === "unavailable") {
    throw new ChangesUnavailableError(status.failure.message);
  }
  const { defaultBranch } = status.workspace.branch;
  const { remoteBranches } = await branches;
  // A local default branch is often behind the remote, which would pull merged work into the diff.
  const remoteDefault = `origin/${defaultBranch}`;
  const { checkout } = status.workspace;
  return {
    baseBranch: remoteBranches.includes(remoteDefault) ? remoteDefault : defaultBranch,
    headSha: "headSha" in checkout ? checkout.headSha : null,
  };
};
const branchCommits = async function branchCommits(
  sdk: Sdk,
  environmentId: string,
  baseBranch: string,
  warn: (message: string) => void,
): Promise<BranchCommit[]> {
  try {
    const status = await sdk.plugins.callRpc<GitStatus>({
      input: { environmentId, mergeBaseBranch: baseBranch },
      method: "workspaceStatus",
      outputSchema: gitStatusSchema,
      pluginId: "bb--git",
    });
    const commits =
      status.outcome === "available" ? (status.workspace.mergeBase?.commits ?? []) : [];
    return commits.map(({ sha, shortSha, subject }) => ({ sha, shortSha, subject }));
  } catch (error) {
    // bb 0.44 rejects its own merge-base status for some branches; the diff must still load.
    warn(`Branch commits unavailable: ${messageOf(error)}`);
    return [];
  }
};
const failure = function failure(error: unknown):
  | {
      kind: "no_git";
    }
  | {
      kind: "error";
      message: string;
    } {
  if (error instanceof ChangesUnavailableError && error.noGit) {
    return { kind: "no_git" };
  }
  return { kind: "error", message: messageOf(error) };
};
const checkoutHead = async function checkoutHead(
  sdk: Sdk,
  environmentId: string,
): Promise<string | null> {
  try {
    const status = await sdk.plugins.callRpc<GitStatus>({
      input: { environmentId },
      method: "workspaceStatus",
      outputSchema: gitStatusSchema,
      pluginId: "bb--git",
    });
    return status.outcome === "available" && "headSha" in status.workspace.checkout
      ? status.workspace.checkout.headSha
      : null;
  } catch {
    return null;
  }
};
const getTextContext = async function getTextContext(
  sdk: Sdk,
  threadId: string,
  basis: ChangesBasis,
  file: ChangedFile,
  patch: string,
): Promise<TextContextResult> {
  try {
    validateText(patch, new TextEncoder().encode(patch).length);
    const ownsEnvironment = async () => {
      if ((await environmentIdOf(sdk, threadId)) !== basis.environmentId) {
        throw new ContextError("stale", "Environment changed. Refresh changes.");
      }
    };
    await ownsEnvironment();
    const revisions = textRevisions(basis, file);
    const { path: rootPath } = await sdk.environments.get({ environmentId: basis.environmentId });
    if (rootPath === null) {
      throw new ContextError("stale", "Environment changed. Refresh changes.");
    }
    const read = async (revision: TextRevision): Promise<TextSide> => {
      if (revision.kind === "absent") {
        return revision;
      }
      const response = await sdk.plugins.callRpc<GitFileSide>({
        input: {
          environmentId: basis.environmentId,
          query: {
            path: revision.path,
            ...(revision.kind === "working_tree"
              ? { side: "new" as const, target: "uncommitted" as const }
              : { sha: revision.sha, side: revision.side, target: "commit" as const }),
          },
        },
        method: "fileSide",
        outputSchema: gitFileSideSchema,
        pluginId: "bb--git",
      });
      if (response.outcome === "unavailable") {
        throw new ContextError(
          response.code === "file_too_large" ? "too_large" : "read",
          response.message,
        );
      }
      const result = response.file;
      const expectedPath = experimental_joinHostPath({ relativePath: revision.path, rootPath });
      if (
        expectedPath === null ||
        experimental_getHostPathComparisonKey(result.path) !==
          experimental_getHostPathComparisonKey(expectedPath)
      ) {
        throw new ContextError("stale", "Context path changed. Refresh changes.");
      }
      if (
        result.sizeBytes > MAX_CONTEXT_BYTES ||
        result.content.length > Math.ceil(MAX_CONTEXT_BYTES / 3) * 4
      ) {
        throw new ContextError("too_large", "Context exceeds the 1 MiB or 20,000 line limit.");
      }
      let contents: string;
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The bb--git wire contract uses the literal "utf8".
      if (result.contentEncoding === "utf8") {
        contents = result.content;
      } else if (result.contentEncoding === "base64") {
        const bytes = Buffer.from(result.content, "base64");
        if (bytes.toString("base64") !== result.content || bytes.length !== result.sizeBytes) {
          throw new ContextError("unsupported", "Context is not valid UTF-8 text.");
        }
        try {
          contents = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          throw new ContextError("unsupported", "Context is not valid UTF-8 text.");
        }
      } else {
        throw new ContextError("unsupported", "Context is not valid UTF-8 text.");
      }
      validateText(contents, result.sizeBytes);
      return { contents, kind: "text", revision, sizeBytes: result.sizeBytes };
    };
    const [old, after] = await Promise.all([read(revisions.old), read(revisions.new)]);
    await ownsEnvironment();
    const result = { kind: "ready" as const, new: after, old };
    validateContext({ basis, file, generation: 0, patch, threadId }, result);
    return result;
  } catch (error) {
    return contextFailure(error);
  }
};
const getImage = async function getImage(
  sdk: Sdk,
  threadId: string,
  basis: ChangesBasis,
  file: ChangedFile,
  side: ImageSide,
): Promise<ImageWireResult> {
  try {
    if ((await environmentIdOf(sdk, threadId)) !== basis.environmentId) {
      return imageError("stale", "Environment changed. Refresh changes.");
    }
    const path = imagePath(file, side);
    if (path === null) {
      return { kind: "absent" };
    }
    const { target } = basis;
    const live = side === "after" && (target.kind === "all" || target.kind === "uncommitted");
    let sha;
    if (target.kind === "commit") {
      ({ sha } = target);
    } else if (side === "before" && target.kind !== "uncommitted") {
      sha = basis.mergeBaseRef;
    } else {
      sha = basis.headSha;
    }
    if (!live && (sha === null || !imageShaSchema.safeParse(sha).success)) {
      return imageError("stale", "Image revision unavailable. Refresh changes.");
    }
    const response = await sdk.plugins.callRpc<GitFileSide>({
      input: {
        environmentId: basis.environmentId,
        query: {
          path,
          ...(live
            ? { side: "new" as const, target: "uncommitted" as const }
            : {
                sha,
                side:
                  target.kind === "commit" && side === "before"
                    ? ("old" as const)
                    : ("new" as const),
                target: "commit" as const,
              }),
        },
      },
      method: "fileSide",
      outputSchema: gitFileSideSchema,
      pluginId: "bb--git",
    });
    if (response.outcome === "unavailable") {
      return imageError("read", response.message);
    }
    return imageWire(response.file);
  } catch {
    return imageError("read", "Could not read image at this revision");
  }
};
const getChanges = async function getChanges(
  sdk: Sdk,
  warn: (message: string) => void,
  threadId: string,
  target: DiffTarget,
): Promise<ChangesResult> {
  try {
    const environmentId = await environmentIdOf(sdk, threadId);
    const { baseBranch, headSha: startHead } = await workspaceBasis(sdk, environmentId);
    const query = diffQuery(target, baseBranch);
    const [commits, { diff, headSha, stable }] = await Promise.all([
      branchCommits(
        sdk,
        environmentId,
        "mergeBaseBranch" in query ? query.mergeBaseBranch : baseBranch,
        warn,
      ),
      (async () => {
        let capturedHeadSha = startHead;
        let changesValue = await sdk.plugins.callRpc<GitFiles>({
          input: { environmentId, ignoreWhitespace: false, target: patchTarget(query) },
          method: "files",
          outputSchema: gitFilesSchema,
          pluginId: "bb--git",
        });
        let endHead = await checkoutHead(sdk, environmentId);
        if (capturedHeadSha !== endHead) {
          capturedHeadSha = endHead;
          changesValue = await sdk.plugins.callRpc<GitFiles>({
            input: { environmentId, ignoreWhitespace: false, target: patchTarget(query) },
            method: "files",
            outputSchema: gitFilesSchema,
            pluginId: "bb--git",
          });
          endHead = await checkoutHead(sdk, environmentId);
        }
        return {
          diff: changesValue,
          headSha: capturedHeadSha,
          stable: capturedHeadSha !== null && capturedHeadSha === endHead,
        };
      })(),
    ]);
    if (diff.outcome === "not_applicable") {
      return { kind: "no_git" };
    }
    if (diff.outcome === "unavailable") {
      return { kind: "error", message: diff.failure.message };
    }
    return {
      commits,
      environmentId,
      kind: "ok",
      query,
      ...(target.kind === "branch_committed" && target.mergeBaseBranch === baseBranch
        ? { viewedTarget: { kind: "branch_committed" as const } }
        : {}),
      files: diff.files.map(
        ({ path, previousPath, additions, deletions, binary, loadMode, changeKind, origin }) => ({
          additions,
          binary,
          deletions,
          loadMode,
          path,
          previousPath,
          status: origin === "untracked" ? ("untracked" as const) : changeKind,
        }),
      ),
      imageBasis:
        stable && headSha !== null
          ? { environmentId, headSha, mergeBaseRef: diff.mergeBaseRef ?? null, target }
          : null,
      patches: Object.fromEntries(diff.initialPatches.map(({ path, patch }) => [path, patch])),
    };
  } catch (error) {
    return failure(error);
  }
};
const getPatches = async function getPatches(
  sdk: Sdk,
  threadId: string,
  query: DiffQuery,
  paths: string[],
): Promise<PatchesResult> {
  try {
    const environmentId = await environmentIdOf(sdk, threadId);
    const target = patchTarget(query);
    const files = await sdk.plugins.callRpc<GitFiles>({
      input: { environmentId, ignoreWhitespace: false, target },
      method: "files",
      outputSchema: gitFilesSchema,
      pluginId: "bb--git",
    });
    if (files.outcome === "not_applicable") {
      return { kind: "error", message: files.message };
    }
    if (files.outcome === "unavailable") {
      return { kind: "error", message: files.failure.message };
    }
    const keys = paths.map((path) => {
      const file = files.files.find((entry) => entry.path === path);
      if (!file) {
        throw new Error(`File is no longer in this diff: ${path}. Refresh changes.`);
      }
      return JSON.stringify([environmentId, target, false, path, file.revision]);
    });
    const patches: Record<string, string> = {};
    const fetchBatch = async (batch: string[]) => ({
      batch,
      result: await sdk.plugins.callRpc<GitPatches>({
        input: { keys: batch },
        method: "patches",
        outputSchema: gitPatchesSchema,
        pluginId: "bb--git",
      }),
    });
    const patchBatches = function* patchBatches() {
      for (let offset = 0; offset < keys.length; offset += 50) {
        yield fetchBatch(keys.slice(offset, offset + 50));
      }
    };
    for await (const { batch, result } of patchBatches()) {
      for (const key of batch) {
        const row = result[key];
        if (!row) {
          throw new Error("Git did not return the requested patch. Retry.");
        }
        if (row.outcome === "not_applicable") {
          return { kind: "error", message: row.message };
        }
        if (row.outcome === "unavailable") {
          return { kind: "error", message: row.failure.message };
        }
        patches[row.patch.path] = row.patch.patch;
      }
    }
    return { kind: "ok", patches };
  } catch (error) {
    return { kind: "error", message: messageOf(error) };
  }
};
const sendFeedback = async function sendFeedback(
  sdk: Sdk,
  threadId: string,
  text: string,
): Promise<SendFeedbackResult> {
  try {
    const result = await sdk.threads.send({
      input: [{ mentions: [], text, type: "text" }],
      mode: "auto",
      threadId,
    });
    return { delivery: result.delivery, kind: "sent" };
  } catch (error) {
    return { kind: "error", message: messageOf(error) };
  }
};
const keyOf = function keyOf(threadId: string, target: DiffTarget): string {
  return `viewed:v1:${threadId}:${targetKey(target)}`;
};
const createViewedMarksKv = function createViewedMarksKv(kv: Kv) {
  const queues = new Map<string, Promise<unknown>>();
  const read = async function read(key: string): Promise<ViewedMarks> {
    const stored = storedViewedSchema.safeParse(await kv.get(key));
    return stored.success ? stored.data.marks : {};
  };
  const inOrder = function inOrder<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
    const settled = run.catch(() => null);
    queues.set(key, settled);
    void (async () => {
      await settled;
      if (queues.get(key) === settled) {
        queues.delete(key);
      }
    })();
    return run;
  };
  return {
    async get(threadId: string, target: DiffTarget): Promise<GetViewedResult> {
      try {
        return { kind: "ok", marks: await read(keyOf(threadId, target)) };
      } catch (error) {
        return { kind: "error", message: messageOf(error) };
      }
    },
    update(
      threadId: string,
      target: DiffTarget,
      set: ViewedMarks,
      remove: readonly string[],
    ): Promise<UpdateViewedResult> {
      const key = keyOf(threadId, target);
      const write = inOrder(key, async () => {
        const removed = new Set(remove);
        const marks = Object.fromEntries(
          Object.entries({ ...(await read(key)), ...set }).filter(([path]) => !removed.has(path)),
        );
        await (Object.keys(marks).length === 0 ? kv.delete(key) : kv.set(key, { marks, v: 1 }));
        return { kind: "ok" as const };
      });
      return (async () => {
        try {
          return await write;
        } catch (error) {
          return { kind: "error", message: messageOf(error) };
        }
      })();
    },
  };
};

export default function plugin(bb: BbPluginApi) {
  const viewed = createViewedMarksKv(bb.storage.kv);
  const host = bb.hosts.experimental_client({ contract: hostContract });
  bb.rpc.register(rpcContract, {
    getChanges: ({ threadId, target }) =>
      getChanges(bb.sdk, (message) => bb.log.warn(message), threadId, target),
    getImage: ({ threadId, basis, file, side }) => getImage(bb.sdk, threadId, basis, file, side),
    getPatches: ({ threadId, query, paths }) => getPatches(bb.sdk, threadId, query, paths),
    getTextContext: ({ threadId, basis, file, patch }) =>
      getTextContext(bb.sdk, threadId, basis, file, patch),
    getVideo: async ({ threadId, basis, file, side }): Promise<VideoWireResult> => {
      try {
        if ((await environmentIdOf(bb.sdk, threadId)) !== basis.environmentId) {
          return videoError("stale", "Environment changed. Refresh changes.");
        }
        const path = imagePath(file, side);
        if (path === null) {
          return { kind: "absent" };
        }
        if (!isVideoPath(file.path) && !isVideoPath(file.previousPath ?? "")) {
          return videoError("unsupported", "This file is not an MP4 or WebM video");
        }
        const environment = await bb.sdk.environments.get({ environmentId: basis.environmentId });
        if (!environment.path) {
          return videoError("read", "Workspace path unavailable");
        }
        const { target } = basis;
        const live = side === "after" && (target.kind === "all" || target.kind === "uncommitted");
        let sha;
        if (target.kind === "commit") {
          ({ sha } = target);
        } else if (side === "before" && target.kind !== "uncommitted") {
          sha = basis.mergeBaseRef;
        } else {
          sha = basis.headSha;
        }
        let revision;
        if (live) {
          revision = { kind: "working-tree" as const };
        } else if (sha === null) {
          revision = null;
        } else {
          revision = {
            firstParent: target.kind === "commit" && side === "before",
            kind: "commit" as const,
            sha,
          };
        }
        if (
          !revision ||
          (revision.kind === "commit" && !imageShaSchema.safeParse(revision.sha).success)
        ) {
          return videoError("stale", "Video revision unavailable. Refresh changes.");
        }
        const result = await host.call(
          "readVideo",
          {
            path,
            revision,
            root: environment.path,
          },
          { hostId: environment.hostId, timeoutMs: 25_000 },
        );
        return (await environmentIdOf(bb.sdk, threadId)) === basis.environmentId
          ? result
          : videoError("stale", "Environment changed. Refresh changes.");
      } catch {
        return videoError(
          "read",
          "Could not read video at this revision. Refresh changes or use a local player.",
        );
      }
    },
    getViewed: ({ threadId, target }) => viewed.get(threadId, target),
    sendFeedback: ({ threadId, text }) => sendFeedback(bb.sdk, threadId, text),
    updateViewed: ({ threadId, target, set, remove }) =>
      viewed.update(threadId, target, set, remove),
  });
}
