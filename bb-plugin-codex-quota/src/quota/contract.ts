import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { creditBalancePattern } from "./quota.js";

import {
  maintenanceCommandSchema,
  repairResultSchema,
} from "../history/collector-maintenance-contract.js";
import { historyReadinessSchema, collectorCommandSchema } from "../history/history-contract.js";
import { activityViewSchema } from "../activity/activity-contract.js";
import { hostPreparationSchema } from "../history/report-preparation-contract.js";
import { identityBatchSchema } from "../history/identity/identity-contract.js";
import { importCommandSchema, importViewSchema } from "../history/import/import-contract.js";
import {
  calendarQuerySchema,
  calendarReportSchema,
} from "../history/calendar/calendar-contract.js";

const windowSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]{0,47}_window$/u),
    name: z.string().min(1).max(48),
    remainingPercent: z.number().finite().min(0).max(100),
    resetAt: z.string().datetime().nullable(),
  })
  .strict();

export const quotaSnapshotSchema = z
  .object({
    additional: z
      .array(
        z
          .object({ name: z.string().min(1).max(48), windows: z.array(windowSchema).max(32) })
          .strict(),
      )
      .max(17),
    bankedResets: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    bindingRemainingPercent: z.number().finite().min(0).max(100).nullable(),
    bindingWindowId: z.string().max(56).nullable(),
    general: z.array(windowSchema).max(32),
    observedAt: z.string().datetime(),
    plan: z.enum(["free", "plus", "pro", "team", "business", "enterprise", "edu"]).nullable(),
  })
  .strict();

const dashboardQuotaSnapshotSchema = quotaSnapshotSchema.extend({
  credits: z
    .discriminatedUnion("kind", [
      z
        .object({ balance: z.string().regex(creditBalancePattern), kind: z.literal("balance") })
        .strict(),
      z.object({ kind: z.literal("unlimited") }).strict(),
    ])
    .optional(),
});

export const quotaViewSchema = z
  .object({
    reason: z.enum([
      "ok",
      "aged",
      "expired",
      "unavailable",
      "identity-changed",
      "identity-unavailable",
      "auth-required",
      "auth-no-token",
      "credential-store-failed",
      "oauth-refresh-failed",
      "auth-derivation-failed",
      "oauth-short-lived",
      "oauth-resolution-failed",
      "auth-runtime-failed",
      "auth-unavailable",
      "auth-expired",
      "auth-check-failed",
      "runtime-unavailable",
      "network",
      "service",
      "unsupported",
      "no-selection",
      "selection-changed",
      "host-offline",
      "foreign-host",
    ]),
    snapshot: quotaSnapshotSchema.nullable(),
    state: z.enum(["fresh", "stale", "unavailable"]),
  })
  .strict()
  .refine((view) =>
    view.state === "unavailable"
      ? view.snapshot === null && view.reason !== "ok"
      : view.snapshot !== null && (view.state !== "fresh" || view.reason === "ok"),
  );
export const dashboardQuotaViewSchema = quotaViewSchema.safeExtend({
  snapshot: dashboardQuotaSnapshotSchema.nullable(),
});
export type QuotaStatus = z.infer<typeof dashboardQuotaViewSchema>;

export const legacyQuotaView = (view: QuotaStatus): z.infer<typeof quotaViewSchema> => {
  if (!view.snapshot) {
    return { ...view, snapshot: null };
  }
  const { credits: _credits, ...snapshot } = view.snapshot;
  return snapshot.general.length || snapshot.additional.length
    ? { ...view, snapshot }
    : { reason: "unsupported", snapshot: null, state: "unavailable" };
};

// Host/server-only account correlation, separate from private token fingerprints.
export const accountObservationInput = z
  .object({
    challenge: z.string().regex(/^[a-f0-9]{64}$/u),
    includeActivity: z.boolean(),
    refresh: z.boolean(),
  })
  .strict();
export const accountObservationSchema = z
  .object({
    activity: activityViewSchema,
    proof: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
    quota: quotaViewSchema,
  })
  .strict();

export const dashboardObservationSchema = accountObservationSchema.extend({
  antigravity: dashboardQuotaViewSchema.optional(),
  quota: dashboardQuotaViewSchema,
});
export const hostContract = defineRpcContract({
  accountObservation: { input: accountObservationInput, output: accountObservationSchema },
  accountObservationV2: { input: accountObservationInput, output: dashboardObservationSchema },
  activity: {
    input: z.object({ refresh: z.boolean().optional() }).strict(),
    output: activityViewSchema,
  },
  antigravityQuota: {
    input: z.object({ refresh: z.boolean().optional() }).strict(),
    output: dashboardQuotaViewSchema,
  },
  calendarReport: { input: calendarQuerySchema, output: calendarReportSchema },
  collectorControl: { input: collectorCommandSchema, output: historyReadinessSchema },
  collectorMaintenance: { input: maintenanceCommandSchema, output: repairResultSchema },
  historicalImport: {
    input: z
      .object({
        command: importCommandSchema,
        hostId: z.string().min(1).max(128),
        knownWorkspaces: z.array(z.string().min(1).max(4096)).max(50),
      })
      .strict(),
    output: importViewSchema,
  },
  historyReadiness: {
    input: z.union([z.null(), z.object({ identities: identityBatchSchema }).strict()]),
    output: historyReadinessSchema,
  },
  ping: { input: z.null(), output: z.object({ reachable: z.boolean() }).strict() },
  quota: { input: z.object({ refresh: z.boolean().optional() }).strict(), output: quotaViewSchema },
  reportPreparation: {
    input: z.object({ identities: identityBatchSchema }).strict(),
    output: hostPreparationSchema,
  },
});
