import { z } from "zod";
import type { ChangedFile, ChangesBasis } from "./changes";
import { imagePath, imagePathSchema, imageShaSchema } from "./image-content";
export const MAX_CONTEXT_BYTES = 1024 * 1024;
export const MAX_CONTEXT_LINES = 20000;
export type Snapshot = Readonly<{
  threadId: string;
  basis: ChangesBasis;
  generation: number;
  file: ChangedFile;
  patch: string;
}>;
const presentRevisionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("commit"),
      path: imagePathSchema,
      sha: imageShaSchema,
      side: z.enum(["old", "new"]),
    })
    .strict(),
  z.object({ kind: z.literal("working_tree"), path: imagePathSchema }).strict(),
]);
const revisionSchema = z.union([
  z.object({ kind: z.literal("absent") }).strict(),
  presentRevisionSchema,
]);
export type TextRevision = z.infer<typeof revisionSchema>;
export interface TextRevisionPair {
  old: TextRevision;
  new: TextRevision;
}
const textSideSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("absent") }).strict(),
  z
    .object({
      contents: z.string().max(MAX_CONTEXT_BYTES),
      kind: z.literal("text"),
      revision: presentRevisionSchema,
      sizeBytes: z.number().int().min(0).max(MAX_CONTEXT_BYTES),
    })
    .strict(),
]);
export type TextSide = z.infer<typeof textSideSchema>;
export const textContextResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), new: textSideSchema, old: textSideSchema }).strict(),
  z
    .object({
      code: z.enum(["read", "stale", "unsupported", "too_large"]),
      kind: z.literal("error"),
      message: z.string(),
    })
    .strict(),
]);
export type TextContextResult = z.infer<typeof textContextResultSchema>;
export type ContextFailure = Extract<
  TextContextResult,
  {
    kind: "error";
  }
