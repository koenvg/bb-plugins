import { z } from "zod";
import { branchCommitSchema, changedFileSchema } from "./core/changes";

const notApplicable = z.object({
  message: z.string(),
  outcome: z.literal("not_applicable"),
  reason: z.literal("non_git_environment"),
});
const unavailable = z.object({
  failure: z.object({ code: z.string(), message: z.string(), workspacePath: z.string() }),
  outcome: z.literal("unavailable"),
});

export const gitStatusSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      branch: z.object({ currentBranch: z.string().nullable(), defaultBranch: z.string() }),
      checkout: z.discriminatedUnion("kind", [
        z.object({
          branchName: z.string(),
          headSha: z.string().nullable(),
          kind: z.literal("branch"),
        }),
        z.object({ headSha: z.string().nullable(), kind: z.literal("detached") }),
        z.object({ kind: z.literal("unborn") }),
        z.object({ kind: z.literal("unknown") }),
      ]),
      mergeBase: z.object({ commits: z.array(branchCommitSchema) }).nullable(),
    }),
  }),
  notApplicable,
  unavailable,
]);
export type GitStatus = z.infer<typeof gitStatusSchema>;

export const gitBranchesSchema = z.object({ remoteBranches: z.array(z.string()) });

const patchSchema = z.object({ patch: z.string(), path: z.string(), truncated: z.boolean() });
const { status: changeStatus, ...fileShape } = changedFileSchema.shape;
export const gitFilesSchema = z.discriminatedUnion("outcome", [
  z.object({
    files: z.array(
      z.object({
        ...fileShape,
        changeKind: changeStatus.exclude(["untracked"]),
        origin: z.enum(["tracked", "untracked"]),
        revision: z.string().min(1),
      }),
    ),
    initialPatches: z.array(patchSchema),
    mergeBaseRef: z.string().nullable(),
    outcome: z.literal("available"),
    shortstat: z.string(),
    truncated: z.boolean(),
  }),
  notApplicable,
  unavailable,
]);
export type GitFiles = z.infer<typeof gitFilesSchema>;

export const gitPatchesSchema = z.record(
  z.string(),
  z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("available"), patch: patchSchema }),
    notApplicable,
    unavailable,
  ]),
);
export type GitPatches = z.infer<typeof gitPatchesSchema>;

export const gitFileSideSchema = z.discriminatedUnion("outcome", [
  z.object({
    file: z.object({
      content: z.string(),
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The bb--git wire contract uses the literal "utf8".
      contentEncoding: z.enum(["base64", "utf8"]),
      mimeType: z.string().optional(),
      path: z.string(),
      sizeBytes: z.number().int().nonnegative(),
    }),
    outcome: z.literal("available"),
  }),
  z.object({
    code: z.enum(["ENOENT", "invalid_path", "file_too_large"]),
    message: z.string(),
    outcome: z.literal("unavailable"),
  }),
]);
export type GitFileSide = z.infer<typeof gitFileSideSchema>;
