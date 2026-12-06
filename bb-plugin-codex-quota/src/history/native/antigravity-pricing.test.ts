import { describe, expect, it } from "vitest";
import { estimateAntigravityCost, lookupAntigravityPricing } from "./antigravity-pricing.js";

describe("antigravity pricing", () => {
  it("computes exact USD costs for Gemini 4 models", () => {
    expect(
      estimateAntigravityCost("gemini-4-neon", { cacheRead: 15_034, input: 10_280, output: 291 }),
    ).toBeCloseTo(0.0374601, 12);
    expect(
      estimateAntigravityCost("gemini-4-hydrogen", { cacheRead: 1000, input: 500, output: 200 }),
    ).toBe(0.002325);
    expect(
      estimateAntigravityCost("gemini-4-carbon", { cacheRead: 0, input: 400, output: 100 }),
    ).toBe(0.0036);
    expect(
      estimateAntigravityCost("gemini-4-argon", {
        cacheRead: 500_000,
        input: 1_000_000,
        output: 250_000,
      }),
    ).toBe(9.1);
  });

  it("computes flat USD costs for Claude Opus 5.5 across effort suffixes and >200k context", () => {
    const classes = { cacheRead: 100_000, input: 100_000, output: 10_000 };
    expect(estimateAntigravityCost("claude-opus-5-5", classes)).toBe(0.62);
    for (const suffix of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(estimateAntigravityCost(`claude-opus-5-5-${suffix}`, classes)).toBe(0.62);
    }
    expect(estimateAntigravityCost("  CLAUDE-OPUS-5-5-MEDIUM  ", classes)).toBe(0.62);
    expect(estimateAntigravityCost("claude-opus-5-5-high-low", classes)).toBeNull();
    expect(
      estimateAntigravityCost("claude-opus-5-5-high", {
        cacheRead: 500_000,
        input: 500_000,
        output: 100_000,
      }),
    ).toBe(4.1);
  });

  it("strips a single trailing effort suffix and normalizes casing and whitespace", () => {
    const classes = { cacheRead: 100_000, input: 100_000, output: 10_000 };
    for (const suffix of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(estimateAntigravityCost(`gemini-4-neon-${suffix}`, classes)).toBe(0.465);
    }
    expect(estimateAntigravityCost("  GEMINI-4-NEON-HIGH  ", classes)).toBe(0.465);
    expect(estimateAntigravityCost("gemini-4-neon-high-low", classes)).toBeNull();
  });

  it("resolves Antigravity orchestrator, worker, tiered, preview, and latest aliases", () => {
    const classes = { cacheRead: 0, input: 100_000, output: 0 };
    expect(estimateAntigravityCost("gemini-pro-orchestrator-argon", classes)).toBe(0.4);
    expect(estimateAntigravityCost("gemini-pro-orchestrator-carbon-high", classes)).toBe(0.4);
    expect(estimateAntigravityCost("gemini-pro-orchestrator-neon-medium", classes)).toBe(0.3);
    expect(estimateAntigravityCost("gemini-flash-worker-agy", classes)).toBe(0.15);
    expect(estimateAntigravityCost("gemini-4-hydrogen-tiered", classes)).toBe(0.15);
    expect(estimateAntigravityCost("gemini-4-hydrogen-tiered-high", classes)).toBe(0.15);
    expect(
      estimateAntigravityCost("gemini-4-hydrogen-tiered-high", {
        cacheRead: 1000,
        input: 500,
        output: 200,
      }),
    ).toBe(0.002325);
    expect(estimateAntigravityCost("gemini-4-hydrogen-tiered-high-low", classes)).toBeNull();
    expect(estimateAntigravityCost("gemini-3.1-pro-preview", classes)).toBe(0.2);
    expect(estimateAntigravityCost("gemini-3.1-pro-preview-customtools", classes)).toBe(0.2);
    expect(estimateAntigravityCost("gemini-pro-latest", classes)).toBe(0.2);
    expect(estimateAntigravityCost("gemini-3.1-flash-lite-preview", classes)).toBe(0.025);
    expect(estimateAntigravityCost("gemini-flash-lite-latest", classes)).toBe(0.025);
    expect(estimateAntigravityCost("gemini-3-flash-preview", classes)).toBe(0.05);
    expect(estimateAntigravityCost("gemini-flash-latest", classes)).toBe(0.15);
  });

  it("computes exact USD costs for Gemini 3.x and 2.5 models", () => {
    const classes = { cacheRead: 1_000_000, input: 1_000_000, output: 1_000_000 };
    expect(estimateAntigravityCost("gemini-3.8-flash", classes)).toBe(4.575);
    expect(estimateAntigravityCost("gemini-3.7-flash", classes)).toBe(4.575);
    expect(estimateAntigravityCost("gemini-3.6-flash", classes)).toBe(4.575);
    expect(estimateAntigravityCost("gemini-3.5-flash", classes)).toBe(10.65);
    expect(estimateAntigravityCost("gemini-3.5-flash-lite", classes)).toBe(2.83);
    expect(estimateAntigravityCost("gemini-3.1-flash-lite", classes)).toBe(1.775);
    expect(estimateAntigravityCost("gemini-3-flash", classes)).toBe(3.55);
    expect(estimateAntigravityCost("gemini-2.5-flash", classes)).toBe(2.83);
    expect(estimateAntigravityCost("gemini-2.5-flash-lite", classes)).toBe(0.51);
  });

  it("switches to long-context rates only when input plus cacheRead exceeds 200,000 tokens", () => {
    expect(
      estimateAntigravityCost("gemini-3.1-pro", {
        cacheRead: 50_000,
        input: 150_000,
        output: 10_000,
      }),
    ).toBe(0.43);
    expect(
      estimateAntigravityCost("gemini-3.1-pro", {
        cacheRead: 50_000,
        input: 150_001,
        output: 10_000,
      }),
    ).toBe(0.800004);

    expect(
      estimateAntigravityCost("gemini-2.5-pro", {
        cacheRead: 100_000,
        input: 100_000,
        output: 10_000,
      }),
    ).toBe(0.2375);
    expect(
      estimateAntigravityCost("gemini-2.5-pro", {
        cacheRead: 100_001,
        input: 100_000,
        output: 10_000,
      }),
    ).toBe(0.42500025);
  });

  it("returns null for unknown models, zero cost, invalid token counts, and costs above 1e9", () => {
    const sample = { cacheRead: 100, input: 100, output: 100 };
    expect(lookupAntigravityPricing(null)).toBeNull();
    expect(lookupAntigravityPricing("")).toBeNull();
    expect(lookupAntigravityPricing("   ")).toBeNull();
    expect(lookupAntigravityPricing("unavailable")).toBeNull();
    expect(lookupAntigravityPricing("gpt-5.4")).toBeNull();
    expect(lookupAntigravityPricing("toString")).toBeNull();
    expect(lookupAntigravityPricing("constructor")).toBeNull();

    expect(estimateAntigravityCost("unavailable", sample)).toBeNull();
    expect(estimateAntigravityCost(null, sample)).toBeNull();
    expect(
      estimateAntigravityCost("gemini-4-neon", { cacheRead: 0, input: 0, output: 0 }),
    ).toBeNull();
    expect(
      estimateAntigravityCost("gemini-4-neon", { cacheRead: 0, input: -1, output: 10 }),
    ).toBeNull();
    expect(
      estimateAntigravityCost("gemini-4-neon", { cacheRead: Number.NaN, input: 10, output: 10 }),
    ).toBeNull();
    expect(
      estimateAntigravityCost("gemini-4-neon", {
        cacheRead: 0,
        input: 10,
        output: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();

    expect(
      estimateAntigravityCost("gemini-4-argon", {
        cacheRead: 0,
        input: 0,
        output: 50_000_000_000_000,
      }),
    ).toBe(1e9);
    expect(
      estimateAntigravityCost("gemini-4-argon", {
        cacheRead: 0,
        input: 0,
        output: 50_000_000_000_001,
      }),
    ).toBeNull();
  });
});
