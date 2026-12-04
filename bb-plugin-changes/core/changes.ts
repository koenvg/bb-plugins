import { z } from "zod";

export const diffTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }).strict(),
  z.object({ kind: z.literal("uncommitted") }).strict(),
  z
    .object({ kind: z.literal("branch_committed"), mergeBaseBranch: z.string().min(1).optional() })
    .strict(),
  z.object({ kind: z.literal("commit"), sha: z.string().min(1) }).strict(),
]);
export type DiffTarget = z.infer<typeof diffTargetSchema>;
export const diffQuerySchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("uncommitted") }).strict(),
  z
    .object({ mergeBaseBranch: z.string().min(1), target: z.enum(["all", "branch_committed"]) })
    .strict(),
  z.object({ sha: z.string().min(1), target: z.literal("commit") }).strict(),
]);
export type DiffQuery = z.infer<typeof diffQuerySchema>;
export const changedFileSchema = z.object({
  additions: z.number(),
  binary: z.boolean(),
  deletions: z.number(),
  loadMode: z.enum(["auto", "on_demand", "too_large"]),
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.enum([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "type_changed",
    "untracked",
  ]),
});
export type ChangedFile = z.infer<typeof changedFileSchema>;
export const branchCommitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
});
export type BranchCommit = z.infer<typeof branchCommitSchema>;
export const changesBasisSchema = z.object({
  environmentId: z.string().min(1),
  headSha: z.string(),
  mergeBaseRef: z.string().nullable(),
  target: diffTargetSchema,
});
export type ChangesBasis = z.infer<typeof changesBasisSchema>;
export const changesResultSchema = z.discriminatedUnion("kind", [
  z.object({
    commits: z.array(branchCommitSchema),
    environmentId: z.string().min(1),
    files: z.array(changedFileSchema),
    imageBasis: changesBasisSchema.nullable().default(null),
    kind: z.literal("ok"),
    patches: z.record(z.string(), z.string()),
    query: diffQuerySchema,
    viewedTarget: diffTargetSchema.optional(),
  }),
  z.object({ kind: z.literal("no_git") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type ChangesResult = z.infer<typeof changesResultSchema>;
export const patchesResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), patches: z.record(z.string(), z.string()) }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type PatchesResult = z.infer<typeof patchesResultSchema>;
export const sendFeedbackResultSchema = z.discriminatedUnion("kind", [
  z.object({ delivery: z.enum(["sent", "queued"]), kind: z.literal("sent") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);
export type SendFeedbackResult = z.infer<typeof sendFeedbackResultSchema>;
export const diffQuery = function diffQuery(target: DiffTarget, baseBranch: string): DiffQuery {
  if (target.kind === "uncommitted") {
    return { target: target.kind };
  }
  if (target.kind === "commit") {
    return { sha: target.sha, target: target.kind };
  }
  if (target.kind === "all") {
    return { mergeBaseBranch: baseBranch, target: target.kind };
  }
  return { mergeBaseBranch: target.mergeBaseBranch ?? baseBranch, target: target.kind };
};
export const targetKey = function targetKey(target: DiffTarget): string {
  if (target.kind === "branch_committed" && target.mergeBaseBranch !== undefined) {
    return `branch_committed:${encodeURIComponent(target.mergeBaseBranch)}`;
  }
  return target.kind === "commit" ? `commit:${target.sha}` : target.kind;
};
export type PatchTarget =
  | {
      type: "uncommitted";
    }
  | {
      type: "all" | "branch_committed";
      mergeBaseBranch: string;
    }
  | {
      type: "commit";
      sha: string;
    };
export const patchTarget = function patchTarget(query: DiffQuery): PatchTarget {
  if (query.target === "uncommitted") {
    return { type: "uncommitted" };
  }
  if (query.target === "commit") {
    return { sha: query.sha, type: "commit" };
  }
  return { mergeBaseBranch: query.mergeBaseBranch, type: query.target };
};
export const messageOf = function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
};
