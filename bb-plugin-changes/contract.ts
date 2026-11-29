import { videoResultSchema } from "./core/video-content";
import {
  imagePathSchema,
  imageShaSchema,
  imageResultSchema,
  imageSideSchema,
} from "./core/image-content";
import { MAX_CONTEXT_BYTES, textContextResultSchema } from "./core/text-context";
import {
  changedFileSchema,
  changesBasisSchema,
  changesResultSchema,
  diffQuerySchema,
  diffTargetSchema,
  patchesResultSchema,
  sendFeedbackResultSchema,
} from "./core/changes";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  getViewedResultSchema,
  updateViewedResultSchema,
  viewedMarksSchema,
} from "./core/viewed-files";

export const workspaceVideoRequestSchema = z
  .object({
    path: imagePathSchema,
    revision: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("working-tree") }),
      z.object({ firstParent: z.boolean(), kind: z.literal("commit"), sha: imageShaSchema }),
    ]),
    root: z.string().min(1),
  })
  .strict();
export const hostContract = defineRpcContract({
  readVideo: { input: workspaceVideoRequestSchema, output: videoResultSchema },
});

export const rpcContract = defineRpcContract({
  getChanges: {
    input: z.object({ target: diffTargetSchema, threadId: z.string().min(1) }).strict(),
    output: changesResultSchema,
  },
  getImage: {
    input: z
      .object({
        basis: changesBasisSchema,
        file: changedFileSchema,
        side: imageSideSchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: imageResultSchema,
  },
  getPatches: {
    input: z
      .object({
        paths: z.array(z.string()).min(1),
        query: diffQuerySchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: patchesResultSchema,
  },
  getTextContext: {
    input: z
      .object({
        basis: changesBasisSchema,
        file: changedFileSchema
          .extend({ path: imagePathSchema, previousPath: imagePathSchema.nullable() })
          .strict(),
        patch: z
          .string()
          .max(MAX_CONTEXT_BYTES)
          .refine((patch) => new TextEncoder().encode(patch).length <= MAX_CONTEXT_BYTES),
        threadId: z.string().min(1),
      })
      .strict(),
    output: textContextResultSchema,
  },
  getVideo: {
    input: z
      .object({
        basis: changesBasisSchema,
        file: changedFileSchema,
        side: imageSideSchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: videoResultSchema,
  },
  getViewed: {
    input: z.object({ target: diffTargetSchema, threadId: z.string().min(1) }).strict(),
    output: getViewedResultSchema,
  },
  sendFeedback: {
    input: z.object({ text: z.string().regex(/\S/), threadId: z.string().min(1) }).strict(),
    output: sendFeedbackResultSchema,
  },
  updateViewed: {
    input: z
      .object({
        remove: z.array(z.string()),
        set: viewedMarksSchema,
        target: diffTargetSchema,
        threadId: z.string().min(1),
      })
      .strict(),
    output: updateViewedResultSchema,
  },
});
