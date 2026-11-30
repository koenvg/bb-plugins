import type { CalendarSnapshot } from "./calendar-contract.js";
import { projectTokenModels } from "./calendar-models.js";
import { projectCostModels } from "./calendar-model-costs.js";
import type { ComparisonMetric } from "./calendar-comparison.js";

export type TokenMetric = ComparisonMetric;
export type CalendarDay = CalendarSnapshot["days"][number];
// Graphite palette: neutral cache reads with restrained category accents.
// BB's inherited color-scheme selects the approved light/dark pairs for bars and swatches.
export const tokenCategories = [
  {
    color: "light-dark(#42689c, #92b4e2)",
    key: "input",
    label: "Input (uncached)",
  },
  {
    color: "light-dark(#2c8b7d, #6ac3b0)",
    key: "output",
    label: "Output",
  },
  {
    color: "light-dark(#555b63, #9198a2)",
    key: "cacheRead",
    label: "Cache read",
  },
  {
    color: "light-dark(#ab8b54, #d8b978)",
    key: "cacheWrite",
    label: "Cache write",
  },
] as const;
export const tokenBreakdown = function tokenBreakdown(day: CalendarDay) {
  const classes = day.classes;
  const unavailable = { state: "unavailable" as const, unclassified: day.totalTokens };
  if (classes.state !== "available") {
    return unavailable;
  }
  // Reasoning is already included in output. Retained totals can outlive their detail.
  const classified = classes.input + classes.output + classes.cacheRead + classes.cacheWrite;
  if (!Number.isSafeInteger(classified) || classified > day.totalTokens) {
    return unavailable;
  }
  return { ...classes, unclassified: day.totalTokens - classified };
};
export const coverageLabel = function coverageLabel(day: { coverage: CalendarDay["coverage"] }) {
  const c = day.coverage;
  return c.zero
    ? "Observed inactivity"
    : c.state === "unavailable"
      ? "Unavailable"
      : c.state === "uncovered"
        ? "Unknown, uncovered gap"
        : c.state === "imported"
          ? "Partial, imported records"
          : c.state === "incomplete"
            ? "Partial, coverage gaps"
            : "Partial, recorded usage";
};
export const recordedValue = function recordedValue(
  day: CalendarDay,
  metric: TokenMetric,
): number | null {
  if (metric === "cost") {
    return day.money.capturedCost;
  }
  if (metric === "cost-per-entity") {
    const ratio =
      day.money.capturedCost !== null && day.money.pricedEntities
        ? day.money.capturedCost / day.money.pricedEntities
        : null;
    return ratio !== null && ratio > 0 ? ratio : null;
  }
  if (metric === "entities" && day.activeEntities > 0) {
    return day.activeEntities;
  }
  if (day.totalTokens === 0 && !day.coverage.zero) {
    return null;
  }
  if (day.coverage.zero) {
    return metric === "per-entity" ? null : 0;
  }
  return metric === "tokens"
    ? day.totalTokens
    : metric === "entities"
      ? day.activeEntities
      : day.activeEntities
        ? day.totalTokens / day.activeEntities
        : null;
};
export const chartData = function chartData(days: CalendarDay[], metric: TokenMetric) {
  const values = days.map((day) => recordedValue(day, metric));
  const tokens = projectTokenModels(days);
  const costs = projectCostModels(days);
  const models = metric === "cost" ? costs.series : tokens.series;
  const facts =
    metric === "cost"
      ? costs.facts.map((day) =>
          Object.fromEntries(models.map((series) => [series.key, day[series.key].capturedCost])),
        )
      : tokens.facts;
  const maximum = Math.max(
    0,
    ...values.map(
      (value, index) =>
        (value ?? 0) + (metric === "tokens" ? (days[index].uncertain?.totalTokens ?? 0) : 0),
    ),
  );
  // Scale only the drawing coordinates. Facts and tooltip values stay unchanged.
  // A unit domain also avoids unsafe tick arithmetic for subnormal captured prices.
  return {
    maximum,
    models,
    rows: days.map((day, index) => ({
      costFacts: costs.facts[index],
      date: day.date,
      day,
      height:
        values[index] === null
          ? metric === "tokens" && (day.uncertain?.totalTokens ?? 0) > 0
            ? 0
            : null
          : maximum
            ? values[index] / maximum
            : 0,
      modelFacts: facts[index],
      modelHeights: Object.fromEntries(
        Object.entries(facts[index]).map(([key, value]) => [
          key,
          (metric === "cost" && day.money.capturedCost === null) ||
          (value === null && !(metric === "tokens" && day.uncertain?.totalTokens))
            ? null
            : maximum
              ? (value ?? 0) / maximum
              : 0,
        ]),
      ),
      uncertainHeight:
        metric === "tokens" && maximum ? (day.uncertain?.totalTokens ?? 0) / maximum : 0,
      value: values[index],
    })),
  };
};
export const dateTick = (date: string) =>
  new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${date}T12:00:00Z`),
  );

export const weekdayTick = (date: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(
    new Date(`${date}T12:00:00Z`),
  );
export const dateLabel = (date: string) =>
  new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    weekday: "short",
    year: "numeric",
  }).format(new Date(`${date}T12:00:00Z`));
export const axisValue = function axisValue(value: number, metric: TokenMetric) {
  const money = metric === "cost" || metric === "cost-per-entity";
  if (money && value > 0 && value < 1) {
    return "<$1";
  }
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0,
    notation: "compact",
    ...(money ? { currency: "USD", style: "currency" } : {}),
  }).format(value);
};
export const metricName = (metric: TokenMetric) =>
  metric === "cost" || metric === "cost-per-entity"
    ? "USD estimate"
    : metric === "entities"
      ? "Active entities"
      : metric === "per-entity"
        ? "Tokens per entity"
        : "Tokens";
