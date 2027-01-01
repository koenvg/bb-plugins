import type { TokenClasses } from "../recorded-usage.js";
import { estimateTokenCost } from "./native-pricing.js";
import type { NativeModelPricing, NativeTokenRates } from "./native-pricing.js";

export type CodexTokenRates = NativeTokenRates;
export type CodexModelPricing = NativeModelPricing;

const LONG_CONTEXT_TOKENS = 272_000;

const CODEX_RATES = {
  "gpt-5.6-luna": {
    cacheRead: 0.02,
    input: 0.2,
    longContext: {
      cacheRead: 0.04,
      input: 0.4,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 1.8,
    },
    output: 1.2,
  },
  "gpt-5.6-sol": {
    cacheRead: 0.4,
    input: 4,
    longContext: {
      cacheRead: 0.8,
      input: 8,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 30,
    },
    output: 20,
  },
  "gpt-5.6-terra": {
    cacheRead: 0.2,
    input: 2,
    longContext: {
      cacheRead: 0.4,
      input: 4,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 18,
    },
    output: 12,
  },
  "gpt-6-astra": {
    cacheRead: 1,
    input: 10,
    longContext: {
      cacheRead: 2,
      input: 20,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 75,
    },
    output: 50,
  },
  "gpt-6-luna": {
    cacheRead: 0.01,
    input: 0.1,
    longContext: {
      cacheRead: 0.02,
      input: 0.2,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 0.75,
    },
    output: 0.5,
  },
  "gpt-6-sol": {
    cacheRead: 0.2,
    input: 2,
    longContext: {
      cacheRead: 0.4,
      input: 4,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 15,
    },
    output: 10,
  },
  "gpt-6.1-sol": {
    cacheRead: 0.1,
    input: 2,
    longContext: {
      cacheRead: 0.2,
      input: 4,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 15,
    },
    output: 10,
  },
  "gpt-6.1-terra": {
    cacheRead: 0.05,
    input: 1,
    longContext: {
      cacheRead: 0.1,
      input: 2,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 7.5,
    },
    output: 5,
  },
  "gpt-6.2-astra": {
    cacheRead: 0.4,
    input: 8,
    longContext: {
      cacheRead: 0.8,
      input: 16,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 60,
    },
    output: 40,
  },
  "gpt-6.2-sol": {
    cacheRead: 0.1,
    input: 2,
    longContext: {
      cacheRead: 0.2,
      input: 4,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 15,
    },
    output: 10,
  },
  "gpt-6.3-astra": {
    cacheRead: 0.4,
    input: 8,
    longContext: {
      cacheRead: 0.8,
      input: 16,
      inputTokensAbove: LONG_CONTEXT_TOKENS,
      output: 60,
    },
    output: 40,
  },
} as const satisfies Record<string, CodexModelPricing>;

type CodexCanonicalModel = keyof typeof CODEX_RATES;

export const lookupCodexPricing = function lookupCodexPricing(
  model: string | null,
): CodexModelPricing | null {
  if (!model) {
    return null;
  }
  const normalized = model.trim().toLowerCase();
  if (!normalized || !Object.hasOwn(CODEX_RATES, normalized)) {
    return null;
  }
  return CODEX_RATES[normalized as CodexCanonicalModel];
};

export const estimateCodexCost = function estimateCodexCost(
  model: string | null,
  classes: Pick<TokenClasses, "cacheRead" | "input" | "output">,
): number | null {
  return estimateTokenCost(lookupCodexPricing(model), classes);
};
