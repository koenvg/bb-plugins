// Conservative capability: no existing evidence certifies complete active collection.
export const comparisonMetrics = [
  "tokens",
  "entities",
  "per-entity",
  "cost",
  "cost-per-entity",
] as const;
export type ComparisonMetric = (typeof comparisonMetrics)[number];
export const comparisonReasonCodes = [
  "prior-unavailable",
  "attribution-excluded",
  "collection-unproved",
  "pricing-unavailable",
  "denominator-unavailable",
  "zero-baseline",
] as const;
export type ComparisonReason = (typeof comparisonReasonCodes)[number];
interface Range {
  state: string;
  summary: { excludedTokens: number };
}
export const comparisonReasons = function comparisonReasons(
  current: Range,
  prior: Range | { state: "unavailable" },
): Record<ComparisonMetric, ComparisonReason> {
  let common: ComparisonReason;
  if (prior.state === "unavailable") {
    common = "prior-unavailable";
  } else if (
    current.summary.excludedTokens ||
    ("summary" in prior && prior.summary.excludedTokens)
  ) {
    common = "attribution-excluded";
  } else {
    common = "collection-unproved";
  }
  // Only genuine readCoverage.zero dates can yield observed-inactivity. Pricing is independent.
  if (current.state === "observed-inactivity" && prior.state === "observed-inactivity") {
    return {
      cost: "pricing-unavailable",
      "cost-per-entity": "pricing-unavailable",
      entities: "zero-baseline",
      "per-entity": "denominator-unavailable",
      tokens: "zero-baseline",
    };
  }
  return Object.fromEntries(comparisonMetrics.map((metric) => [metric, common])) as Record<
    ComparisonMetric,
    ComparisonReason
  >;
};
export const comparisonExplanation: Record<ComparisonReason, string> = {
  "attribution-excluded":
    "Attribution exclusions prevent a complete same-scope comparison. Known accepted subtotals remain separate.",
  "collection-unproved":
    "Complete collection is unproved for one or both ranges. Active-period percentages are unavailable under the current evidence contract.",
  "denominator-unavailable":
    "The active-entity denominator is zero. A per-entity comparison is unavailable.",
  "pricing-unavailable":
    "No eligible captured price is available. Missing prices do not mean zero cost.",
  "prior-unavailable": "The prior range is unavailable. Current known subtotals remain separate.",
  "zero-baseline": "The prior baseline is zero. No percentage is calculated.",
};
