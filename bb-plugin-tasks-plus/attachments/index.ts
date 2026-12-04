import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path2 from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Attachment, TasksStore } from "../db";
import {
  attachmentDownloadUrl,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_PREVIEW_BYTES,
  isMarkdownPreviewEligible,
  hasBinaryTextControls,
} from "../shared/attachments";
import { errorMessage } from "../shared/errors";
import { AttachmentCleanupError } from "./cleanup-error";
import { PreviewReadError } from "./preview-read-error";
import type { PreviewErrorCode } from "./preview-read-error";
import { AttachmentRequestError } from "./request-error";

const { dirname, join, resolve, sep } = path2;

const INLINE_RASTER_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

const RASTER_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const UPLOAD_PATH = "/attachments/upload";
const DOWNLOAD_PATH = "/attachments/download";
const DELETE_PATH = "/attachments/delete";
const PREVIEW_ERROR_STATUS = {
  failed: 500,
  "invalid-request": 400,
  missing: 404,
  "too-large": 413,
  unsupported: 415,
} as const satisfies Record<PreviewErrorCode, number>;
const MIME_PATTERN =
  /^(?:application|audio|font|image|message|model|multipart|text|video)\/[!#$&^_.+\-A-Za-z0-9]+$/u;
const storeRoots = new WeakMap<TasksStore, string>();

interface AttachmentOwner {
  taskId: string;
}

type SaveAttachmentFromBytesOptions = AttachmentOwner & {
  fileName: string;
  mime?: string;
};

interface DatabaseListRow {
  name: string;
  file: string;
}

type PluginHttpContext = Parameters<Parameters<BbPluginApi["http"]["route"]>[2]>[0];

export class AttachmentReferencedError extends Error {
  readonly attachment: Attachment;
  constructor(attachment: Attachment) {
    super(
      `Attachment "${attachment.fileName}" is used in the task description. Remove it from the description before deleting the attachment.`,
    );
    this.attachment = attachment;
    this.name = "AttachmentReferencedError";
  }
}

const escapeRegExp = function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
};

const removeAttachmentDescriptionReferences = function removeAttachmentDescriptionReferences(
  markdown: string,
  attachmentId: string,
): string {
  const url = escapeRegExp(attachmentDownloadUrl(attachmentId));
  return markdown.replaceAll(new RegExp(`!\\[[^\\]]*\\]\\(${url}\\)`, "gu"), "");
};

const pluginDataDirectory = function pluginDataDirectory(bb: BbPluginApi): string {
  const main = bb.storage
    .database()
    .prepare<[], DatabaseListRow>("PRAGMA database_list")
    .all()
    .find((database) => database.name === "main");
  if (!main?.file) {
    throw new Error("Tasks attachment storage requires a file-backed database");
  }
  return dirname(main.file);
};

const requireStoreRoot = function requireStoreRoot(store: TasksStore): string {
  const root = storeRoots.get(store);
  if (!root) {
    throw new Error("Tasks attachment helpers require registerAttachments(bb, store) first");
  }
  return root;
};

const pathInside = function pathInside(root: string, blobPath: string): string {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(absoluteRoot, blobPath);
  if (absolutePath !== absoluteRoot && !absolutePath.startsWith(`${absoluteRoot}${sep}`)) {
    throw new Error("Attachment blob path escapes the plugin data directory");
  }
  return absolutePath;
};

export const removeAttachmentBlobs = async function removeAttachmentBlobs(
  bb: BbPluginApi,
  store: TasksStore,
  attachments: readonly Pick<Attachment, "id" | "blobPath">[],
): Promise<void> {
  if (attachments.length === 0) {
    return;
  }
  const root = requireStoreRoot(store);
  const removals = await Promise.allSettled(
    attachments.map(async (attachment) => {
      const absolutePath = pathInside(root, attachment.blobPath);
      await rm(dirname(absolutePath), { force: true, recursive: true });
    }),
  );
  const failures = removals.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      return [];
    }
    const attachment = attachments[index];
    const message = errorMessage(result.reason);
    bb.log.warn(`failed to remove attachment blob ${attachment?.id ?? "unknown"}: ${message}`);
    return [result.reason];
  });
  if (failures.length > 0) {
    throw new AggregateError(failures, "Failed to remove attachment blobs");
  }
};

