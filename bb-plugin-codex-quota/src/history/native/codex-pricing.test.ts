import { describe, expect, it } from "vitest";
import { estimateCodexCost, lookupCodexPricing } from "./codex-pricing.js";

describe("codex pricing", () => {
  it("computes exact USD costs for gpt-6.3-astra matching Pi captured costs", () => {
    expect(
      estimateCodexCost("gpt-6.3-astra", { cacheRead: 52_851, input: 2140, output: 55 }),
    ).toBeCloseTo(0.0404604, 12);
    expect(
      estimateCodexCost("gpt-6.3-astra", { cacheRead: 251_750, input: 568, output: 54 }),
    ).toBeCloseTo(0.107404, 12);
  });

  it("computes exact base USD costs across supported openai-codex models", () => {
    const classes = { cacheRead: 100_000, input: 100_000, output: 100_000 };
    expect(estimateCodexCost("gpt-5.6-luna", classes)).toBeCloseTo(0.142, 12);
    expect(estimateCodexCost("gpt-5.6-sol", classes)).toBeCloseTo(2.44, 12);
    expect(estimateCodexCost("gpt-5.6-terra", classes)).toBeCloseTo(1.42, 12);
    expect(estimateCodexCost("gpt-6-astra", classes)).toBeCloseTo(6.1, 12);
    expect(estimateCodexCost("gpt-6-luna", classes)).toBeCloseTo(0.061, 12);
    expect(estimateCodexCost("gpt-6-sol", classes)).toBeCloseTo(1.22, 12);
    expect(estimateCodexCost("gpt-6.1-sol", classes)).toBeCloseTo(1.21, 12);
    expect(estimateCodexCost("gpt-6.1-terra", classes)).toBeCloseTo(0.605, 12);
    expect(estimateCodexCost("gpt-6.2-astra", classes)).toBeCloseTo(4.84, 12);
    expect(estimateCodexCost("gpt-6.2-sol", classes)).toBeCloseTo(1.21, 12);
    expect(estimateCodexCost("gpt-6.3-astra", classes)).toBeCloseTo(4.84, 12);
  });

  it("normalizes casing and whitespace without matching effort suffixes", () => {
    const classes = { cacheRead: 100_000, input: 100_000, output: 10_000 };
    expect(estimateCodexCost("  GPT-6.3-ASTRA  ", classes)).toBeCloseTo(1.24, 12);
    expect(estimateCodexCost("gpt-6.3-astra-high", classes)).toBeNull();
  });

  it("switches to long-context rates only when input plus cacheRead exceeds 272,000 tokens", () => {
    expect(
      estimateCodexCost("gpt-6.3-astra", {
        cacheRead: 200_000,
        input: 72_000,
        output: 10_000,
      }),
    ).toBeCloseTo(1.056, 12);
    expect(
      estimateCodexCost("gpt-6.3-astra", {
        cacheRead: 200_000,
        input: 72_001,
        output: 10_000,
      }),
    ).toBeCloseTo(1.912016, 12);

    expect(
      estimateCodexCost("gpt-6.2-sol", {
        cacheRead: 272_000,
        input: 0,
        output: 10_000,
      }),
    ).toBeCloseTo(0.1272, 12);
    expect(
      estimateCodexCost("gpt-6.2-sol", {
        cacheRead: 272_001,
        input: 0,
        output: 10_000,
      }),
    ).toBeCloseTo(0.2044002, 12);
  });

  it("returns null for unknown models, zero cost, invalid token counts, and costs above 1e9", () => {
    const sample = { cacheRead: 100, input: 100, output: 100 };
    expect(lookupCodexPricing(null)).toBeNull();
    expect(lookupCodexPricing("")).toBeNull();
    expect(lookupCodexPricing("   ")).toBeNull();
    expect(lookupCodexPricing("unavailable")).toBeNull();
    expect(lookupCodexPricing("synthetic")).toBeNull();
    expect(lookupCodexPricing("codex-auto-review")).toBeNull();
    expect(lookupCodexPricing("gemini-4-neon")).toBeNull();
    expect(lookupCodexPricing("toString")).toBeNull();
    expect(lookupCodexPricing("constructor")).toBeNull();

    expect(estimateCodexCost("codex-auto-review", sample)).toBeNull();
    expect(estimateCodexCost(null, sample)).toBeNull();
    expect(estimateCodexCost("gpt-6.3-astra", { cacheRead: 0, input: 0, output: 0 })).toBeNull();
    expect(estimateCodexCost("gpt-6.3-astra", { cacheRead: 0, input: -1, output: 10 })).toBeNull();
    expect(
      estimateCodexCost("gpt-6.3-astra", { cacheRead: Number.NaN, input: 10, output: 10 }),
    ).toBeNull();
    expect(
      estimateCodexCost("gpt-6.3-astra", {
        cacheRead: 0,
        input: 10,
        output: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();

    expect(
      estimateCodexCost("gpt-6-astra", {
        cacheRead: 0,
        input: 0,
        output: 20_000_000_000_000,
      }),
    ).toBe(1e9);
    expect(
      estimateCodexCost("gpt-6-astra", {
        cacheRead: 0,
        input: 0,
        output: 20_000_000_000_001,
      }),
    ).toBeNull();
  });
});
