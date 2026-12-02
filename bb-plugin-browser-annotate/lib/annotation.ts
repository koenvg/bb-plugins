import { z } from "zod";

export const CHANGED_CHANNEL = "annotations:changed";
export const MENTION_PROVIDER_ID = "annotation";
export const MAX_COMMENT_LENGTH = 4000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const sizeSchema = z.number().finite().nonnegative();

export const rectSchema = z.object({
  height: sizeSchema,
  width: sizeSchema,
  x: z.number().finite(),
  y: z.number().finite(),
});
export const viewportSchema = z.object({
  height: z.number().positive(),
  width: z.number().positive(),
});
export const commentSchema = z
  .string()
  .max(MAX_COMMENT_LENGTH)
  .refine((comment) => comment.trim().length > 0, "A comment cannot be blank.");
export const kindSchema = z.string().regex(/^(?:region|[a-z][a-z0-9-]{0,31})$/u);

export type Rect = z.infer<typeof rectSchema>;
export type Viewport = z.infer<typeof viewportSchema>;

export const annotationSchema = z.object({
  comment: z.string(),
  id: z.string(),
  isFixed: z.boolean(),
  kind: z.string(),
  number: z.number().int(),
  rect: rectSchema,
  threadId: z.string(),
  url: z.string(),
  urlKey: z.string(),
  viewport: viewportSchema,
});
export type Annotation = z.infer<typeof annotationSchema>;

export const createInputSchema = z.object({
  comment: commentSchema,
  imageBase64: z.string().min(1).max(MAX_IMAGE_BASE64_LENGTH),
  isFixed: z.boolean(),
  kind: kindSchema,
  number: z.number().int().positive(),
  rect: rectSchema,
  threadId: idSchema,
  url: z.string().min(1).max(8192),
  viewport: viewportSchema,
});
export type CreateInput = z.infer<typeof createInputSchema>;

export const threadScopedIdSchema = z.object({ id: idSchema, threadId: idSchema });

export const pillLabel = function pillLabel(
  annotation: Pick<Annotation, "number" | "kind">,
): string {
  return `${annotation.number} · ${annotation.kind}`;
};

export const urlKey = function urlKey(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
};
