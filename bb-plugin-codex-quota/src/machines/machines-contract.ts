import { z } from "zod";
import { dashboardQuotaViewSchema, quotaViewSchema } from "../quota/contract.js";
import { PROVIDER_ORDER, quotaProviderSchema } from "../quota/provider.js";
import { activityViewSchema } from "../activity/activity-contract.js";
import {
  calendarQuerySchema,
  calendarReportSchema,
} from "../history/calendar/calendar-contract.js";
import { preparationSchema } from "../history/report-preparation-contract.js";

export const MAX_MACHINES = 128;
export const machineSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(256),
    status: z.enum(["connected", "disconnected", "unknown"]),
  })
  .strict();
export type Machine = z.infer<typeof machineSchema>;
export { accountObservationInput, accountObservationSchema } from "../quota/contract.js";
export const accountsRequestSchema = z
  .object({ includeActivity: z.boolean(), refresh: z.boolean() })
  .strict();
export const antigravityAccountsRequestSchema = z.object({ refresh: z.boolean() }).strict();
const accountSchema = z.strictObject({
  activity: activityViewSchema,
  identity: z.enum(["verified", "unknown"]),
  key: z.string().min(1).max(256),
  machines: z.array(z.string().min(1).max(128)).max(MAX_MACHINES),
  quota: quotaViewSchema,
});
export const legacyAccountsSchema = z.strictObject({
  accounts: z.array(accountSchema).max(MAX_MACHINES),
  machines: z.array(machineSchema).max(MAX_MACHINES),
  truncated: z.boolean(),
});
export const accountsSchema = legacyAccountsSchema.extend({
  accounts: z
    .array(
      accountSchema.extend({
        identity: z.enum(["verified", "local", "unknown"]),
        provider: quotaProviderSchema.default("codex"),
        quota: dashboardQuotaViewSchema,
      }),
    )
    .max(MAX_MACHINES * PROVIDER_ORDER.length),
});
export type MachineAccounts = z.infer<typeof accountsSchema>;
export const reportsRequestSchema = z
  .object({
    prepare: z.boolean(),
    query: calendarQuerySchema,
    refresh: z.boolean(),
  })
  .strict();
export const reportsSchema = z
  .object({
    cache: z.enum(["saved", "unavailable"]),
    machines: z
      .array(
        z
          .object({
            cached: z.boolean(),
            machine: machineSchema,
            preparation: preparationSchema,
            report: calendarReportSchema,
          })
          .strict(),
      )
      .max(MAX_MACHINES),
    truncated: z.boolean(),
  })
  .strict();
export type MachineReports = z.infer<typeof reportsSchema>;
