import type {
  CalendarQuery,
  CalendarSnapshot,
  CalendarMoney,
} from "../history/calendar/calendar-contract.js";
import { checkedCount } from "../history/calendar/calendar-contract.js";
import { safeCapturedSum } from "../history/calendar/calendar-money.js";
import { dayBoundary, latestStart, shiftDate } from "../history/calendar/calendar-time.js";
import { compactRetentionCutoff } from "../history/storage/retention-policy.js";
import type { MachineReports } from "./machines-contract.js";
import { mergeDayModels } from "../history/calendar/calendar-models.js";
import { mergeModelCosts } from "../history/calendar/calendar-model-costs.js";

type Day = CalendarSnapshot["days"][number];
const sum = function sum(values: number[]): number {
  let total = 0;
  for (const value of values) {
    total = checkedCount(total + value);
  }
  return total;
};
const emptyMoney: CalendarMoney = {
  capturedCost: null,
  pricedEntities: 0,
  pricedRecords: 0,
  reason: "missing-prices",
  records: 0,
  state: "unavailable",
};
const uncovered: Day["coverage"] = {
  backlog: false,
  omissions: 0,
  pauses: 0,
  recoveryGap: false,
  state: "uncovered",
  truncated: false,
  uncertain: false,
  writerActive: false,
  zero: false,
};
const money = function money(values: CalendarMoney[]): CalendarMoney {
  const records = sum(values.map((value) => value.records));
  const pricedRecords = sum(values.map((value) => value.pricedRecords));
  const cost =
    values.some((value) => value.reason === "unsafe-sum") || !pricedRecords
      ? null
      : safeCapturedSum(values.reduce((total, value) => total + (value.capturedCost ?? 0), 0));
  const pricedState = pricedRecords === records ? "available" : "partial";
  const priceCoverage = pricedRecords < records || !records ? "missing-prices" : "ok";
  return {
    capturedCost: cost,
    pricedEntities: sum(values.map((value) => value.pricedEntities)),
    pricedRecords,
    reason: pricedRecords && cost === null ? "unsafe-sum" : priceCoverage,
    records,
    state: cost === null ? "unavailable" : pricedState,
  };
};
const coverage = function coverage(
  values: Day["coverage"][],
  incomplete: boolean,
): Day["coverage"] {
  const zero = !incomplete && values.length > 0 && values.every((value) => value.zero);
  const incompleteCoverage =
    incomplete ||
    values.some((value) => ["incomplete", "uncovered", "unavailable"].includes(value.state));
  const observedCoverage = incompleteCoverage ? "incomplete" : "observed";
  return {
    backlog: incomplete || values.some((value) => value.backlog),
    omissions: sum(values.map((value) => value.omissions)),
    pauses: sum(values.map((value) => value.pauses)),
    recoveryGap: values.some((value) => value.recoveryGap),
    state: zero ? "observed-inactivity" : observedCoverage,
    truncated: values.some((value) => value.truncated),
    uncertain: values.some((value) => value.uncertain),
    writerActive: !incomplete && values.every((value) => value.writerActive),
    zero,
  };
};
export interface NavigationBounds {
  compactCutoff: string;
  latest: string;
}
export const navigationBounds = function navigationBounds(
  now: number,
  timezone: string,
): NavigationBounds {
  return {
    compactCutoff: compactRetentionCutoff(now),
    latest: latestStart(now, timezone),
  };
};
const cachedNavigation = function cachedNavigation(
  report: CalendarSnapshot,
  query: CalendarQuery,
  bounds: NavigationBounds,
): { next: boolean; previous: boolean } {
  const compactFrom =
    report.compactFrom > bounds.compactCutoff ? report.compactFrom : bounds.compactCutoff;
  return {
    next: shiftDate(query.startDate, 30) <= bounds.latest,
    previous: dayBoundary(shiftDate(query.startDate, -30), query.timezone) >= compactFrom,
  };
};
export interface CombinedReport {
  query: CalendarQuery;
  days: Day[];
  observedAt: string;
  previous: boolean;
  next: boolean;
  summary: {
    totalTokens: number;
    capturedCost: number | null;
    pricedRecords: number;
    records: number;
    uncertainTokens: number;
    excludedTokens: number;
  };
  incomplete: boolean;
}
/** Merge only recorded machine usage. Account feeds never enter these totals.
 * Cached dates are aligned by their actual calendar date, not array position.
 */
