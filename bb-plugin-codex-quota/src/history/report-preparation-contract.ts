import { z } from "zod";
import { historyRequestSchema } from "./history-contract.js";
import { attributionViewSchema } from "./identity/identity-contract.js";

const reason = z.enum([
  "no-selection",
  "foreign-host",
  "selection-changed",
  "host-offline",
  "unsupported",
  "not-configured",
  "storage-unavailable",
  "storage-incompatible",
  "discovery-unavailable",
  "identity-unavailable",
]);
export const preparationRequestSchema = historyRequestSchema.extend({ refresh: z.boolean() });
export type PreparationRequest = z.infer<typeof preparationRequestSchema>;
export const preparationSchema = z.discriminatedUnion("state", [
  z
    .object({ progress: z.string().min(1).max(256), state: z.enum(["pending", "settled"]) })
    .strict(),
  z.object({ progress: z.literal(""), reason, state: z.literal("unavailable") }).strict(),
]);
export type Preparation = z.infer<typeof preparationSchema>;
export const preparationUnavailable = (why: z.infer<typeof reason>): Preparation => ({
  progress: "",
  reason: why,
  state: "unavailable",
});
export const hostPreparationSchema = z.discriminatedUnion("state", [
  z
    .object({
      attribution: attributionViewSchema,
      ingestionPending: z.boolean(),
      progress: z.string().max(128),
      state: z.literal("available"),
    })
    .strict(),
  z.object({ reason, state: z.literal("unavailable") }).strict(),
]);
