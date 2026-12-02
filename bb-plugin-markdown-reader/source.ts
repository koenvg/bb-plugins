import nodePath from "node:path";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { resolveDestinations } from "./destinations";
import type { DocumentLocation } from "./destinations";
import { MAX_DESTINATIONS, MAX_DESTINATION_URL_LENGTH } from "./destination-types";
import type { DestinationResult } from "./destination-types";

const { posix, win32 } = nodePath;

export const MAX_DOCUMENT_BYTES = 1024 * 1024;
const id = z.string().min(1).max(256);
export const targetSchema = z
  .object({
    path: z.string().min(1).max(4096),
    source: z
      .object({
        environmentId: id.nullable(),
        experimental_hostId: id.optional(),
        kind: z.enum(["workspace", "host", "thread-storage"]),
        projectId: id.nullable(),
        threadId: id.nullable(),
      })
      .strict(),
  })
  .strict();
export type ReaderTarget = z.infer<typeof targetSchema>;
const snapshotSchema = z.object({
  documentDirectory: z.string(),
  documentPath: z.string(),
  hostId: z.string(),
  rootPath: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
  target: targetSchema,
  text: z.string(),
});
export const readResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), snapshot: snapshotSchema }),
  z.object({ kind: z.literal("error"), message: z.string() }),
  z.object({ kind: z.literal("unsupported"), message: z.string() }),
]);
export type TextSnapshot = Readonly<z.infer<typeof snapshotSchema>>;
export type ReadResult =
  | { kind: "ready"; snapshot: TextSnapshot }
  | { kind: "error" | "unsupported"; message: string };

/** Only the source module knows how roots and hosts are selected. No writes. */
export interface SourceAdapter {
  environment: (id: string) => Promise<{
    id: string;
    projectId: string;
    hostId: string;
    path: string | null;
    status: string;
  }>;
  project: (
    id: string,
  ) => Promise<{ id: string; sources: { hostId: string; path: string; isDefault: boolean }[] }>;
  thread: (id: string) => Promise<{ id: string; projectId: string; environmentId: string | null }>;
  storageLocation: (threadId: string) => Promise<{ hostId: string; storageRootPath: string }>;
  resolveHostRoot: (target: { hostId: string; rootPath: string }) => Promise<string>;
  read: (target: { hostId: string; path: string; rootPath: string }) => Promise<{
    content: string;
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
    contentEncoding: "base64" | "utf8";
    sha256: string;
    sizeBytes: number;
  }>;
  imageUrl?: (target: { hostId: string; rootPath: string; path: string }) => Promise<string>;
  findByName: (target: { hostId: string; rootPath: string; name: string }) => Promise<string[]>;
}
export interface SourceReader {
  read: (target: unknown) => Promise<ReadResult>;
  destinations: (input: unknown) => Promise<DestinationResult>;
}
export const destinationsInputSchema = z
  .object({
    requests: z
      .array(
        z.object({ image: z.boolean(), url: z.string().max(MAX_DESTINATION_URL_LENGTH) }).strict(),
      )
      .max(MAX_DESTINATIONS),
    target: targetSchema,
  })
  .strict();
const fileTargetSchema = z.discriminatedUnion("kind", [
  z.object({ environmentId: id, kind: z.literal("workspace"), path: z.string() }),
  z.object({ hostId: id, kind: z.literal("host"), path: z.string() }),
  z.object({ kind: z.literal("thread-storage"), path: z.string(), threadId: id }),
]);
export const destinationsResultSchema = z.object({
  destinations: z.array(
    z.discriminatedUnion("kind", [
      z.object({ fragment: z.string(), kind: z.literal("fragment") }),
      z.object({ hostId: z.string(), kind: z.literal("local-file"), target: fileTargetSchema }),
      z.object({ kind: z.literal("external-url"), url: z.string() }),
      z.object({
        kind: z.literal("image"),
        remote: z.boolean(),
        url: z.string(),
      }),
      z.object({ kind: z.literal("rejected"), reason: z.string() }),
    ]),
  ),
  identity: z
    .object({ documentPath: z.string(), hostId: z.string(), rootPath: z.string() })
    .nullable(),
});

const hostPaths = function hostPaths(path: string) {
  return /^[A-Za-z]:[\\/]|^\\\\/u.test(path) ? win32 : posix;
};

const hasUnsafePathCharacter = function hasUnsafePathCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (character === "%" || (code !== undefined && (code <= 0x1f || code === 0x7f))) {
      return true;
    }
  }
  return false;
};

const hasNonTextControlCharacter = function hasNonTextControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return true;
    }
  }
  return false;
};

