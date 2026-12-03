import { z } from "zod";

export const MODEL_LIMIT = 8;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const modelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((model) =>
    [...model].every((character) => {
      const point = character.codePointAt(0) ?? 0;
      return point >= 32 && point !== 127;
    }),
  );
const modelRow = z.object({ model: modelIdSchema, totalTokens: count.positive() }).strict();
export const modelTotal = function modelTotal(value: {
  named: { totalTokens: number }[];
  otherTokens: number;
}): number {
  return value.named.reduce((total, row) => total + row.totalTokens, value.otherTokens);
};

export const dayModelsSchema = z
  .object({
    named: z.array(modelRow).max(MODEL_LIMIT),
    otherTokens: count,
  })
  .strict()
  .refine(
    (value) => new Set(value.named.map((row) => row.model)).size === value.named.length,
    "Duplicate model",
  )
  .refine((value) => Number.isSafeInteger(modelTotal(value)), "Unsafe model total");
export type DayModels = z.infer<typeof dayModelsSchema>;
interface ModelDay {
  totalTokens: number;
  coverage?: { zero: boolean };
  models?: DayModels;
}
export const compareId = (a: string, b: string) => {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let n = 0; n < Math.min(left.length, right.length); n += 1) {
    if (left[n] !== right[n]) {
      return left[n] - right[n];
    }
  }
  return left.length - right.length;
};
const safeTotal = function safeTotal(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Model total unavailable");
  }
  return value;
};
export const mergeDayModels = function mergeDayModels(days: readonly ModelDay[]): DayModels {
  const totals = new Map<string, number>();
  let otherTokens = 0;
  for (const day of days) {
    if (day.models && modelTotal(day.models) > day.totalTokens) {
      throw new Error("Model attribution exceeds recorded tokens");
    }
    otherTokens = safeTotal(otherTokens + (day.models?.otherTokens ?? 0));
    for (const row of day.models?.named ?? []) {
      totals.set(row.model, safeTotal((totals.get(row.model) ?? 0) + row.totalTokens));
    }
  }
  const ranked = [...totals].toSorted((a, b) => b[1] - a[1] || compareId(a[0], b[0]));
  for (const [, tokens] of ranked.slice(MODEL_LIMIT)) {
    otherTokens = safeTotal(otherTokens + tokens);
  }
  return dayModelsSchema.parse({
    named: ranked.slice(0, MODEL_LIMIT).map(([model, totalTokens]) => ({ model, totalTokens })),
    otherTokens,
  });
};
const palette = [
  "light-dark(#3b6df0, #6ea0ff)",
  "light-dark(#109876, #3dd6a8)",
  "light-dark(#d9822b, #f4b252)",
  "light-dark(#7c5ce6, #a78bfa)",
  "light-dark(#e05272, #fb7898)",
  "light-dark(#0e96c7, #4cc9f0)",
  "light-dark(#65a30d, #9ae048)",
  "light-dark(#c044a8, #e879cf)",
];
const modelHash = function modelHash(model: string): number {
  let hash = 2_166_136_261;
  for (const byte of new TextEncoder().encode(model)) {
    // oxlint-disable-next-line no-bitwise -- FNV-1a requires XOR to preserve existing model colors.
    hash = Math.imul(hash ^ byte, 16_777_619);
  }
  // oxlint-disable-next-line no-bitwise -- Preserve the existing 32-bit hash avalanche mix.
  const mixed = hash ^ (hash >>> 16);
  return mixed < 0 ? mixed + 2 ** 32 : mixed;
};
export const modelColor = function modelColor(model: string): string {
  return palette[modelHash(model) % palette.length];
};
export const assignModelColors = function assignModelColors(
  models: readonly string[],
): Map<string, string> {
  const assigned = new Map<string, string>();
  const used = new Set<number>();
  for (const model of models) {
    if (assigned.has(model)) {
      continue;
    }
    let slot = modelHash(model) % palette.length;
    if (used.size < palette.length) {
      while (used.has(slot)) {
        slot = (slot + 1) % palette.length;
      }
    }
    used.add(slot);
    assigned.set(model, palette[slot]);
  }
  return assigned;
};
export const bucketColor = function bucketColor(
  base: "other" | "unknown",
  taken: ReadonlySet<string>,
): string {
  const start = modelHash(base) % palette.length;
  for (let step = 0; step < palette.length; step += 1) {
    const candidate = palette[(start + step) % palette.length];
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return palette[start];
};
export interface ModelSeries {
  key: string;
  label: string;
  color: string;
  model?: string;
}
export const projectTokenModels = function projectTokenModels(days: readonly ModelDay[]) {
  const totals = new Map<string, bigint>();
  for (const day of days) {
    for (const row of day.models?.named ?? []) {
      totals.set(row.model, (totals.get(row.model) ?? 0n) + BigInt(row.totalTokens));
    }
  }
  const selected = [...totals]
    .toSorted((a, b) => {
      if (a[1] === b[1]) {
        return compareId(a[0], b[0]);
      }
      return a[1] > b[1] ? -1 : 1;
    })
    .slice(0, MODEL_LIMIT)
    .map(([model]) => model)
    .toSorted(compareId);
  const colors = assignModelColors(selected);
  const usedColors = new Set(colors.values());
  const series: ModelSeries[] = selected.map((model, index) => ({
    color: colors.get(model) ?? modelColor(model),
    key: `m${index}`,
    label: model,
    model,
  }));
  const facts = days.map((day) => {
    const values: Record<string, number | null> = {};
    let other = day.models?.otherTokens ?? 0;
    const known = safeTotal(day.models ? modelTotal(day.models) : 0);
    if (known > day.totalTokens) {
      throw new Error("Model attribution exceeds recorded tokens");
    }
    for (const row of day.models?.named ?? []) {
      if (!selected.includes(row.model)) {
        other = safeTotal(other + row.totalTokens);
      }
    }
    for (const item of series) {
      values[item.key] =
        day.models?.named.find((row) => row.model === item.model)?.totalTokens ?? 0;
    }
    values.other = other;
    values.unknown = day.totalTokens - known;
    if (!day.totalTokens && !day.coverage?.zero) {
      for (const name of Object.keys(values)) {
        values[name] = null;
      }
    }
    return values;
  });
  for (const base of ["other", "unknown"] as const) {
    if (facts.some((day) => (day[base] ?? 0) > 0)) {
      const color = bucketColor(base, usedColors);
      usedColors.add(color);
      series.push({
        color,
        key: base,
        label: base === "other" ? "Other models" : "Unknown model",
      });
    }
  }
  const keys = new Set(series.map((item) => item.key));
  return {
    facts: facts.map((values) =>
      Object.fromEntries(Object.entries(values).filter(([name]) => keys.has(name))),
    ),
    series,
  };
};
