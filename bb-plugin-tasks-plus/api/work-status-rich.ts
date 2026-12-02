import { z } from "zod";
import { prChecksSchema, prReviewersSchema } from "../shared/contract.js";
import type { TaskWorkStatus } from "../shared/contract.js";
import { ageRichDetails } from "../shared/work-status-freshness.js";
import { canonicalPrIdentity } from "./work-status-pr-identity.js";
import { normalizeConditions } from "./work-status-conditions.js";

type WorkPr = TaskWorkStatus["pullRequests"]["items"][number];
export type RichReason = NonNullable<WorkPr["detailsReason"]>;
export interface RichObservation {
  reason?: RichReason;
  identity?: {
    url: string;
    number: number;
    state: "open" | "draft" | "merged" | "closed";
  };
  time?: number;
  rich?: NonNullable<WorkPr["rich"]>;
  // Queue interpretation belongs to BBP-7. Evidence stays local, not arbitrary RPC data.
  queueEvidence?: unknown;
}
const identitySchema = z
  .object({
    number: z.number().int().positive(),
    state: z.enum(["open", "draft", "merged", "closed"]),
    url: z.string(),
  })
  .strict();
const timeSchema = z.string().datetime({ offset: true });
const producerSchema = z.object({
  blockers: z.array(z.string()).max(100),
  checks: prChecksSchema,
  error: z.string().nullable(),
  mergeQueue: z.unknown().optional(),
  pr: identitySchema,
  reviewers: prReviewersSchema,
  updatedAt: timeSchema,
  version: z.literal(1),
});

/** Validate the producer's version-1 packet, retaining unorderable evidence, too. */
export const normalizeRichMetadata = function normalizeRichMetadata(
  metadata: unknown,
): RichObservation {
  const packet =
    metadata && typeof metadata === "object" && "prSummary" in metadata
      ? metadata.prSummary
      : undefined;
  if (packet === undefined || packet === null) {
    return { reason: "metadata_absent" };
  }
  if (typeof packet !== "object") {
    return { reason: "invalid_metadata" };
  }
  const fields = packet as Record<string, unknown>;
  const identity = identitySchema.safeParse(fields.pr);
  const url = identity.success
    ? canonicalPrIdentity(identity.data.url, identity.data.number)
    : null;
  const time = timeSchema.safeParse(fields.updatedAt);
  const evidence: RichObservation = {
    ...(identity.success && url ? { identity: { ...identity.data, url } } : {}),
    ...(time.success ? { time: Date.parse(time.data) } : {}),
  };
  // The producer guarantees <4096 bytes. Bound unknown queue/blocker evidence as well.
  try {
    if (new TextEncoder().encode(JSON.stringify(packet)).byteLength >= 4096) {
      return { ...evidence, reason: "invalid_metadata" };
    }
  } catch {
    return { ...evidence, reason: "invalid_metadata" };
  }
  if (fields.version !== 1) {
    return { ...evidence, reason: "unsupported_version" };
  }
  const parsed = producerSchema.safeParse(packet);
  if (!parsed.success || !url) {
    return { ...evidence, reason: "invalid_metadata" };
  }
  const value = parsed.data;
  const { reason: conditionReason, ...normalized } = normalizeConditions(fields, value);
  const reason: RichReason | undefined = value.error === null ? conditionReason : "refresh_error";
  return {
    ...evidence,
    queueEvidence: value.mergeQueue,
    reason,
    rich: {
      checks: value.checks,
      refreshedAt: value.updatedAt,
      reviewers: value.reviewers,
      ...normalized,
    },
  };
};

const fingerprintQueueEvidence = function fingerprintQueueEvidence(
  evidence: unknown,
): string | undefined {
  return JSON.stringify(evidence, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const fields = value as Record<string, unknown>;
    const keys = Object.keys(fields).toSorted();
    return Object.fromEntries(keys.map((key) => [key, fields[key]]));
  });
};

const selectRichObservation = function selectRichObservation(
  pr: WorkPr,
  observations: readonly RichObservation[],
): { ok: true; candidate: RichObservation } | { ok: false; reason: RichReason } {
  if (pr.state === "unknown") {
    return { ok: false, reason: "conflict" };
  }
  const matching = observations.filter((o) => o.identity?.url === pr.url);
  if (!matching.length) {
    return { ok: false, reason: observations[0]?.reason ?? "metadata_absent" };
  }
  const undated = matching.find((o) => o.time === undefined);
  if (undated) {
    return {
      ok: false,
      reason: matching.length > 1 ? "conflict" : (undated.reason ?? "invalid_metadata"),
    };
  }
  const newest = Math.max(...matching.map((o) => o.time ?? -Infinity));
  const current = matching.filter((o) => o.time === newest);
  const fingerprints = new Set(
    current.map((o) =>
      JSON.stringify({
        queue: fingerprintQueueEvidence(o.queueEvidence),
        reason: o.reason,
        rich: o.rich && {
          ...o.rich,
          queue: o.rich.queue && { ...o.rich.queue, reported: undefined },
        },
        state: o.identity?.state,
      }),
    ),
  );
  if (fingerprints.size !== 1) {
    return { ok: false, reason: "conflict" };
  }
  const [candidate] = current;
  if (!candidate) {
    return { ok: false, reason: "conflict" };
  }
  return { candidate, ok: true };
};

export const richDetails = function richDetails(
  pr: WorkPr,
  observations: readonly RichObservation[],
  now: number,
  association: "verified" | "uncertain",
): WorkPr {
  const unavailable = (reason: RichReason): WorkPr => ({
    ...pr,
    details: "unavailable",
    detailsReason: reason,
  });
  const selected = selectRichObservation(pr, observations);
  if (!selected.ok) {
    return unavailable(selected.reason);
  }
  const { candidate } = selected;
  if (!candidate.rich) {
    return unavailable(candidate.reason ?? "invalid_metadata");
  }
  if (candidate.identity?.state !== pr.state) {
    return unavailable("lifecycle_mismatch");
  }
  const partialRead = observations.find(
    (o) => !o.identity && o.reason && !["metadata_absent", "identity_mismatch"].includes(o.reason),
  );
  // Metadata may retain a former PR identity when the current host lookup fails.
  // Terminal fallback is historical evidence; only Open can certify current Ready.
  const associationReason =
    pr.state === "open" && association === "uncertain" ? "association_unavailable" : undefined;
  const reason = candidate.reason ?? partialRead?.reason ?? associationReason;
  let details: "available" | "incomplete" | "unavailable" = "available";
  if (candidate.reason === "refresh_error") {
    details = "unavailable";
  } else if (reason) {
    details = "incomplete";
  }
  return ageRichDetails(
    {
      ...pr,
      details,
      ...(reason ? { detailsReason: reason } : {}),
      rich:
        associationReason && candidate.rich.readiness === "ready"
          ? { ...candidate.rich, readiness: "unknown" }
          : candidate.rich,
    },
    now,
  );
};
