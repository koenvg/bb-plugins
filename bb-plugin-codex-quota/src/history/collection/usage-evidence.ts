import { createHash } from "node:crypto";
import { usageRecordSchema } from "./usage-record.js";
import type { CompactRow } from "../storage/history-retention.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fields = [
  "version",
  "occurredAt",
  "sessionId",
  "workspace",
  "provider",
  "model",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "totalTokens",
  "capturedCost",
] as const;
const scalarValues = function scalarValues(payload: string) {
  const input = JSON.parse(payload) as Record<string, unknown>;
  const values = Object.fromEntries(fields.map((key) => [key, input[key]]));
  values.occurredAt = new Date(values.occurredAt as string).toISOString();
  return values;
};
const proofs = function proofs(payload: string) {
  const values = scalarValues(payload);
  const { version, ...rest } = values;
  // Versions 2/3 hashed these keys in this order. Keep the proofs comparable
  // to old owners even after their detailed payloads expire.
  const legacyProof = (provenance: string) =>
    hash(
      JSON.stringify(
        Object.fromEntries([
          ["version", version],
          ["provenance", provenance],
          ...Object.entries(rest),
        ]),
      ),
    );
  return {
    d: hash(JSON.stringify(values)),
    i: legacyProof("imported"),
    o: legacyProof("observed"),
    v: 2,
  };
};
export const usageEvidence = function usageEvidence(payload: string) {
  return JSON.stringify(proofs(payload), ["v", "d", "o", "i"]);
};
const evidenceHashes = function evidenceHashes(value: string): string[] {
  if (!value.startsWith("{")) {
    return [value];
  }
  const input = JSON.parse(value) as { v?: number; d?: string; o?: string; i?: string };
  const proof = input.v === 2 ? input : proofs(value);
  const hashes = [proof.d, proof.o, proof.i];
  if (
    !hashes.every((localHash) => typeof localHash === "string") ||
    !hashes.every((localHashValue) => /^[a-f0-9]{64}$/u.test(localHashValue))
  ) {
    throw new Error("History evidence unavailable");
  }
  return hashes;
};
export const sameUsageEvidence = function sameUsageEvidence(left: string, right: string) {
  const known = new Set(evidenceHashes(left));
  return evidenceHashes(right).some((value) => known.has(value));
};
export const usageDigest = function usageDigest(payload: string) {
  const { eventId } = JSON.parse(payload);
  return hash(
    JSON.stringify(
      Object.fromEntries([
        ["eventId", eventId],
        ["d", proofs(payload).d],
      ]),
    ),
  );
};
export const sameCompactUsage = function sameCompactUsage(row: CompactRow, payload: string) {
  if (row.digest === usageDigest(payload)) {
    return true;
  }
  // The original version-2/3 digest includes optional metadata and provenance. Compare
  // incoming scalars with those original fields, without rewriting the stored row.
  const legacy = usageRecordSchema.parse({
    ...JSON.parse(payload),
    claimedThreadId: row.claimed_thread,
    provenance: row.provenance,
    providerSessionKey: row.provider_key,
  });
  return row.digest === hash(JSON.stringify(legacy));
};
