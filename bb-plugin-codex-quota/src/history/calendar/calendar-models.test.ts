import { expect, it } from "vitest";
import { calendarDaySchema } from "./calendar-contract.js";
import { calendarSnapshot } from "./calendar-test-support.js";
import {
  assignModelColors,
  dayModelsSchema,
  mergeDayModels,
  modelColor,
  projectTokenModels,
} from "./calendar-models.js";
import { projectCostModels, capturedSubtotal } from "./calendar-model-costs.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const day = (model: string, totalTokens = 10) => ({
  coverage: { zero: false },
  models: { named: [{ model, totalTokens }], otherTokens: 0 },
  totalTokens,
});
it("rejects duplicate, unsafe, malformed, and excessive model attribution at the report boundary", () => {
  for (const models of [
    {
      named: [
        { model: "gpt", totalTokens: 1 },
        { model: "gpt", totalTokens: 1 },
      ],
      otherTokens: 0,
    },
    { named: [{ model: "", totalTokens: 1 }], otherTokens: 0 },
    { named: [{ model: "bad\nmodel", totalTokens: 1 }], otherTokens: 0 },
    { named: [{ model: "gpt", totalTokens: Number.MAX_SAFE_INTEGER }], otherTokens: 1 },
    {
      named: Array.from({ length: 9 }, (_, n) => ({ model: String(n), totalTokens: 1 })),
      otherTokens: 0,
    },
  ]) {
    expect(dayModelsSchema.safeParse(models).success).toBe(false);
  }
  const { 14: value } = calendarSnapshot({
    group: "workspace",
    scope: { kind: "host" },
    startDate: "2026-09-01",
    timezone: "UTC",
  }).days;
  expect(calendarDaySchema.safeParse(value).success).toBe(true);
  expect(calendarDaySchema.safeParse({ ...value, models: day("gpt", 601).models }).success).toBe(
    false,
  );
});
it("keeps the palette slot for a model whose mixed hash has the high bit set", () => {
  expect(modelColor("a")).toBe("light-dark(#3b6df0, #6ea0ff)");
});
it("keeps Other distinct from Unknown and uses safe generated drawing keys", () => {
  const merged = mergeDayModels(Array.from({ length: 10 }, (_, n) => day(`gpt.${n}`, 10)));
  expect(merged.named).toHaveLength(8);
  expect(merged.otherTokens).toBe(20);
  const chart = projectTokenModels([
    { coverage: { zero: false }, models: merged, totalTokens: 110 },
  ]);
  expect(chart.series.map((row) => row.key)).toEqual([
    "m0",
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "m7",
    "other",
    "unknown",
  ]);
  expect(chart.facts[0].other).toBe(20);
  expect(chart.facts[0].unknown).toBe(10);
  expect(Object.values(chart.facts[0]).reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(
    110,
  );
});
it("keeps colors stable when ranks, dates, or neighboring models change", () => {
  const color = (days: ReturnType<typeof day>[]) =>
    requireFixtureValue(projectTokenModels(days).series.find((row) => row.model === "gpt")).color;
  expect(color([day("gpt")])).toBe(color([day("aaa", 20), day("gpt", 1)]));
  expect(color([day("gpt", Number.MAX_SAFE_INTEGER), day("gpt", Number.MAX_SAFE_INTEGER)])).toBe(
    color([day("gpt")]),
  );
});
it("preserves unknown dates, observed zero, and a real model named unknown", () => {
  const projection = projectTokenModels([
    day("unknown"),
    { coverage: { zero: false }, totalTokens: 0 },
    { coverage: { zero: true }, totalTokens: 0 },
  ]);
  expect(projection.series[0]).toMatchObject({
    key: "m0",
    label: "unknown",
    model: "unknown",
  });
  expect(projection.facts[1].m0).toBeNull();
  expect(projection.facts[2].m0).toBe(0);
});
it("assigns distinct colors across displayed Gemini and Codex models without hash collisions", () => {
  const models = [
    "gemini-4-carbon-medium",
    "gemini-4-hydrogen-high",
    "gemini-4-neon-high",
    "gpt-5.3-codex",
    "gpt-5.4",
    "o4-mini",
  ];
  const assigned = assignModelColors(models);
  expect(assigned.size).toBe(6);
  expect(new Set(assigned.values()).size).toBe(6);

  const projected = projectTokenModels(models.map((model, index) => day(model, (index + 1) * 100)));
  expect(projected.series).toHaveLength(6);
  expect(new Set(projected.series.map((series) => series.color)).size).toBe(6);

  const pair = projectTokenModels([day("gemini-4-neon-high", 500), day("gpt-5.3-codex", 500)]);
  expect(pair.series[0].color).not.toBe(pair.series[1].color);

  const eightModels = Array.from({ length: 8 }, (_, index) => `model-${index}`);
  const eightTokens = projectTokenModels(eightModels.map((model) => day(model, 50)));
  expect(new Set(eightTokens.series.map((series) => series.color)).size).toBe(8);

  const empty = capturedSubtotal(null, 0, 0);
  const eightCosts = projectCostModels(
    eightModels.map((model) => ({
      modelCosts: {
        named: [{ model, money: capturedSubtotal(1, 1, 1) }],
        other: empty,
        unknown: empty,
      },
      money: {
        capturedCost: 1,
        pricedEntities: 1,
        pricedRecords: 1,
        reason: "ok" as const,
        records: 1,
        state: "available" as const,
      },
    })),
  );
  expect(new Set(eightCosts.series.map((series) => series.color)).size).toBe(8);
});