/** Literal file paths only. URLs, encoded paths, traversal and device paths are not targets. */
const validDocumentPath = function validDocumentPath(target: ReaderTarget): boolean {
  const { path, source } = target;
  if (!/\.[mM](?:[dD]|[aA][rR][kK][dD][oO][wW][nN])$/u.test(path) || hasUnsafePathCharacter(path)) {
    return false;
  }
  if (source.kind !== "host") {
    return (
      !/[\\:]/u.test(path) && path.split("/").every((p) => p !== ".." && p !== "." && p !== "")
    );
  }
  const paths = hostPaths(path);
  if (!paths.isAbsolute(path) || /^\\\\[?.]\\/u.test(path)) {
    return false;
  }
  const tail = paths === win32 ? path.replace(/^[A-Za-z]:/u, "") : path;
  return (
    !tail.includes(":") &&
    (paths === win32 || !path.includes("\\")) &&
    !tail.split(/[\\/]/u).some((p) => p === ".." || p === ".")
  );
};

const resolveEnvironmentRoot = async function resolveEnvironmentRoot(
  adapter: SourceAdapter,
  target: ReaderTarget,
  environmentId: string,
  projectId: string | null,
  selectedHost: string | null | undefined,
) {
  const environment = await adapter.environment(environmentId);
  if (
    environment.id !== environmentId ||
    (projectId && projectId !== environment.projectId) ||
    (selectedHost && selectedHost !== environment.hostId)
  ) {
    throw new Error("The requested source identity does not match its environment.");
  }
  if (target.source.kind === "host") {
    return { hostId: environment.hostId, root: hostPaths(target.path).dirname(target.path) };
  }
  if (environment.status !== "ready" || !environment.path) {
    throw new Error("The workspace is not ready or has no readable root.");
  }
  return { environmentId, hostId: environment.hostId, root: environment.path };
};

const resolveProjectRoot = async function resolveProjectRoot(
  adapter: SourceAdapter,
  projectId: string | null,
  selectedHost: string | null | undefined,
) {
  if (!projectId) {
    throw new Error("No workspace identity was supplied. Use BB preview.");
  }
  const project = await adapter.project(projectId);
  if (project.id !== projectId) {
    throw new Error("The requested project does not match.");
  }
  const candidates = project.sources.filter((source) =>
    selectedHost ? source.hostId === selectedHost : source.isDefault,
  );
  if (candidates.length !== 1) {
    throw new Error("The workspace root is missing or ambiguous. Use BB preview.");
  }
  return { hostId: candidates[0].hostId, root: candidates[0].path };
};

const resolveSource = async function resolveSource(adapter: SourceAdapter, target: ReaderTarget) {
  const { kind, threadId, experimental_hostId: selectedHost } = target.source;
  let { environmentId, projectId } = target.source;
  if (threadId) {
    const thread = await adapter.thread(threadId);
    if (
      thread.id !== threadId ||
      (projectId && projectId !== thread.projectId) ||
      (environmentId && environmentId !== thread.environmentId)
    ) {
      throw new Error("The requested thread and source identities do not match.");
    }
    environmentId ??= thread.environmentId;
    projectId ??= thread.projectId;
  }
  if (kind === "thread-storage") {
    if (!threadId) {
      throw new Error("No thread identity was supplied for thread storage. Use BB preview.");
    }
    const storage = await adapter.storageLocation(threadId);
    if (selectedHost && selectedHost !== storage.hostId) {
      throw new Error("The requested host does not match the thread storage host.");
    }
    return { hostId: storage.hostId, root: storage.storageRootPath };
  }
  if (environmentId) {
    return resolveEnvironmentRoot(adapter, target, environmentId, projectId, selectedHost);
  }
  if (kind === "host") {
    if (threadId || projectId) {
      throw new Error(
        "This host source has no environment to verify its thread or project identity.",
      );
    }
    if (!selectedHost) {
      throw new Error("No explicit host identity was supplied. Use BB preview.");
    }
    // No permitted host root exists in the opener contract. Use only this file's directory.
    return { hostId: selectedHost, root: hostPaths(target.path).dirname(target.path) };
  }
  return resolveProjectRoot(adapter, projectId, selectedHost);
};

