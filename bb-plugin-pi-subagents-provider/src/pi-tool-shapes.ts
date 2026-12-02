import { homedir } from "node:os";
import path2 from "node:path";
import { z } from "zod";
import { bashArgsSchema, toOptionalString } from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type { DeltaItemShape } from "@get-bb/plugin-sdk-runtime/provider-bridge";

const { isAbsolute, join, resolve } = path2;

export const PI_COMMAND_TOOL_NAMES = new Set(["bash"]);
const PI_FILE_CHANGE_TOOL_NAMES = new Set(["edit", "write"]);
const PI_IMAGE_READ_PATH_PATTERN = /\.(?:png|jpe?g|gif|webp|bmp)$/iu;
const PI_UNICODE_SPACE_PATTERN = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z\d+.-]*:\/\//u;

const piReadArgsSchema = z.object({
  path: z.string().refine((path) => path.trim().length > 0),
});

const piImageContentBlockSchema = z.object({
  data: z.string().trim().min(1),
  mimeType: z.string().regex(/^image\/[^\s/]+$/u),
  type: z.literal("image"),
});

const piToolResultContentSchema = z.object({
  content: z.array(z.unknown()),
});

export const hasPiImageContent = function hasPiImageContent(result: unknown): boolean {
  const parsed = piToolResultContentSchema.safeParse(result);
  return (
    parsed.success &&
    parsed.data.content.some((block) => piImageContentBlockSchema.safeParse(block).success)
  );
};

const piFileEditArgsSchema = z
  .object({
    content: z.string().optional(),
    edits: z.unknown().optional(),
    newText: z.string().optional(),
    oldText: z.string().optional(),
    path: z.string().optional(),
  })
  .passthrough();

const piFileEditBatchSchema = z.array(
  z.object({
    newText: z.string(),
    oldText: z.string(),
  }),
);

export const classifyPiToolUse = function classifyPiToolUse(
  toolName: string,
  args: unknown,
  sessionCwd: string | undefined,
): DeltaItemShape {
  if (PI_COMMAND_TOOL_NAMES.has(toolName)) {
    const parsed = bashArgsSchema.safeParse(args);
    const command = parsed.success ? toOptionalString(parsed.data.command) : undefined;
    const cwd =
      (parsed.success ? toOptionalString(parsed.data.cwd) : undefined) ??
      toOptionalString(sessionCwd);
    if (!command || !cwd) {
      return { args, tool: toolName, type: "tool" };
    }
    return { command, cwd, type: "command" };
  }

  if (PI_FILE_CHANGE_TOOL_NAMES.has(toolName)) {
    const parsed = piFileEditArgsSchema.safeParse(args);
    if (!parsed.success) {
      return { args, tool: toolName, type: "tool" };
    }
    if (!parsed.data.path) {
      return { args: parsed.data, tool: toolName, type: "tool" };
    }
    const { path } = parsed.data;
    const parsedEdits = piFileEditBatchSchema.safeParse(parsed.data.edits);
    if (parsedEdits.success && parsedEdits.data.length > 0) {
      return {
        changes: parsedEdits.data.map((edit) => ({
          kind: "update",
          newText: edit.newText,
          oldText: edit.oldText,
          path,
        })),
        type: "fileChange",
      };
    }

    const newText = parsed.data.newText ?? parsed.data.content;
    return {
      changes: [
        {
          kind: toolName === "edit" || parsed.data.oldText !== undefined ? "update" : "add",
          path,
          ...(parsed.data.oldText === undefined ? {} : { oldText: parsed.data.oldText }),
          ...(newText === undefined ? {} : { newText }),
        },
      ],
      type: "fileChange",
    };
  }

  return { args, tool: toolName, type: "tool" };
};

export const resolvePiImageReadPath = function resolvePiImageReadPath(
  toolName: string,
  args: unknown,
  sessionCwd: string | undefined,
): string | null {
  if (toolName !== "read") {
    return null;
  }
  const parsed = piReadArgsSchema.safeParse(args);
  if (!parsed.success) {
    return null;
  }
  let path = parsed.data.path.replace(PI_UNICODE_SPACE_PATTERN, " ");
  if (path.startsWith("@")) {
    path = path.slice(1);
  }
  if (path === "~" || path.startsWith("~/")) {
    path = join(homedir(), path.slice(2));
  }
  if (URL_SCHEME_PATTERN.test(path)) {
    return null;
  }
  let absolutePath: string | null = null;
  if (isAbsolute(path)) {
    absolutePath = resolve(path);
  } else if (sessionCwd !== undefined && isAbsolute(sessionCwd)) {
    absolutePath = resolve(sessionCwd, path);
  }
  return absolutePath !== null && PI_IMAGE_READ_PATH_PATTERN.test(absolutePath)
    ? absolutePath
    : null;
};

export const classifyPiToolResultFallback = function classifyPiToolResultFallback(
  toolName: string,
): DeltaItemShape {
  if (PI_FILE_CHANGE_TOOL_NAMES.has(toolName)) {
    return { changes: [], type: "fileChange" };
  }
  return { tool: toolName, type: "tool" };
};
