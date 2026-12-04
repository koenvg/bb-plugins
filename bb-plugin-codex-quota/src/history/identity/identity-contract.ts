import { z } from "zod";

const scalar = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
    .regex(/^[^\u0000-\u001F\u007F]+$/u);
export const confirmedRelationshipSchema = z
  .object({
    providerIdentity: scalar(250).regex(/^[^/\\]+$/u),
    sessionId: scalar(256),
    workspace: scalar(16_384).refine((path) => path.startsWith("/")),
  })
  .strict();
export const threadIdSchema = z.string().regex(/^thr_[A-Za-z0-9_-]{1,124}$/u);
export const identityRowSchema = z
  .object({
    // Host-neutral unknown or resolved ownership. Neither can bind a thread.
    ownershipUnknown: z.boolean().optional(),
    provider: z.enum(["pi", "codex-native"]).optional(),
    providerIdentity: scalar(250)
      .regex(/^[^/\\]+$/u)
      .nullable(),
    state: z.enum(["available", "archived", "deleted"]),
    threadId: threadIdSchema,
    title: scalar(256).nullable(),
  })
  .strict();
// Internal server-to-host batch. Nothing here comes from browser request fields.
export const identityBatchSchema = z
  .object({
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    hostId: scalar(128),
    offset: z.number().int().nonnegative(),
    rows: z.array(identityRowSchema).max(100),
    total: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type IdentityBatch = z.infer<typeof identityBatchSchema>;
export const attributionViewSchema = z
  .object({
    backlog: z.boolean(),
    discovery: z.enum(["unknown", "partial", "complete"]),
    grades: z
      .array(
        z
          .object({
            events: z.number().int().nonnegative(),
            grade: z.enum(["exact-thread", "workspace-only", "ambiguous", "unattributed"]),
            totalTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          })
          .strict(),
      )
      .max(4),
    threads: z
      .array(
        z
          .object({
            events: z.number().int().nonnegative(),
            label: scalar(400),
            state: z.enum(["available", "archived", "deleted", "missing"]),
            threadId: threadIdSchema,
            totalTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          })
          .strict(),
      )
      .max(50),
    truncated: z.boolean(),
  })
  .strict();
export type AttributionView = z.infer<typeof attributionViewSchema>;
