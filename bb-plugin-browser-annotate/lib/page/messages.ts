import { z } from "zod";
import { commentSchema, kindSchema, rectSchema, viewportSchema } from "../annotation";
import { clipRect } from "../geometry";

const idSchema = z.string().min(1).max(128);

const pageMessageSchema = z.discriminatedUnion("type", [
  z.object({
    comment: commentSchema,
    isFixed: z.boolean(),
    kind: kindSchema,
    rect: rectSchema,
    scroll: z.object({ x: z.number().finite(), y: z.number().finite() }),
    type: z.literal("save"),
    url: z.string().min(1).max(8192),
    viewport: viewportSchema,
  }),
  z.object({ comment: commentSchema, id: idSchema, type: z.literal("update") }),
  z.object({ id: idSchema, type: z.literal("delete") }),
  z.object({ on: z.boolean(), type: z.literal("mode") }),
]);

export type PageMessage = z.infer<typeof pageMessageSchema>;
export type SaveMessage = Extract<PageMessage, { type: "save" }>;

export const parsePageMessage = function parsePageMessage(data: unknown): PageMessage | null {
  const parsed = pageMessageSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const message = parsed.data;
  if (message.type !== "save") {
    return message;
  }
  const rect = clipRect(message.rect, message.viewport);
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  return { ...message, rect };
};
