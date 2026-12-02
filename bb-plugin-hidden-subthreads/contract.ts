import type { PluginRpcContract } from "@get-bb/plugin-sdk/app";
import { z } from "zod";

export const HIDDEN_SUBTHREADS_TAG = "hidden-subthreads";

export const hiddenChildStatusSchema = z.enum([
  "active",
  "starting",
  "stopping",
  "pending",
  "error",
]);
export type HiddenChildStatus = z.infer<typeof hiddenChildStatusSchema>;

export const hiddenSubthreadEntrySchema = z.object({
  displayTitle: z.string(),
  href: z.string(),
  id: z.string(),
  providerId: z.string(),
  status: hiddenChildStatusSchema,
});
export type HiddenSubthreadEntry = z.infer<typeof hiddenSubthreadEntrySchema>;

export const sidebarRowStatusSchema = z.object({
  icon: z.string(),
  label: z.string(),
  tone: z.literal("running"),
});
export type RunningSidebarRowStatus = z.infer<typeof sidebarRowStatusSchema>;

export const parentHiddenRollupSchema = z.object({
  cardTitle: z.string(),
  entries: z.array(hiddenSubthreadEntrySchema),
  sidebarRowStatus: sidebarRowStatusSchema.nullable(),
});
export type ParentHiddenRollup = z.infer<typeof parentHiddenRollupSchema>;

export const hiddenSubthreadsSnapshotSchema = z.object({
  byParent: z.record(z.string(), parentHiddenRollupSchema),
});
export type HiddenSubthreadsSnapshot = z.infer<typeof hiddenSubthreadsSnapshotSchema>;

export const rpcContract = {
  listHiddenSubthreads: {
    input: z.object({}).strict(),
    output: hiddenSubthreadsSnapshotSchema,
    tags: () => [HIDDEN_SUBTHREADS_TAG],
  },
} as const satisfies PluginRpcContract;
