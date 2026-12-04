import { z } from "zod";
import { shiftDate, validDate, validTimezone } from "./calendar-time.js";
import {
  comparisonMetrics,
  comparisonReasonCodes,
  comparisonReasons,
} from "./calendar-comparison.js";
import { dayModelsSchema, modelTotal } from "./calendar-models.js";
import { dayModelCostsSchema, validModelCosts } from "./calendar-model-costs.js";

export const checkedCount = function checkedCount(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error("Calendar total unavailable");
  }
  return n;
};
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const path = z
  .string()
  .min(1)
  .max(16_384)
  // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted input.
  .regex(/^\/[^\u0000-\u001F\u007F]*$/u);
const thread = z.string().regex(/^thr_[A-Za-z0-9_-]{1,124}$/u);
// Keep parsed field order for existing machine-summary-v1 cache digests.
export const calendarQuerySchema = z
  .object({
    startDate: z.string().refine(validDate),
    timezone: z.string().refine(validTimezone),
  })
  .extend({
    group: z.enum(["workspace", "thread"]),
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("host") }).strict(),
      z.object({ kind: z.literal("workspace"), workspace: path }).strict(),
      z.object({ kind: z.literal("thread"), threadId: thread }).strict(),
    ]),
  })
  .extend({
    comparison: z.boolean().optional(),
    includeUncertain: z.boolean().optional(),
  })
  .strict()
  .refine((q) => q.scope.kind === "host" || q.scope.kind === q.group)
  .refine((q) => !q.includeUncertain || (q.group === "workspace" && !q.comparison));
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;
export const sameCalendarQuery = function sameCalendarQuery(
  a: CalendarQuery,
  b: CalendarQuery,
): boolean {
  if (
    a.startDate !== b.startDate ||
    a.timezone !== b.timezone ||
    a.group !== b.group ||
    a.comparison !== b.comparison ||
    a.includeUncertain !== b.includeUncertain
  ) {
    return false;
  }
  switch (a.scope.kind) {
    case "host": {
      return b.scope.kind === "host";
    }
    case "workspace": {
      return b.scope.kind === "workspace" && a.scope.workspace === b.scope.workspace;
    }
    case "thread": {
      return b.scope.kind === "thread" && a.scope.threadId === b.scope.threadId;
    }
    default: {
      return false;
    }
  }
};
export const calendarCoverageSchema = z
  .object({
    backlog: z.boolean(),
    omissions: count,
    pauses: count,
    recoveryGap: z.boolean(),
    state: z.enum([
      "unavailable",
      "incomplete",
      "observed-inactivity",
      "imported",
      "observed",
      "uncovered",
    ]),
    truncated: z.boolean(),
    uncertain: z.boolean(),
    writerActive: z.boolean(),
    zero: z.boolean(),
  })
  .strict()
  .refine(
    (c) =>
      c.zero
        ? c.state === "observed-inactivity" &&
          c.pauses === 0 &&
          c.omissions === 0 &&
          !c.uncertain &&
          !c.backlog &&
          !c.recoveryGap &&
          !c.truncated
        : c.state !== "observed-inactivity",
    "Calendar coverage zero certificate mismatch",
  );
export const calendarMoneySchema = z
  .object({
    capturedCost: z.number().finite().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    pricedEntities: count,
    pricedRecords: count,
    reason: z.enum(["ok", "missing-prices", "unsafe-sum"]),
    records: count,
    state: z.enum(["available", "partial", "unavailable"]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const validCounts =
      value.pricedRecords <= value.records &&
      value.pricedEntities <= value.pricedRecords &&
      value.pricedRecords > 0 === value.pricedEntities > 0;
    const validState =
      value.state === "unavailable"
        ? value.capturedCost === null &&
          value.reason !== "ok" &&
          (value.reason === "missing-prices" ? value.pricedRecords === 0 : value.pricedRecords > 0)
        : value.capturedCost !== null &&
          value.pricedRecords > 0 &&
          (value.state === "available"
            ? value.pricedRecords === value.records && value.reason === "ok"
            : value.pricedRecords < value.records && value.reason === "missing-prices");
    if (!validCounts || !validState) {
      ctx.addIssue({ code: "custom", message: "Calendar pricing mismatch" });
    }
  });
export type CalendarMoney = z.infer<typeof calendarMoneySchema>;
const classes = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unavailable") }).strict(),
  z
    .object({
      cacheRead: count,
      cacheWrite: count,
      input: count,
      output: count,
      reasoning: count,
      state: z.literal("available"),
    })
    .strict(),
]);
export const calendarDaySchema = z
  .object({
    activeEntities: count,
    classes,
    coverage: calendarCoverageSchema,
    date: z.string().refine(validDate),
    excludedTokens: count,
    modelCosts: dayModelCostsSchema.optional(),
    models: dayModelsSchema.optional(),
    money: calendarMoneySchema,
    totalTokens: count,
    uncertain: z.object({ records: count, totalTokens: count }).strict().optional(),
  })
  .strict()
  .refine(
    (day) =>
      !day.coverage.zero ||
      (day.totalTokens === 0 &&
        day.activeEntities === 0 &&
        day.excludedTokens === 0 &&
        day.money.records === 0),
    "Calendar zero certificate mismatch",
  )
  .refine(
    (day) => !day.models || modelTotal(day.models) <= day.totalTokens,
    "Model attribution exceeds recorded tokens",
  )
  .refine(validModelCosts, "Model cost partition mismatch");
export const calendarSummarySchema = z
  .object({
    activeEntities: count,
    excludedTokens: count,
    money: calendarMoneySchema,
    totalTokens: count,
    uncertain: z.object({ records: count, totalTokens: count }).strict().optional(),
  })
  .strict();
