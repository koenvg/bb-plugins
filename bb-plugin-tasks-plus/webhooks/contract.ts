import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { ULID_PATTERN } from "../shared/contract";

export const WEBHOOKS_CHANGED = "webhooks:changed";
export const WEBHOOK_NAME_MAX_LENGTH = 80;

export const endpointId = z.string().regex(/^wh_[a-f0-9]{32}$/u);
export const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }).strict(),
  z.object({ kind: z.literal("tracker"), projectId: z.string().regex(ULID_PATTERN) }).strict(),
]);
const endpointSummary = z.object({
  hasAuthorization: z.boolean(),
  id: endpointId,
  name: z.string().optional(),
  scope: scopeSchema,
});
const tracker = z.object({ id: z.string(), name: z.string(), prefix: z.string() });
const settingsState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("blocked") }),
  z.object({
    endpoints: z.array(endpointSummary),
    state: z.literal("healthy"),
    trackers: z.array(tracker),
  }),
]);
const deliveryOutcome = z.union([
  z.object({ attempts: z.number(), code: z.enum(["delivered", "http_error"]), status: z.number() }),
  z.object({
    attempts: z.number(),
    code: z.enum(["network_error", "timeout", "queue_full", "expired", "disposed"]),
  }),
]);
const actionFailure = z.object({
  code: z.enum([
    "invalid_input",
    "invalid_name",
    "invalid_stored",
    "storage_error",
    "limit",
    "not_found",
    "disposed",
    "tracker_not_found",
  ]),
  ok: z.literal(false),
});
const endpointChange = z.discriminatedUnion("ok", [
  z.object({ endpoint: endpointSummary, ok: z.literal(true) }),
  actionFailure,
]);
const testResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), outcome: deliveryOutcome }),
  actionFailure,
]);
export const addInput = z.object({
  authorization: z.string().optional(),
  name: z.unknown().optional(),
  scope: scopeSchema,
  url: z.string(),
});
export const byId = z.object({ id: endpointId });
export const renameInput = byId.extend({ name: z.unknown() }).strict();

export type WebhookScope = z.infer<typeof scopeSchema>;
export type DeliveryOutcome = z.infer<typeof deliveryOutcome>;
export type EndpointSummary = z.infer<typeof endpointSummary>;
export type WebhookSettings = z.infer<typeof settingsState>;
export type WebhookActionError = z.infer<typeof actionFailure>["code"];
export type Tracker = z.infer<typeof tracker>;

export const webhookRpcContract = defineRpcContract({
  addWebhook: { input: z.unknown(), output: endpointChange },
  deleteWebhook: { input: z.unknown(), output: endpointChange },
  listWebhooks: { input: z.null(), output: settingsState },
  renameWebhook: { input: z.unknown(), output: endpointChange },
  testWebhook: { input: z.unknown(), output: testResult },
});
