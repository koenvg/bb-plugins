import { createHash } from "node:crypto";
import { z } from "zod";
import { usageRecordSchema } from "../collection/usage-record.js";

const scalar = z
  .string()
  .min(1)
  .max(256)
  // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
  .regex(/^[^\u0000-\u001F\u007F]+$/u);
export const importedHeaderSchema = z.object({
  cwd: z
    .string()
    .min(1)
    .max(4096)
    // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
    .regex(/^\/[^\u0000-\u001F\u007F]*$/u),
  id: scalar,
  parentSession: z
    .string()
    .min(1)
    .max(4096)
    // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
    .regex(/^\/[^\u0000-\u001F\u007F]*$/u)
    .optional(),
  type: z.literal("session"),
  version: z.literal(3),
});
export const parseLine = function parseLine(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
};
export const entryIdentity = function entryIdentity(value: unknown) {
  return z.object({ id: scalar, parentId: scalar.nullable(), type: scalar }).safeParse(value);
};
export const importedUsage = function importedUsage(
  value: unknown,
  sessionId: string,
  workspace: string,
  providerSessionKey: string | null,
) {
  const v = value as {
    type?: string;
    id?: string;
    message?: {
      role?: string;
      provider?: string;
      model?: string;
      timestamp?: number;
      usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        reasoning?: number;
        totalTokens?: number;
        cost?: {
          total?: number;
        };
      };
    };
  };
  if (
    v.type !== "message" ||
    v.message?.role !== "assistant" ||
    v.message.provider !== "openai-codex"
  ) {
    return { kind: "ignored" as const };
  }
  const m = v.message;
  const { usage: u, timestamp } = m;
  if (
    !u ||
    timestamp === undefined ||
    !Number.isFinite(timestamp) ||
    Math.abs(timestamp) > 8.64e15
  ) {
    return { kind: "invalid" as const };
  }
  const h = createHash("sha256")
    .update(JSON.stringify(["bb-import-v1", sessionId, v.id]))
    .digest("hex");
  const eventId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const cost = u.cost?.total;
  const result = usageRecordSchema.safeParse({
    cacheReadTokens: u.cacheRead,
    cacheWriteTokens: u.cacheWrite,
    capturedCost:
      typeof cost === "number" && Number.isFinite(cost) && cost > 0 && cost <= 1e9 ? cost : null,
    claimedThreadId: null,
    eventId,
    inputTokens: u.input,
    model: m.model,
    occurredAt: new Date(timestamp).toISOString(),
    outputTokens: u.output,
    provenance: "imported",
    provider: "openai-codex",
    providerSessionKey,
    reasoningTokens: u.reasoning ?? 0,
    sessionId,
    totalTokens: u.totalTokens,
    version: 1,
    workspace,
  });
  return result.success
    ? { kind: "usage" as const, record: result.data }
    : { kind: "invalid" as const };
};
