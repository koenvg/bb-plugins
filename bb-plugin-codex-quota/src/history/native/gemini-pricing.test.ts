import { describe, expect, it } from "vitest";
import { estimateGeminiCost, lookupGeminiPricing } from "./gemini-pricing.js";

describe("gemini pricing", () => {
  it("computes exact USD costs for Gemini 4 models", () => {
    expect(
      estimateGeminiCost("gemini-4-neon", { cacheRead: 15_034, input: 10_280, output: 291 }),
    ).toBeCloseTo(0.0374601, 12);
    expect(
      estimateGeminiCost("gemini-4-hydrogen", { cacheRead: 1000, input: 500, output: 200 }),
    ).toBe(0.002325);
    expect(estimateGeminiCost("gemini-4-carbon", { cacheRead: 0, input: 400, output: 100 })).toBe(
      0.0036,
    );
    expect(
      estimateGeminiCost("gemini-4-argon", {
        cacheRead: 500_000,
        input: 1_000_000,
        output: 250_000,
      }),
    ).toBe(9.1);
  });

  it("strips a single trailing effort suffix and normalizes casing and whitespace", () => {
    const classes = { cacheRead: 100_000, input: 100_000, output: 10_000 };
    for (const suffix of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(estimateGeminiCost(`gemini-4-neon-${suffix}`, classes)).toBe(0.465);
    }
    expect(estimateGeminiCost("  GEMINI-4-NEON-HIGH  ", classes)).toBe(0.465);
    expect(estimateGeminiCost("gemini-4-neon-high-low", classes)).toBeNull();
  });

  it("resolves Antigravity orchestrator, worker, preview, and latest aliases", () => {
    const classes = { cacheRead: 0, input: 100_000, output: 0 };
    expect(estimateGeminiCost("gemini-pro-orchestrator-argon", classes)).toBe(0.4);
    expect(estimateGeminiCost("gemini-pro-orchestrator-carbon-high", classes)).toBe(0.4);
    expect(estimateGeminiCost("gemini-pro-orchestrator-neon-medium", classes)).toBe(0.3);
    expect(estimateGeminiCost("gemini-flash-worker-agy", classes)).toBe(0.15);
    expect(estimateGeminiCost("gemini-3.1-pro-preview", classes)).toBe(0.2);
    expect(estimateGeminiCost("gemini-3.1-pro-preview-customtools", classes)).toBe(0.2);
    expect(estimateGeminiCost("gemini-pro-latest", classes)).toBe(0.2);
    expect(estimateGeminiCost("gemini-3.1-flash-lite-preview", classes)).toBe(0.025);
    expect(estimateGeminiCost("gemini-flash-lite-latest", classes)).toBe(0.025);
    expect(estimateGeminiCost("gemini-3-flash-preview", classes)).toBe(0.05);
    expect(estimateGeminiCost("gemini-flash-latest", classes)).toBe(0.15);
  });

  it("computes exact USD costs for Gemini 3.x and 2.5 models", () => {
    const classes = { cacheRead: 1_000_000, input: 1_000_000, output: 1_000_000 };
    expect(estimateGeminiCost("gemini-3.8-flash", classes)).toBe(4.575);
    expect(estimateGeminiCost("gemini-3.7-flash", classes)).toBe(4.575);
    expect(estimateGeminiCost("gemini-3.6-flash", classes)).toBe(4.575);
    expect(estimateGeminiCost("gemini-3.5-flash", classes)).toBe(10.65);
    expect(estimateGeminiCost("gemini-3.5-flash-lite", classes)).toBe(2.83);
    expect(estimateGeminiCost("gemini-3.1-flash-lite", classes)).toBe(1.775);
    expect(estimateGeminiCost("gemini-3-flash", classes)).toBe(3.55);
    expect(estimateGeminiCost("gemini-2.5-flash", classes)).toBe(2.83);
    expect(estimateGeminiCost("gemini-2.5-flash-lite", classes)).toBe(0.51);
  });

  it("switches to long-context rates only when input plus cacheRead exceeds 200,000 tokens", () => {
    expect(
      estimateGeminiCost("gemini-3.1-pro", {
        cacheRead: 50_000,
        input: 150_000,
        output: 10_000,
      }),
    ).toBe(0.43);
    expect(
      estimateGeminiCost("gemini-3.1-pro", {
        cacheRead: 50_000,
        input: 150_001,
        output: 10_000,
      }),
    ).toBe(0.800004);

    expect(
      estimateGeminiCost("gemini-2.5-pro", {
        cacheRead: 100_000,
        input: 100_000,
        output: 10_000,
      }),
    ).toBe(0.2375);
    expect(
      estimateGeminiCost("gemini-2.5-pro", {
        cacheRead: 100_001,
        input: 100_000,
        output: 10_000,
      }),
    ).toBe(0.42500025);
  });

  it("returns null for unknown models, zero cost, invalid token counts, and costs above 1e9", () => {
    const sample = { cacheRead: 100, input: 100, output: 100 };
    expect(lookupGeminiPricing(null)).toBeNull();
    expect(lookupGeminiPricing("")).toBeNull();
    expect(lookupGeminiPricing("   ")).toBeNull();
    expect(lookupGeminiPricing("unavailable")).toBeNull();
    expect(lookupGeminiPricing("gpt-5.4")).toBeNull();
    expect(lookupGeminiPricing("toString")).toBeNull();
    expect(lookupGeminiPricing("constructor")).toBeNull();

    expect(estimateGeminiCost("unavailable", sample)).toBeNull();
    expect(estimateGeminiCost(null, sample)).toBeNull();
    expect(estimateGeminiCost("gemini-4-neon", { cacheRead: 0, input: 0, output: 0 })).toBeNull();
    expect(estimateGeminiCost("gemini-4-neon", { cacheRead: 0, input: -1, output: 10 })).toBeNull();
    expect(
      estimateGeminiCost("gemini-4-neon", { cacheRead: Number.NaN, input: 10, output: 10 }),
    ).toBeNull();
    expect(
      estimateGeminiCost("gemini-4-neon", {
        cacheRead: 0,
        input: 10,
        output: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();

    expect(
      estimateGeminiCost("gemini-4-argon", {
        cacheRead: 0,
        input: 0,
        output: 50_000_000_000_000,
      }),
    ).toBe(1e9);
    expect(
      estimateGeminiCost("gemini-4-argon", {
        cacheRead: 0,
        input: 0,
        output: 50_000_000_000_001,
      }),
    ).toBeNull();
  });
});