const unavailableSchema = z
  .object({
    reason: z.enum([
      "no-selection",
      "selection-changed",
      "foreign-host",
      "host-offline",
      "storage-unavailable",
      "storage-incompatible",
      "not-configured",
      "range-unavailable",
      "identity-unavailable",
      "unsupported",
    ]),
    state: z.literal("unavailable"),
  })
  .strict();
const priorSchema = z.discriminatedUnion("state", [
  unavailableSchema,
  z
    .object({
      capture: z.enum(["observed", "unconfirmed"]),
      coverage: calendarCoverageSchema,
      identity: z.enum(["complete", "partial", "unknown"]),
      identityPending: z.boolean(),
      state: z.enum(["partial", "unknown", "observed-inactivity"]),
      summary: calendarSummarySchema,
    })
    .strict(),
]);
const comparisonSchema = z
  .object({
    observedAt: z.iso.datetime(),
    percentage: z.null(),
    prior: priorSchema,
    query: calendarQuerySchema,
    reasons: z
      .object({
        cost: z.enum(comparisonReasonCodes),
        "cost-per-entity": z.enum(comparisonReasonCodes),
        entities: z.enum(comparisonReasonCodes),
        "per-entity": z.enum(comparisonReasonCodes),
        tokens: z.enum(comparisonReasonCodes),
      })
      .strict(),
  })
  .strict();
const validatePrior = function validatePrior(
  prior: z.infer<typeof comparisonSchema>["prior"],
  ctx: z.RefinementCtx,
) {
  if (prior.state === "unavailable") {
    return;
  }
  const { summary } = prior;
  if (
    summary.money.pricedEntities > summary.activeEntities ||
    summary.activeEntities > summary.money.records
  ) {
    ctx.addIssue({ code: "custom", message: "Calendar prior denominator mismatch" });
  }
  if (
    (prior.state === "observed-inactivity") !== prior.coverage.zero ||
    (prior.coverage.zero &&
      (summary.totalTokens !== 0 ||
        summary.activeEntities !== 0 ||
        summary.excludedTokens !== 0 ||
        summary.money.records !== 0))
  ) {
    ctx.addIssue({ code: "custom", message: "Calendar prior inactivity mismatch" });
  }
};
export const calendarReportSchema = z
  .discriminatedUnion("state", [
    unavailableSchema,
    z
      .object({
        capture: z.enum(["observed", "unconfirmed"]),
        compactFrom: z.iso.datetime(),
        comparison: comparisonSchema.optional(),
        days: z.array(calendarDaySchema).length(30),
        identity: z.enum(["complete", "partial", "unknown"]),
        identityPending: z.boolean(),
        next: z.boolean(),
        observedAt: z.iso.datetime(),
        previous: z.boolean(),
        query: calendarQuerySchema,
        // Older hosts and cache entries still send calendar ranking rows. Never forward them.
        ranking: z
          .array(z.unknown())
          .max(50)
          .transform((): [] => []),
        reason: z.literal("ok"),
        state: z.enum(["partial", "unknown", "observed-inactivity"]),
        summary: calendarSummarySchema,
        truncated: z.boolean(),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    if (
      value.state !== "unavailable" &&
      value.days.some((day, n) => day.date !== shiftDate(value.query.startDate, n))
    ) {
      ctx.addIssue({ code: "custom", message: "Calendar response range mismatch" });
    }
    if (value.state !== "unavailable") {
      const totals = [value.summary, ...value.days];
      if (
        totals.some(
          (total) =>
            total.money.pricedEntities > total.activeEntities ||
            total.activeEntities > total.money.records,
        )
      ) {
        ctx.addIssue({ code: "custom", message: "Calendar entity denominator mismatch" });
      }
      if (
        totals.some(
          (total) =>
            !!total.uncertain !== !!value.query.includeUncertain ||
            (total.uncertain &&
              !Number.isSafeInteger(total.totalTokens + total.uncertain.totalTokens)),
        )
      ) {
        ctx.addIssue({ code: "custom", message: "Calendar uncertain totals mismatch" });
      }
      const { comparison } = value;
      if (!!value.query.comparison !== !!comparison) {
        ctx.addIssue({ code: "custom", message: "Calendar comparison presence mismatch" });
      }
      if (
        value.state === "observed-inactivity" &&
        (value.summary.money.records !== 0 ||
          value.summary.totalTokens !== 0 ||
          value.summary.activeEntities !== 0 ||
          value.summary.excludedTokens !== 0 ||
          value.days.some((day) => !day.coverage.zero))
      ) {
        ctx.addIssue({ code: "custom", message: "Calendar inactivity mismatch" });
      }
      if (comparison) {
        const expected = { ...value.query, startDate: shiftDate(value.query.startDate, -30) };
        if (
          !sameCalendarQuery(comparison.query, expected) ||
          comparison.observedAt !== value.observedAt
        ) {
          ctx.addIssue({ code: "custom", message: "Calendar prior identity mismatch" });
        }
        if (
          comparisonMetrics.some(
            (metric) =>
              comparison.reasons[metric] !== comparisonReasons(value, comparison.prior)[metric],
          )
        ) {
          ctx.addIssue({ code: "custom", message: "Calendar comparison reason mismatch" });
        }
        validatePrior(comparison.prior, ctx);
      }
    }
  });
export type CalendarReport = z.infer<typeof calendarReportSchema>;
export type CalendarSnapshot = Exclude<
  CalendarReport,
  {
    state: "unavailable";
  }
>;
export const calendarUnavailable = function calendarUnavailable(
  reason: Extract<
    CalendarReport,
    {
      state: "unavailable";
    }
  >["reason"],
): CalendarReport {
  return { reason, state: "unavailable" };
};
