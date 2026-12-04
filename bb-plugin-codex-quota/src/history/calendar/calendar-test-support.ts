import type { CalendarQuery, CalendarSnapshot } from "./calendar-contract.js";
import { shiftDate } from "./calendar-time.js";
import { comparisonReasons } from "./calendar-comparison.js";
// Synthetic inputs for public RPC/React tests only. No source or account data.
export const calendarSnapshot = function calendarSnapshot(
  query: CalendarQuery,
  now = Date.parse("2026-10-01T12:00:00Z"),
): CalendarSnapshot {
  const uncovered = {
    backlog: false,
    omissions: 0,
    pauses: 0,
    recoveryGap: false,
    state: "uncovered" as const,
    truncated: false,
    uncertain: false,
    writerActive: false,
    zero: false,
  };
  const recorded = { ...uncovered, state: "observed" as const };
  const emptyMoney = {
    capturedCost: null,
    pricedEntities: 0,
    pricedRecords: 0,
    reason: "missing-prices" as const,
    records: 0,
    state: "unavailable" as const,
  };
  const value: CalendarSnapshot = {
    capture: "observed",
    compactFrom: "2026-06-22T00:00:00.000Z",
    days: Array.from({ length: 30 }, (_, n) => ({
      activeEntities: n === 14 ? 60 : 0,
      classes:
        n === 14
          ? {
              cacheRead: 200,
              cacheWrite: 0,
              input: 40,
              output: 360,
              reasoning: 100,
              state: "available",
            }
          : { state: "unavailable" },
      coverage: n === 14 ? recorded : uncovered,
      date: shiftDate(query.startDate, n),
      excludedTokens: n === 14 ? 2 : 0,
      money: { ...emptyMoney, records: n === 14 ? 60 : 0 },
      totalTokens: n === 14 ? 600 : 0,
    })),
    identity: "complete",
    identityPending: false,
    next: query.startDate < "2026-09-02",
    observedAt: new Date(now).toISOString(),
    previous: true,
    query,
    ranking: [],
    reason: "ok",
    state: "partial",
    summary: {
      activeEntities: 60,
      excludedTokens: 2,
      money: { ...emptyMoney, records: 60 },
      totalTokens: 600,
    },
    truncated: false,
  };
  if (query.includeUncertain) {
    value.summary.uncertain = { records: 0, totalTokens: 0 };
    for (const day of value.days) {
      day.uncertain = { records: 0, totalTokens: 0 };
    }
  }
  if (query.comparison) {
    const priorQuery = { ...query, startDate: shiftDate(query.startDate, -30) };
    const range = calendarSnapshot({ ...priorQuery, comparison: false }, now);
    const prior = {
      capture: range.capture,
      coverage: range.days[14].coverage,
      identity: range.identity,
      identityPending: range.identityPending,
      state: range.state,
      summary: range.summary,
    };
    value.comparison = {
      observedAt: value.observedAt,
      percentage: null,
      prior,
      query: priorQuery,
      reasons: comparisonReasons(value, prior),
    };
  }
  return value;
};
export const calendarModelCostSnapshot = function calendarModelCostSnapshot(
  query: CalendarQuery,
): CalendarSnapshot {
  const view = calendarSnapshot(query);
  const { 14: day } = view.days;
  view.summary.excludedTokens = 0;
  day.excludedTokens = 0;
  day.money = {
    capturedCost: 323.7267296,
    pricedEntities: 3,
    pricedRecords: 8053,
    reason: "missing-prices",
    records: 8072,
    state: "partial",
  };
  const empty = {
    capturedCost: null,
    pricedRecords: 0,
    reason: "missing-prices" as const,
    records: 0,
    state: "unavailable" as const,
  };
  day.modelCosts = {
    named: [
      { model: "gpt5.5", money: { ...empty, records: 3 } },
      {
        model: "gpt6-astra",
        money: {
          capturedCost: 55.753468,
          pricedRecords: 360,
          reason: "ok",
          records: 360,
          state: "available",
        },
      },
      {
        model: "gpt6-sol",
        money: {
          capturedCost: 1.6619412,
          pricedRecords: 31,
          reason: "missing-prices",
          records: 35,
          state: "partial",
        },
      },
      {
        model: "gpt6.1-sol",
        money: {
          capturedCost: 266.3113204,
          pricedRecords: 7662,
          reason: "missing-prices",
          records: 7674,
          state: "partial",
        },
      },
    ],
    other: empty,
    unknown: empty,
  };
  view.summary.money = { ...day.money };
  return view;
};
// Empty unknown history is not zero. Inactivity fixtures contain no accepted usage.
export const calendarEmptySnapshot = function calendarEmptySnapshot(
  query: CalendarQuery,
  state: "unknown" | "observed-inactivity",
): CalendarSnapshot {
  const value = calendarSnapshot(query);
  const money = {
    capturedCost: null,
    pricedEntities: 0,
    pricedRecords: 0,
    reason: "missing-prices" as const,
    records: 0,
    state: "unavailable" as const,
  };
  const coverage = {
    ...value.days[0].coverage,
    state:
      state === "observed-inactivity" ? ("observed-inactivity" as const) : ("uncovered" as const),
    zero: state === "observed-inactivity",
  };
  value.state = state;
  value.summary = {
    ...(query.includeUncertain ? { uncertain: { records: 0, totalTokens: 0 } } : {}),
    activeEntities: 0,
    excludedTokens: 0,
    money,
    totalTokens: 0,
  };
  value.days = value.days.map((day) => ({
    ...day,
    activeEntities: 0,
    classes: { state: "unavailable" },
    coverage,
    excludedTokens: 0,
    money,
    totalTokens: 0,
  }));
  if (value.comparison) {
    value.comparison.prior = {
      capture: value.capture,
      coverage,
      identity: value.identity,
      identityPending: false,
      state,
      summary: value.summary,
    };
    value.comparison.reasons = comparisonReasons(value, value.comparison.prior);
  }
  return value;
};
// Tiny recorded totals beside a large day, with and without retained detail.
export const calendarMixedMagnitudeSnapshot = function calendarMixedMagnitudeSnapshot(
  query: CalendarQuery,
): CalendarSnapshot {
  const view = calendarEmptySnapshot(query, "unknown");
  for (const [index, totalTokens] of [
    [14, 1_000_000_000],
    [15, 4],
    [16, 1],
  ] as const) {
    const day = view.days[index];
    day.totalTokens = totalTokens;
    day.activeEntities = 1;
    day.money = { ...day.money, records: 1 };
    day.coverage = { ...day.coverage, state: "observed", zero: false };
    if (index !== 16) {
      day.classes = {
        cacheRead: totalTokens / 4,
        cacheWrite: totalTokens / 4,
        input: totalTokens / 4,
        output: totalTokens / 4,
        reasoning: 0,
        state: "available",
      };
      day.models = {
        named: [
          { model: "gpt-5.3-codex", totalTokens: totalTokens / 4 },
          { model: "gpt-5.4", totalTokens: (totalTokens * 3) / 4 },
        ],
        otherTokens: 0,
      };
    }
  }
  view.days[17].coverage = {
    ...view.days[17].coverage,
    state: "observed-inactivity",
    zero: true,
  };
  if (query.includeUncertain) {
    view.days[18].uncertain = { records: 1, totalTokens: 10_000_000 };
    view.summary.uncertain = { records: 1, totalTokens: 10_000_000 };
  }
  view.state = "partial";
  view.summary.totalTokens = 1_000_000_005;
  view.summary.activeEntities = 3;
  view.summary.money = { ...view.summary.money, records: 3 };
  return view;
};