export const combineReports = function combineReports(
  input: MachineReports,
  query: CalendarQuery,
  bounds?: NavigationBounds,
): CombinedReport | null {
  for (const row of input.machines) {
    if (row.report.state === "unavailable") {
      continue;
    }
    const actual = row.report.query;
    if (
      actual.group !== query.group ||
      actual.timezone !== query.timezone ||
      actual.includeUncertain !== query.includeUncertain ||
      !!actual.comparison !== !!query.comparison ||
      JSON.stringify(actual.scope) !== JSON.stringify(query.scope) ||
      (!row.cached && actual.startDate !== query.startDate)
    ) {
      throw new Error("Report query mismatch");
    }
  }
  const available = input.machines.flatMap((row) =>
    row.report.state === "unavailable" ? [] : [{ ...row, report: row.report }],
  );
  if (!available.length) {
    return null;
  }
  const incomplete =
    input.truncated ||
    available.length !== input.machines.length ||
    available.some((row) => row.cached || row.preparation.state === "pending");
  const days = Array.from({ length: 30 }, (_, index) => {
    const date = shiftDate(query.startDate, index);
    const values = available.map(
      (row) =>
        row.report.days.find((day) => day.date === date) ?? {
          activeEntities: 0,
          classes: { state: "unavailable" as const },
          coverage: uncovered,
          date,
          excludedTokens: 0,
          money: emptyMoney,
          totalTokens: 0,
        },
    );
    const classes =
      values.some((value) => value.classes.state === "available") &&
      values.every((value) => value.classes.state === "available" || value.totalTokens === 0)
        ? {
            cacheRead: sum(
              values.map((value) =>
                value.classes.state === "available" ? value.classes.cacheRead : 0,
              ),
            ),
            cacheWrite: sum(
              values.map((value) =>
                value.classes.state === "available" ? value.classes.cacheWrite : 0,
              ),
            ),
            input: sum(
              values.map((value) =>
                value.classes.state === "available" ? value.classes.input : 0,
              ),
            ),
            output: sum(
              values.map((value) =>
                value.classes.state === "available" ? value.classes.output : 0,
              ),
            ),
            reasoning: sum(
              values.map((value) =>
                value.classes.state === "available" ? value.classes.reasoning : 0,
              ),
            ),
            state: "available" as const,
          }
        : { state: "unavailable" as const };
    return {
      activeEntities: sum(values.map((value) => value.activeEntities)),
      classes,
      coverage: coverage(
        values.map((value) => value.coverage),
        incomplete,
      ),
      date,
      excludedTokens: sum(values.map((value) => value.excludedTokens)),
      modelCosts: mergeModelCosts(values),
      models: mergeDayModels(values),
      money: money(values.map((value) => value.money)),
      totalTokens: sum(values.map((value) => value.totalTokens)),
      ...(query.includeUncertain
        ? {
            uncertain: {
              records: sum(
                values.map((value) => ("uncertain" in value ? (value.uncertain?.records ?? 0) : 0)),
              ),
              totalTokens: sum(
                values.map((value) =>
                  "uncertain" in value ? (value.uncertain?.totalTokens ?? 0) : 0,
                ),
              ),
            },
          }
        : {}),
    };
  });
  for (const day of days) {
    sum([day.totalTokens, day.uncertain?.totalTokens ?? 0]);
  }
  sum(days.flatMap((day) => [day.totalTokens, day.uncertain?.totalTokens ?? 0]));
  const totalMoney = money(days.map((day) => day.money));
  let { observedAt } = available[0].report;
  for (const { report } of available) {
    const { observedAt: reportObservedAt } = report;
    if (reportObservedAt < observedAt) {
      observedAt = reportObservedAt;
    }
  }
  const resolvedBounds = bounds ?? navigationBounds(Date.now(), query.timezone);
  const navigation = available.map((row) =>
    row.cached
      ? cachedNavigation(row.report, query, resolvedBounds)
      : { next: row.report.next, previous: row.report.previous },
  );
  return {
    days,
    incomplete,
    next: navigation.some((entry) => entry.next),
    observedAt,
    previous: navigation.some((entry) => entry.previous),
    query,
    summary: {
      capturedCost: totalMoney.capturedCost,
      excludedTokens: sum(days.map((day) => day.excludedTokens)),
      pricedRecords: totalMoney.pricedRecords,
      records: totalMoney.records,
      totalTokens: sum(days.map((day) => day.totalTokens)),
      uncertainTokens: sum(days.map((day) => day.uncertain?.totalTokens ?? 0)),
    },
  };
};