>;
export class ContextError extends Error {
  override name = "ContextError";
  readonly code: ContextFailure["code"];
  constructor(code: ContextFailure["code"], message: string) {
    super(message);
    this.code = code;
  }
}
export const contextFailure = function contextFailure(error: unknown): ContextFailure {
  return error instanceof ContextError
    ? { code: error.code, kind: "error", message: error.message }
    : { code: "read", kind: "error", message: "Could not load context. Retry." };
};
const mismatch: () => never = function mismatch(): never {
  throw new ContextError("stale", "Context does not match this diff. Refresh changes.");
};
const validateContextFile = function validateContextFile(file: ChangedFile): void {
  if (file.binary || file.loadMode === "too_large" || file.status === "type_changed") {
    throw new ContextError("unsupported", "Context is unavailable for this file.");
  }
  for (const path of [file.path, ...(file.previousPath === null ? [] : [file.previousPath])]) {
    if (!imagePathSchema.safeParse(path).success) {
      throw new ContextError("unsupported", "Context requires a safe relative file path.");
    }
    if (/[^!-~]|["\\]/u.test(path)) {
      throw new ContextError("unsupported", "Context is unavailable for quoted file paths.");
    }
  }
  if (["renamed", "copied"].includes(file.status) !== (file.previousPath !== null)) {
    mismatch();
  }
};
export const textRevisions = function textRevisions(
  basis: ChangesBasis,
  file: ChangedFile,
): TextRevisionPair {
  validateContextFile(file);
  const revision = (side: "before" | "after"): TextRevision => {
    const path = imagePath(file, side);
    if (path === null) {
      return { kind: "absent" };
    }
    const { target } = basis;
    if (side === "after" && (target.kind === "all" || target.kind === "uncommitted")) {
      return { kind: "working_tree", path };
    }
    let sha;
    if (target.kind === "commit") {
      ({ sha } = target);
    } else if (side === "before" && target.kind !== "uncommitted") {
      sha = basis.mergeBaseRef;
    } else {
      sha = basis.headSha;
    }
    const revisionSha = imageShaSchema.safeParse(sha);
    if (!revisionSha.success) {
      throw new ContextError("stale", "Context revision unavailable. Refresh changes.");
    }
    return {
      kind: "commit",
      path,
      sha: revisionSha.data,
      side: target.kind === "commit" && side === "before" ? "old" : "new",
    };
  };
  const old = revision("before");
  return { new: revision("after"), old };
};
const splitLines = function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
};
export const validateText = function validateText(contents: string, sizeBytes: number): void {
  const bytes = new TextEncoder().encode(contents);
  if (
    bytes.length > MAX_CONTEXT_BYTES ||
    sizeBytes > MAX_CONTEXT_BYTES ||
    splitLines(contents).length > MAX_CONTEXT_LINES
  ) {
    throw new ContextError("too_large", "Context exceeds the 1 MiB or 20,000 line limit.");
  }
  if (
    !Number.isInteger(sizeBytes) ||
    bytes.length !== sizeBytes ||
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== contents ||
    contents.includes("\0")
  ) {
    throw new ContextError("unsupported", "Context is not valid UTF-8 text.");
  }
};
const validateHeaderRow = function validateHeaderRow(
  row: string,
  {
    oldPath,
    path,
    added,
    deleted,
    status,
    oldHeader,
    newHeader,
  }: {
    oldPath: string;
    path: string;
    added: boolean;
    deleted: boolean;
    status: ChangedFile["status"];
    oldHeader: string;
    newHeader: string;
  },
): void {
  if (row === oldHeader || row === newHeader) {
    return;
  }
  if (/^index [a-f\d]+\.\.[a-f\d]+(?: 100(?:644|755))?$/u.test(row)) {
    return;
  }
  if (/^new file mode 100(?:644|755)$/u.test(row) && added) {
    return;
  }
  if (/^deleted file mode 100(?:644|755)$/u.test(row) && deleted) {
    return;
  }
  if (/^(?:old|new) mode 100(?:644|755)$/u.test(row) && !added && !deleted) {
    return;
  }
  if (/^similarity index (?:100|\d{1,2})%$/u.test(row) && ["renamed", "copied"].includes(status)) {
    return;
  }
  if (
    row === `${status === "copied" ? "copy" : "rename"} from ${oldPath}` &&
    ["renamed", "copied"].includes(status)
  ) {
    return;
  }
  if (
    row === `${status === "copied" ? "copy" : "rename"} to ${path}` &&
    ["renamed", "copied"].includes(status)
  ) {
    return;
  }
  mismatch();
};
const validateHeader = function validateHeader(
  file: ChangedFile,
  rows: string[],
  firstHunk: number,
): void {
  const header = rows.slice(0, firstHunk).map((row) => row.replace(/\n$/u, ""));
  const oldPath = file.previousPath ?? file.path;
  const added = file.status === "added" || file.status === "untracked";
  const deleted = file.status === "deleted";
  const oldHeader = `--- ${added ? "/dev/null" : `a/${oldPath}`}`;
  const newHeader = `+++ ${deleted ? "/dev/null" : `b/${file.path}`}`;
  if (
    header[0] !== `diff --git a/${oldPath} b/${file.path}` ||
    header.filter((row) => row.startsWith("--- ")).join(",") !== oldHeader ||
    header.filter((row) => row.startsWith("+++ ")).join(",") !== newHeader
  ) {
    mismatch();
  }
  for (const row of header.slice(1)) {
    validateHeaderRow(row, {
      added,
      deleted,
      newHeader,
      oldHeader,
      oldPath,
      path: file.path,
      status: file.status,
    });
  }
};
const hunkRange = function hunkRange(
  line: string,
  oldIndex: number,
  newIndex: number,
  oldLength: number,
) {
  const match =
    /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@[^\n]*\n$/u.exec(
      line,
    );
  if (!match) {
    mismatch();
  }
  const oldCount = Number(match[2] ?? 1);
  const newCount = Number(match[4] ?? 1);
  const oldStart = Number(match[1]) - (oldCount === 0 ? 0 : 1);
  const newStart = Number(match[3]) - (newCount === 0 ? 0 : 1);
  if (
    ![oldCount, newCount, oldStart, newStart].every(Number.isSafeInteger) ||
    oldStart < oldIndex ||
    oldStart > oldLength ||
    newStart < newIndex ||
    oldCount + newCount === 0
  ) {
    mismatch();
  }
  return { newCount, newStart, oldCount, oldStart };
};
const applyHunk = function applyHunk(
  rows: string[],
  index: number,
  oldLines: string[],
  newLines: string[],
  oldIndex: number,
  newIndex: number,
  output: string[],
) {
  let usedOld = 0;
  let usedNew = 0;
  while (index < rows.length && !rows[index].startsWith("@@ ")) {
    const row = rows[index];
    index += 1;
    const { 0: sign } = row;
    if (![" ", "-", "+"].includes(sign) || !row.endsWith("\n")) {
      mismatch();
    }
    let text = row.slice(1);
    if (
      rows[index] === "\\ No newline at end of file\n" ||
      rows[index] === "\\ No newline at end of file"
    ) {
      text = text.slice(0, -1);
      index += 1;
    }
    if (sign !== "+") {
      const oldLine = oldLines[oldIndex];
      oldIndex += 1;
      if (oldLine !== text) {
        mismatch();
      }
      usedOld += 1;
    }
    if (sign !== "-") {
      const newLine = newLines[newIndex];
      newIndex += 1;
      if (newLine !== text) {
        mismatch();
      }
      output.push(text);
      usedNew += 1;
    }
  }
  return { index, newIndex, oldIndex, usedNew, usedOld };
};
// Pierre accepts changes outside hunks. Exact application is the revision boundary.
export const validatePatch = function validatePatch(
  file: ChangedFile,
  patch: string,
  oldText: string,
  newText: string,
): void {
  validateContextFile(file);
  if (patch.startsWith('diff --git "')) {
    throw new ContextError("unsupported", "Context is unavailable for quoted file paths.");
  }
  validateText(patch, new TextEncoder().encode(patch).length);
  const rows = splitLines(patch);
  const firstHunk = rows.findIndex((row) => row.startsWith("@@ "));
  if (firstHunk === -1) {
    mismatch();
  }
  validateHeader(file, rows, firstHunk);
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const output: string[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  let i = firstHunk;
  while (i < rows.length) {
    const headerIndex = i;
    i += 1;
    const { oldStart, oldCount, newStart, newCount } = hunkRange(
      rows[headerIndex],
      oldIndex,
      newIndex,
      oldLines.length,
    );
    const gap = oldLines.slice(oldIndex, oldStart);
    if (newIndex + gap.length !== newStart) {
      mismatch();
    }
    output.push(...gap);
    oldIndex = oldStart;
    newIndex = newStart;
    const consumed = applyHunk(rows, i, oldLines, newLines, oldIndex, newIndex, output);
    ({ index: i, oldIndex, newIndex } = consumed);
    const { usedOld, usedNew } = consumed;
    if (usedOld !== oldCount || usedNew !== newCount) {
      mismatch();
    }
  }
  output.push(...oldLines.slice(oldIndex));
  if (output.join("") !== newText) {
    mismatch();
  }
};
export const validateContext = function validateContext(
  snapshot: Snapshot,
  input: unknown,
): {
  old: string;
  new: string;
} {
  const parsed = textContextResultSchema.safeParse(input);
  if (!parsed.success) {
    throw new ContextError("unsupported", "Invalid context response. Refresh changes.");
  }
  if (parsed.data.kind === "error") {
    throw new ContextError(parsed.data.code, parsed.data.message);
  }
  const revisions = textRevisions(snapshot.basis, snapshot.file);
  const contents = (side: "old" | "new") => {
    const value = parsed.data.kind === "ready" ? parsed.data[side] : mismatch();
    const expected = revisions[side];
    if (value.kind === "absent") {
      if (expected.kind !== "absent") {
        mismatch();
      }
      return "";
    }
    if (JSON.stringify(value.revision) !== JSON.stringify(expected)) {
      mismatch();
    }
    validateText(value.contents, value.sizeBytes);
    return value.contents;
  };
  const old = contents("old");
  const pair = { new: contents("new"), old };
  validatePatch(snapshot.file, snapshot.patch, pair.old, pair.new);
  return pair;
};
