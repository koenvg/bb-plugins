import type { TokenClasses } from "../recorded-usage.js";

export interface NativeTokenRates {
  readonly cacheRead: number;
  readonly input: number;
  readonly output: number;
}

export interface NativeModelPricing extends NativeTokenRates {
  readonly longContext?: {
    readonly cacheRead: number;
    readonly input: number;
    readonly inputTokensAbove: number;
    readonly output: number;
  };
}

const TOKENS_PER_MILLION = 1_000_000;
const MAX_CAPTURED_COST = 1e9;

const validTokens = (value: number): boolean => Number.isFinite(value) && value >= 0;

export const estimateTokenCost = function estimateTokenCost(
  pricing: NativeModelPricing | null,
  classes: Pick<TokenClasses, "cacheRead" | "input" | "output">,
): number | null {
  if (
    !pricing ||
    !validTokens(classes.input) ||
    !validTokens(classes.cacheRead) ||
    !validTokens(classes.output)
  ) {
    return null;
  }
  const rate: NativeTokenRates =
    pricing.longContext && classes.input + classes.cacheRead > pricing.longContext.inputTokensAbove
      ? pricing.longContext
      : pricing;
  const cost =
    (classes.input * rate.input +
      classes.cacheRead * rate.cacheRead +
      classes.output * rate.output) /
    TOKENS_PER_MILLION;
  return Number.isFinite(cost) && cost > 0 && cost <= MAX_CAPTURED_COST ? cost : null;
};