const BIDI_CONTROL_PATTERN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const UNSAFE_FILENAME_PUNCTUATION = new Set('<>:"/\\|?*');

const replaceUnsafeFileNameChars = function replaceUnsafeFileNameChars(value: string): string {
  let result = "";
  for (const character of value) {
    const code = character.codePointAt(0);
    const isControl = code !== undefined && (code <= 0x1f || code === 0x7f);
    result += isControl || UNSAFE_FILENAME_PUNCTUATION.has(character) ? "_" : character;
  }
  return result;
};

const encodeExtValue = function encodeExtValue(value: string): string {
  let encoded = "";
  for (const byte of Buffer.from(value, "utf-8")) {
    const char = String.fromCodePoint(byte);
    encoded += /[A-Za-z0-9!#$&+\-.^_`|~]/u.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
};

const buildContentDisposition = function buildContentDisposition(
  disposition: "inline" | "attachment",
  fileName: string,
): string {
  const visibleName = fileName.replaceAll(BIDI_CONTROL_PATTERN, "_");
  const asciiFallback = visibleName
    .replaceAll(/[^\u0020-\u007E]/gu, (character) => "-".repeat(character.length))
    .replaceAll(/["\\]/gu, "_");
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeExtValue(visibleName)}`;
};

const sanitizeFileName = function sanitizeFileName(fileName: string): string {
  const baseName = fileName.normalize("NFC").replaceAll("\\", "/").split("/").at(-1)?.trim();
  let sanitized = replaceUnsafeFileNameChars(baseName ?? "")
    .replace(BIDI_CONTROL_PATTERN, "_")
    .replace(/^\.+/u, "")
    .trim();
  while (Buffer.byteLength(sanitized, "utf-8") > 180) {
    sanitized = sanitized.slice(0, -1);
  }
  if (!sanitized || sanitized === "." || sanitized === "..") {
    return "attachment";
  }
  return sanitized;
};

const normalizeMime = function normalizeMime(mime: string): string {
  const normalized = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!MIME_PATTERN.test(normalized)) {
    throw new AttachmentRequestError(400, "mime must be a valid MIME type");
  }
  return normalized;
};

const isInlineRasterMime = function isInlineRasterMime(mime: string): boolean {
  return INLINE_RASTER_MIMES.has(mime.split(";", 1)[0]?.trim().toLowerCase() ?? "");
};

const bytesMatch = function bytesMatch(
  bytes: Uint8Array,
  offset: number,
  expected: readonly number[],
): boolean {
  return expected.every((value, index) => bytes[offset + index] === value);
};

const sniffRasterMime = function sniffRasterMime(bytes: Uint8Array): string | undefined {
  if (bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (bytesMatch(bytes, 0, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (
    bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    bytesMatch(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return "image/webp";
  }
  if (
    bytesMatch(bytes, 4, [0x66, 0x74, 0x79, 0x70]) &&
    (bytesMatch(bytes, 8, [0x61, 0x76, 0x69, 0x66]) ||
      bytesMatch(bytes, 8, [0x61, 0x76, 0x69, 0x73]))
  ) {
    return "image/avif";
  }
  return undefined;
};

const inferMimeFromBytes = function inferMimeFromBytes(
  bytes: Uint8Array,
  fileName: string,
): string {
  const sniffed = sniffRasterMime(bytes.subarray(0, 12));
  if (sniffed) {
    return sniffed;
  }
  const extension = fileName.toLowerCase().match(/\.[^.]+$/u)?.[0];
  return (extension && RASTER_MIME_BY_EXTENSION[extension]) ?? "application/octet-stream";
};

const normalizeOwner = function normalizeOwner(taskId: string | null | undefined): AttachmentOwner {
  const normalizedTaskId = taskId?.trim();
  if (!normalizedTaskId) {
    throw new AttachmentRequestError(400, "taskId is required");
  }
  return { taskId: normalizedTaskId };
};

const rejectLegacyOwner = function rejectLegacyOwner(context: PluginHttpContext): void {
  if ("commentId" in context.req.query() || context.req.header("x-comment-id") !== undefined) {
    throw new AttachmentRequestError(400, "comment ownership is unavailable");
  }
};

const attachmentParameters = function attachmentParameters(context: PluginHttpContext): {
  owner: AttachmentOwner;
  fileName: string;
  mime: string;
} {
  rejectLegacyOwner(context);
  const query = context.req.query();
  const owner = normalizeOwner(query.taskId ?? context.req.header("x-task-id"));
  const requestedFileName = query.fileName ?? context.req.header("x-file-name") ?? "";
  if (!requestedFileName.trim()) {
    throw new AttachmentRequestError(400, "fileName is required");
  }
  const requestedMime =
    query.mime ?? context.req.header("x-mime-type") ?? context.req.header("content-type") ?? "";
  return {
    fileName: sanitizeFileName(requestedFileName),
    mime: normalizeMime(requestedMime),
    owner,
  };
};

const readRequestBody = async function readRequestBody(request: Request): Promise<Uint8Array> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AttachmentRequestError(413, "attachment exceeds the 25 MB limit");
  }
  if (!request.body) {
    return new Uint8Array();
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  try {
    const runStep = async () => {
      const { done, value } = await reader.read();
      if (done) {
        return { kind: "break" } as const;
      }
      size += value.byteLength;
      if (size > MAX_ATTACHMENT_SIZE_BYTES) {
        await reader.cancel();
        throw new AttachmentRequestError(413, "attachment exceeds the 25 MB limit");
      }
      chunks.push(value);
    };
    for await (const stepResult of (async function* readChunks() {
      while (true) {
        yield runStep();
      }
    })()) {
      if (stepResult?.kind === "break") {
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

const persistAttachment = async function persistAttachment(
  store: TasksStore,
  owner: AttachmentOwner,
  fileName: string,
  mime: string,
  sizeBytes: number,
  writeBlob: (path: string) => Promise<void>,
): Promise<Attachment> {
  if (sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AttachmentRequestError(413, "attachment exceeds the 25 MB limit");
  }
  const safeFileName = sanitizeFileName(fileName);
  const safeMime = normalizeMime(mime);
  const attachment = store.createAttachment({
    ...owner,
    blobPath: join("blobs", "pending", safeFileName),
    fileName: safeFileName,
    isImage: isInlineRasterMime(safeMime),
    mime: safeMime,
    sizeBytes,
  });
  const blobPath = join("blobs", attachment.id, safeFileName);
  const absolutePath = pathInside(requireStoreRoot(store), blobPath);

  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeBlob(absolutePath);
    return store.updateAttachment(attachment.id, {
      blobPath,
    });
  } catch (error) {
    store.deleteAttachment(attachment.id);
    await rm(dirname(absolutePath), { force: true, recursive: true });
    throw error;
  }
};

export const saveAttachmentFromBytes = function saveAttachmentFromBytes(
  store: TasksStore,
  bytes: Uint8Array,
  options: SaveAttachmentFromBytesOptions,
): Promise<Attachment> {
  return Promise.try(() =>
    persistAttachment(
      store,
      normalizeOwner(options.taskId),
      options.fileName,
      options.mime ?? inferMimeFromBytes(bytes, options.fileName),
      bytes.byteLength,
      (destinationPath) => writeFile(destinationPath, bytes),
    ),
  );
};

export const readAttachmentContent = async function readAttachmentContent(
  store: TasksStore,
  attachmentId: string,
): Promise<{ attachment: Attachment; content: Buffer }> {
  const attachment = store.getAttachment(attachmentId);
  if (!attachment) {
    throw new Error(`Attachment not found: ${attachmentId}`);
  }
  const sourcePath = pathInside(requireStoreRoot(store), attachment.blobPath);
  return { attachment, content: await readFile(sourcePath) };
};

const errorResponse = function errorResponse(context: PluginHttpContext, error: unknown): Response {
  if (error instanceof AttachmentRequestError) {
    return context.json({ error: error.message }, error.status);
  }
  if (error instanceof AttachmentReferencedError) {
    return context.json({ error: error.message }, 409);
  }
  if (error instanceof AttachmentCleanupError) {
    return context.json({ error: error.message }, 500);
  }
  throw error;
};

export const publishAttachmentChanged = function publishAttachmentChanged(
  bb: BbPluginApi,
  store: TasksStore,
  attachment: Attachment,
): void {
  const { taskId } = attachment;
  const task = taskId ? store.getTask(taskId) : undefined;
  if (!task) {
    bb.log.warn(`failed to publish attachment change ${attachment.id}`);
    return;
  }
  bb.realtime.publish("tasks:changed", {
    projectId: task.projectId,
    resource: "attachments",
    taskId: task.id,
  });
};

export const deleteAttachmentById = async function deleteAttachmentById(
  bb: BbPluginApi,
  store: TasksStore,
  attachmentId: string,
  options: {
    removeBlobs?: typeof removeAttachmentBlobs;
    removeDescriptionReferences?: boolean;
  } = {},
): Promise<Attachment | null> {
  const attachment = store.getAttachment(attachmentId);
  if (!attachment) {
    return null;
  }

  const { taskId } = attachment;
  const ownerTask = taskId ? store.getTask(taskId) : undefined;
  let nextDescription: string | undefined;
  if (ownerTask?.description.includes(attachmentDownloadUrl(attachment.id))) {
    if (!options.removeDescriptionReferences) {
      throw new AttachmentReferencedError(attachment);
    }
    nextDescription = removeAttachmentDescriptionReferences(ownerTask.description, attachment.id);
    if (nextDescription === ownerTask.description) {
      throw new AttachmentReferencedError(attachment);
    }
  }

  try {
    await (options.removeBlobs ?? removeAttachmentBlobs)(bb, store, [attachment]);
  } catch (error) {
    throw new AttachmentCleanupError(attachment, error);
  }
  if (ownerTask && nextDescription !== undefined) {
    store.updateTask(ownerTask.id, { description: nextDescription });
  }
  if (!store.deleteAttachment(attachment.id)) {
    return null;
  }
  publishAttachmentChanged(bb, store, attachment);
  return attachment;
};

const readPreview = async function readPreview(root: string, attachment: Attachment) {
  const handle = await open(pathInside(root, attachment.blobPath), "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new PreviewReadError("unsupported");
    }
    if (before.size > MAX_ATTACHMENT_PREVIEW_BYTES) {
      throw new PreviewReadError("too-large");
    }
    const bytes = Buffer.alloc(MAX_ATTACHMENT_PREVIEW_BYTES + 1);
    let size = 0;
    {
      const runStep = async () => {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
        if (bytesRead === 0) {
          return { kind: "break" } as const;
        }
        size += bytesRead;
      };
      for await (const stepResult of (async function* readPreviewChunks() {
        while (size < bytes.length) {
          yield runStep();
        }
      })()) {
        if (stepResult?.kind === "break") {
          break;
        }
      }
    }
    const after = await handle.stat();
    if (size > MAX_ATTACHMENT_PREVIEW_BYTES || after.size > MAX_ATTACHMENT_PREVIEW_BYTES) {
      throw new PreviewReadError("too-large");
    }
    if (before.size !== after.size || size !== after.size) {
      throw new PreviewReadError("failed");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, size),
      );
    } catch {
      throw new PreviewReadError("unsupported");
    }
    if (hasBinaryTextControls(text)) {
      throw new PreviewReadError("unsupported");
    }
    return Object.freeze({
      attachmentId: attachment.id,
      byteSize: size,
      fileName: attachment.fileName,
      text,
    });
  } finally {
    await handle.close();
  }
};

export const registerAttachments = function registerAttachments(
  bb: BbPluginApi,
  store: TasksStore,
  options: {
    removeBlobs?: typeof removeAttachmentBlobs;
  } = {},
): void {
  const root = pluginDataDirectory(bb);
  storeRoots.set(store, root);

  bb.http.route(
    "POST",
    UPLOAD_PATH,
    async (context) => {
      try {
        const parameters = attachmentParameters(context);
        const body = await readRequestBody(context.req.raw);
        const attachment = await persistAttachment(
          store,
          parameters.owner,
          parameters.fileName,
          parameters.mime,
          body.byteLength,
          (destinationPath) => writeFile(destinationPath, body),
        );
        publishAttachmentChanged(bb, store, attachment);
        return context.json(
          {
            attachmentId: attachment.id,
            url: attachmentDownloadUrl(attachment.id),
          },
          201,
        );
      } catch (error) {
        return errorResponse(context, error);
      }
    },
    { auth: "token" },
  );

  bb.http.route(
    "GET",
    "/attachments/preview",
    async (context) => {
      try {
        const query = new URL(context.req.raw.url).searchParams;
        const ids = query.getAll("attachmentId");
        const [id] = ids;
        if (
          ids.length !== 1 ||
          !id ||
          !/^[A-Za-z0-9_-]{1,128}$/u.test(id) ||
          [...query.keys()].some((key) => key !== "attachmentId")
        ) {
          throw new PreviewReadError("invalid-request");
        }
        const attachment = store.getAttachment(id);
        if (!attachment) {
          throw new PreviewReadError("missing");
        }
        if (!isMarkdownPreviewEligible(attachment)) {
          throw new PreviewReadError("unsupported");
        }
        return context.json(await readPreview(root, attachment));
      } catch (error) {
        let code: PreviewErrorCode = "failed";
        if (error instanceof PreviewReadError) {
          ({ code } = error);
        } else if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          code = "missing";
        }
        return context.json({ error: { code } }, PREVIEW_ERROR_STATUS[code]);
      }
    },
    { auth: "local" },
  );

  bb.http.route("GET", DOWNLOAD_PATH, async (context) => {
    try {
      rejectLegacyOwner(context);
    } catch (error) {
      return errorResponse(context, error);
    }
    const attachmentId = context.req.query("attachmentId")?.trim();
    const attachment = attachmentId ? store.getAttachment(attachmentId) : undefined;
    if (!attachment) {
      return context.json({ error: "attachment not found" }, 404);
    }

    const absolutePath = pathInside(root, attachment.blobPath);
    try {
      await stat(absolutePath);
    } catch {
      return context.json({ error: "attachment not found" }, 404);
    }
    const disposition = isInlineRasterMime(attachment.mime) ? "inline" : "attachment";
    return new Response(new Uint8Array(await readFile(absolutePath)), {
      headers: {
        "Content-Disposition": buildContentDisposition(disposition, attachment.fileName),
        "Content-Length": String(attachment.sizeBytes),
        "Content-Type": attachment.mime,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  bb.http.route("DELETE", DELETE_PATH, async (context) => {
    const attachmentId = context.req.query("attachmentId")?.trim();
    try {
      rejectLegacyOwner(context);
      const attachment = attachmentId
        ? await deleteAttachmentById(bb, store, attachmentId, {
            removeBlobs: options.removeBlobs,
            removeDescriptionReferences:
              context.req.query("removeDescriptionReferences") === "true",
          })
        : null;
      if (!attachment) {
        return context.json({ error: "attachment not found" }, 404);
      }
      return context.json({ deleted: true });
    } catch (error) {
      return errorResponse(context, error);
    }
  });
};
