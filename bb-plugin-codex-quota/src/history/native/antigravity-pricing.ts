import type { TokenClasses } from "../recorded-usage.js";

export interface AntigravityTokenRates {
  readonly cacheRead: number;
  readonly input: number;
  readonly output: number;
}

export interface AntigravityModelPricing extends AntigravityTokenRates {
  readonly longContext?: {
    readonly cacheRead: number;
    readonly input: number;
    readonly inputTokensAbove: number;
    readonly output: number;
  };
}

const TOKENS_PER_MILLION = 1_000_000;
const MAX_CAPTURED_COST = 1e9;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;

const ANTIGRAVITY_RATES = {
  "claude-opus-5-5": { cacheRead: 0.2, input: 4, output: 20 },
  "gemini-2.5-flash": { cacheRead: 0.03, input: 0.3, output: 2.5 },
  "gemini-2.5-flash-lite": { cacheRead: 0.01, input: 0.1, output: 0.4 },
  "gemini-2.5-pro": {
    cacheRead: 0.125,
    input: 1.25,
    longContext: { cacheRead: 0.25, input: 2.5, inputTokensAbove: 200_000, output: 15 },
    output: 10,
  },
  "gemini-3-flash": { cacheRead: 0.05, input: 0.5, output: 3 },
  "gemini-3.1-flash-lite": { cacheRead: 0.025, input: 0.25, output: 1.5 },
  "gemini-3.1-pro": {
    cacheRead: 0.2,
    input: 2,
    longContext: { cacheRead: 0.4, input: 4, inputTokensAbove: 200_000, output: 18 },
    output: 12,
  },
  "gemini-3.5-flash": { cacheRead: 0.15, input: 1.5, output: 9 },
  "gemini-3.5-flash-lite": { cacheRead: 0.03, input: 0.3, output: 2.5 },
  "gemini-3.6-flash": { cacheRead: 0.075, input: 0.75, output: 3.75 },
  "gemini-3.7-flash": { cacheRead: 0.075, input: 0.75, output: 3.75 },
  "gemini-3.8-flash": { cacheRead: 0.075, input: 0.75, output: 3.75 },
  "gemini-4-argon": { cacheRead: 0.2, input: 4, output: 20 },
  "gemini-4-carbon": { cacheRead: 0.2, input: 4, output: 20 },
  "gemini-4-hydrogen": { cacheRead: 0.075, input: 1.5, output: 7.5 },
  "gemini-4-neon": { cacheRead: 0.15, input: 3, output: 15 },
} as const satisfies Record<string, AntigravityModelPricing>;

type AntigravityCanonicalModel = keyof typeof ANTIGRAVITY_RATES;

const ANTIGRAVITY_ALIASES: Readonly<Record<string, AntigravityCanonicalModel>> = {
  "gemini-3-flash-preview": "gemini-3-flash",
  "gemini-3.1-flash-lite-preview": "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview": "gemini-3.1-pro",
  "gemini-3.1-pro-preview-customtools": "gemini-3.1-pro",
  "gemini-4-hydrogen-tiered": "gemini-4-hydrogen",
  "gemini-flash-latest": "gemini-3.5-flash",
  "gemini-flash-lite-latest": "gemini-3.1-flash-lite",
  "gemini-flash-worker-agy": "gemini-4-hydrogen",
  "gemini-pro-latest": "gemini-3.1-pro",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
  "gemini-pro-orchestrator-carbon": "gemini-4-carbon",
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
};

const lookupDirect = function lookupDirect(name: string): AntigravityModelPricing | null {
  if (Object.hasOwn(ANTIGRAVITY_RATES, name)) {
    return ANTIGRAVITY_RATES[name as AntigravityCanonicalModel];
  }
  if (Object.hasOwn(ANTIGRAVITY_ALIASES, name)) {
    return ANTIGRAVITY_RATES[ANTIGRAVITY_ALIASES[name]];
  }
  return null;
};

export const lookupAntigravityPricing = function lookupAntigravityPricing(
  model: string | null,
): AntigravityModelPricing | null {
  if (!model) {
    return null;
  }
  const normalized = model.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  const direct = lookupDirect(normalized);
  if (direct) {
    return direct;
  }
  const stripped = normalized.replace(EFFORT_SUFFIX, "");
  return stripped === normalized ? null : lookupDirect(stripped);
};

const validTokens = (value: number): boolean => Number.isFinite(value) && value >= 0;

export const estimateAntigravityCost = function estimateAntigravityCost(
  model: string | null,
  classes: Pick<TokenClasses, "cacheRead" | "input" | "output">,
): number | null {
  if (
    !validTokens(classes.input) ||
    !validTokens(classes.cacheRead) ||
    !validTokens(classes.output)
  ) {
    return null;
  }
  const pricing = lookupAntigravityPricing(model);
  if (!pricing) {
    return null;
  }
  const rate: AntigravityTokenRates =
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