const documentLocation = async function documentLocation(
  adapter: SourceAdapter,
  target: ReaderTarget,
): Promise<DocumentLocation> {
  if (!validDocumentPath(target)) {
    throw new Error("Unsupported Markdown file path. Use BB preview.");
  }
  const { hostId, root, ...identity } = await resolveSource(adapter, target);
  const paths = hostPaths(root);
  if (!hostId || !paths.isAbsolute(root)) {
    throw new Error("The source has no explicit host or absolute root.");
  }
  const rootPath =
    target.source.kind === "host"
      ? await adapter.resolveHostRoot({ hostId, rootPath: paths.normalize(root) })
      : paths.normalize(root);
  if (!paths.isAbsolute(rootPath)) {
    throw new Error("The resolved source root must be absolute.");
  }
  // Resolve the directory only. The SDK still checks the file and any file symlink.
  const documentPath =
    target.source.kind === "host"
      ? paths.join(rootPath, paths.basename(target.path))
      : paths.resolve(rootPath, ...target.path.split("/"));
  const relative = paths.relative(rootPath, documentPath);
  if (relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
    throw new Error("The document is outside the source root.");
  }
  return { documentPath, hostId, rootPath, target, ...identity };
};
const readAt = async function readAt(adapter: SourceAdapter, target: ReaderTarget) {
  const location = await documentLocation(adapter, target);
  const { hostId, rootPath, documentPath } = location;
  return { file: await adapter.read({ hostId, path: documentPath, rootPath }), location };
};
const isMissingFile = function isMissingFile(cause: unknown) {
  return (cause as { status?: unknown } | null)?.status === 404;
};
const storageTarget = function storageTarget(target: ReaderTarget): ReaderTarget | null {
  if (target.source.kind !== "workspace" || !target.source.threadId) {
    return null;
  }
  return { ...target, source: { ...target.source, kind: "thread-storage" } };
};
const findByName = async function findByName(
  adapter: SourceAdapter,
  target: ReaderTarget,
  cause: unknown,
) {
  if (target.source.kind === "host" || target.path.includes("/")) {
    throw cause;
  }
  const { hostId, rootPath } = await documentLocation(adapter, target);
  const matches = await adapter
    .findByName({ hostId, name: target.path, rootPath })
    .catch((): string[] => []);
  if (matches.length === 0 || matches.includes(target.path)) {
    throw cause;
  }
  if (matches.length > 1) {
    throw new Error(
      `${target.path} is not at the source root. Matching files: ${matches.join(", ")}`,
    );
  }
  return await readAt(adapter, { ...target, path: matches[0] });
};
const readFromSources = async function readFromSources(
  adapter: SourceAdapter,
  target: ReaderTarget,
) {
  try {
    return await readAt(adapter, target);
  } catch (error) {
    const storage = isMissingFile(error) ? storageTarget(target) : null;
    const fromStorage = storage && (await readAt(adapter, storage).catch(() => null));
    if (fromStorage) {
      return fromStorage;
    }
    return await findByName(adapter, target, error);
  }
};

export const createSourceReader = function createSourceReader(
  adapter: SourceAdapter,
): SourceReader {
  return {
    async destinations(input) {
      const { target, requests } = destinationsInputSchema.parse(input);
      let location: DocumentLocation;
      try {
        location = await documentLocation(adapter, target);
      } catch {
        return {
          destinations: requests.map(() => ({
            kind: "rejected",
            reason: "The document source is unavailable. Refresh to retry.",
          })),
          identity: null,
        };
      }
      const { hostId, rootPath, documentPath } = location;
      return {
        destinations: await resolveDestinations(location, requests, adapter.imageUrl),
        identity: { documentPath, hostId, rootPath },
      };
    },
    async read(input) {
      const parsed = targetSchema.safeParse(input);
      if (!parsed.success) {
        return {
          kind: "unsupported",
          message: "Invalid file source. Open this file in BB preview.",
        };
      }
      if (!validDocumentPath(parsed.data)) {
        return { kind: "unsupported", message: "Unsupported Markdown file path. Use BB preview." };
      }
      try {
        // The SDK enforces root confinement, including symlinks, on this explicit host.
        // It has no stat or max-byte read option. Oversized content can reach this server.
        const { location, file } = await readFromSources(adapter, parsed.data);
        const { target, hostId, rootPath, documentPath } = location;
        const paths = hostPaths(rootPath);
        if (file.sizeBytes > MAX_DOCUMENT_BYTES) {
          return {
            kind: "unsupported",
            message: "This file exceeds the 1 MiB reader limit. Use BB preview.",
          };
        }
        if (Buffer.byteLength(file.content, "utf-8") > MAX_DOCUMENT_BYTES) {
          return {
            kind: "unsupported",
            message: "This file exceeds the 1 MiB reader limit. Use BB preview.",
          };
        }
        if (
          // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
          file.contentEncoding !== "utf8" ||
          Buffer.from(file.content, "utf-8").toString("utf-8") !== file.content
        ) {
          return {
            kind: "unsupported",
            message: "This file is not valid UTF-8 text. Use BB preview.",
          };
        }
        if (hasNonTextControlCharacter(file.content)) {
          return {
            kind: "unsupported",
            message: "This file contains non-text control characters. Use BB preview.",
          };
        }
        Object.freeze(target.source);
        Object.freeze(target);
        return {
          kind: "ready",
          snapshot: Object.freeze({
            documentDirectory: paths.dirname(documentPath),
            documentPath,
            hostId,
            rootPath,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            target,
            text: file.content,
          }),
        };
      } catch (error) {
        return {
          kind: "error",
          message:
            error instanceof Error
              ? error.message.slice(0, 1024)
              : "Could not read this file. Use BB preview.",
        };
      }
    },
  };
};
