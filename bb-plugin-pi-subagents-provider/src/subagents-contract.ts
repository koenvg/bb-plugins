import { z } from "zod";

export const VIEW_KIND = "pi-subagents-view";
export const PLUGIN_ID = "pi-subagents-provider";
export const VIEW_EXTENSION_KIND = `${PLUGIN_ID}/${VIEW_KIND}` as const;
export const VIEW_BYTES = 65_536;
export const LEGACY_VIEW_BYTES = 256 * 1024;
const count = z.number().int().nonnegative().max(8_640_000_000_000_000);
export const captureSchema = z.object({
  attemptedAt: count.optional(),
  capturedAt: count,
  finalOutput: z.string().max(8000).optional(),
  messages: z
    .array(
      z.object({
        isError: z.boolean().optional(),
        kind: z.enum(["text", "toolCall", "toolResult"]),
        name: z.string().min(1).max(160).optional(),
        role: z.string().max(80),
        text: z.string().max(1000),
        textTruncated: z.boolean().optional(),
      }),
    )
    .max(20)
    .optional(),
  reason: z.string().max(500).optional(),
  resolvedModel: z
    .object({
      capturedAt: count,
      model: z.string().min(1).max(256),
      provider: z.string().min(1).max(160),
    })
    .optional(),
  status: z.enum([
    "captured",
    "pending",
    "not-captured",
    "unavailable",
    "unsupported",
    "timeout",
    "stale",
  ]),
  task: z.string().max(2000).optional(),
  truncated: z.object({ finalOutput: z.boolean(), messages: count, task: z.boolean() }).optional(),
});
export type Capture = z.infer<typeof captureSchema>;
export const rowSchema = z.object({
  activity: z.string().max(384).optional(),
  capture: captureSchema.optional(),
  durationMs: count.optional(),
  endedAt: count.optional(),
  generation: count,
  id: z.string().min(1).max(1800),
  incomplete: z.boolean(),
  index: count.optional(),
  kind: z.enum(["subagent", "workflow", "step", "host-step"]),
  label: z.string().max(160),
  observedAt: count,
  parentId: z.string().max(1800).optional(),
  runId: z.string().min(1).max(160),
  sessionId: z.string().min(1).max(4096),
  source: z.enum(["background", "foreground"]),
  startedAt: count.optional(),
  state: z.enum([
    "queued",
    "running",
    "complete",
    "failed",
    "partial",
    "paused",
    "stopped",
    "rejected",
    "unknown",
    "detached",
  ]),
});
export type ViewRow = z.infer<typeof rowSchema>;
export const viewSchema = z.object({
  availability: z.enum(["available", "unavailable", "unsupported"]),
  kind: z.literal(VIEW_KIND),
  omitted: count,
  reason: z.string().max(500),
  rows: z.array(rowSchema).max(128),
  updatedAt: count,
  version: z.literal(1),
});
export type ViewState = z.infer<typeof viewSchema>;
/** Browser-safe validation before recursive schema parsing. Unknown fields are bounded too. */
export const boundedValue = function boundedValue(value: unknown, bytes: number): boolean {
  try {
    const pending: { value: unknown; depth: number }[] = [{ depth: 0, value }];
    let nodes = 0;
    while (pending.length) {
      const item = pending.pop();
      if (!item) {
        break;
      }
      nodes += 1;
      if (nodes > 8192 || item.depth > 20) {
        return false;
      }
      if (item.value && typeof item.value === "object") {
        for (const child of Object.values(item.value)) {
          pending.push({ depth: item.depth + 1, value: child });
        }
      }
    }
    return new TextEncoder().encode(JSON.stringify(value)).length <= bytes;
  } catch {
    return false;
  }
};
export const parseViewState = function parseViewState(value: unknown): ViewState | undefined {
  if (!boundedValue(value, LEGACY_VIEW_BYTES)) {
    return;
  }
  const parsed = viewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
