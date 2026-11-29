import { expect, it } from "vitest";
import { projectOutputRates } from "./output-rate";
import type { RateHistory } from "./output-rate";

const history = (): RateHistory => ({
  samples: Array.from({ length: 600 }, (_, second) => ({
    rawBytesPerSecond: second === 300 ? 120 : 80,
    second,
    smoothBytesPerSecond: second === 300 ? 60 : 40,
  })),
  startedAt: 1500,
});
it("projects all supplied seconds without recomputing their raw or smooth facts", () => {
  const input = history();
  const smooth = projectOutputRates(input, { unit: "tokens", window: 30 });
  expect(smooth.history.kind).toBe("history");
  if (smooth.history.kind !== "history") {
    throw new Error("expected history");
  }
  expect(smooth.history.points).toHaveLength(600);
  expect(smooth.history.points[0]).toEqual({ observation: "before-start", second: 0, value: 10 });
  expect(smooth.history.points[1]).toEqual({ observation: "measured", second: 1, value: 10 });
  expect(smooth.history.points[300]).toEqual({ observation: "measured", second: 300, value: 15 });
  expect(smooth.history.points[599]?.second).toBe(599);
  expect([smooth.peak, smooth.maximum, smooth.rate(input.samples[0])]).toEqual([15, 20, 10]);
  const raw = projectOutputRates(input, { unit: "tokens", window: 1 });
  expect([raw.peak, raw.maximum, raw.rate(input.samples[300])]).toEqual([30, 36, 30]);
  const bytes = projectOutputRates(input, { unit: "bytes", window: 1 });
  expect([bytes.peak, bytes.maximum, bytes.rate(input.samples[300])]).toEqual([120, 144, 120]);
  expect(projectOutputRates(input, { unit: "bytes", window: 30 }).maximum).toBe(80);
});
it("preserves fractional rates, measured zero and collector fixed-divisor startup values", () => {
  const view = projectOutputRates(history(), { unit: "tokens", window: 30 });
  expect(view.rate({ rawBytesPerSecond: 13, smoothBytesPerSecond: 2.75 })).toBe(0.6875);
  expect(view.rate({ rawBytesPerSecond: 120, smoothBytesPerSecond: 4 })).toBe(1);
  expect(view.rate({ rawBytesPerSecond: 0, smoothBytesPerSecond: 0 })).toBe(0);
  expect(projectOutputRates(null, { unit: "tokens", window: 30 })).toMatchObject({
    history: { kind: "waiting" },
    maximum: 20,
    peak: null,
  });
});
it("rejects malformed history rather than sorting, deduplicating or repairing facts", () => {
  const input = history();
  expect(() =>
    projectOutputRates(
      { ...input, samples: input.samples.slice(1) },
      { unit: "tokens", window: 30 },
    ),
  ).toThrow("600 consecutive");
  for (const patch of [
    { second: 0 },
    { rawBytesPerSecond: -1 },
    { smoothBytesPerSecond: Infinity },
  ]) {
    const samples = input.samples.map((point, i) => (i === 2 ? { ...point, ...patch } : point));
    expect(() =>
      projectOutputRates({ ...input, samples }, { unit: "tokens", window: 30 }),
    ).toThrow();
  }
});
