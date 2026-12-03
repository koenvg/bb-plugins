import { uncertainTotals } from "../import/import-uncertain.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { effectiveRetentionState } from "../storage/history-retention.js";
import { aggregateDays, queryScope, scopeFilter } from "./calendar-aggregation.js";
import type { CalendarAggregate, CalendarDayCache } from "./calendar-aggregation.js";
import { readCoverage } from "../collection/history-coverage.js";
import { calendarDays, dayBoundary, latestStart, shiftDate } from "./calendar-time.js";
import {
  checkedCount,
  calendarQuerySchema,
  calendarReportSchema,
  calendarUnavailable,
} from "./calendar-contract.js";
import type { CalendarQuery, CalendarReport, CalendarSnapshot } from "./calendar-contract.js";
import { historyObserved } from "../storage/history-projection.js";
import { calendarMoney, moneyColumns } from "./calendar-money.js";
import type { MoneyAggregate } from "./calendar-money.js";
import { comparisonReasons } from "./calendar-comparison.js";
const excludedUsage = function excludedUsage(db: HistoryDatabase, query: CalendarQuery) {
  let filter = "1=1";
  let values: string[] = [];
  if (query.scope.kind === "workspace") {
    filter = "c.workspace=?";
    values = [query.scope.workspace];
  } else if (query.scope.kind === "thread") {
    filter = "c.verified_thread=?";
    values = [query.scope.threadId];
  }
  const missingIdentity = query.group === "thread" && query.scope.kind === "host";
  const statement = db.prepare(
    `SELECT coalesce(sum(c.total),0) AS total FROM usage_compact c WHERE ${filter} AND c.occurred_at>=? AND c.occurred_at<? AND (c.accepted=0${missingIdentity ? " OR c.verified_thread IS NULL" : ""})`,
  );
  return { statement, values };
};

const prepareRange = function prepareRange(
  db: HistoryDatabase,
  query: CalendarQuery,
  now: number,
  retention: ReturnType<typeof effectiveRetentionState>,
) {
  const latest = latestStart(now, query.timezone);
  const observedAt = new Date(now).toISOString();
  const boundaries = calendarDays(query.startDate, query.timezone);
  const {
    0: { start },
  } = boundaries;
  const end = boundaries[29].end < observedAt ? boundaries[29].end : observedAt;
  if (!retention.compact_cutoff || start < retention.compact_cutoff || query.startDate > latest) {
    return { ok: false as const, report: calendarUnavailable("range-unavailable") };
  }
  if (!retention.backfill_done) {
    return { ok: false as const, report: calendarUnavailable("storage-unavailable") };
  }
  // Never expose stale exact bindings while catalog delivery or re-resolution is incomplete.
  const receipt = db
    .prepare("SELECT generation,complete,backfilled,revision FROM identity_receipt WHERE id=1")
    .get() as {
    generation: number;
    complete: number;
    backfilled: number;
    revision: number;
  };
  const identityPending =
    !receipt.backfilled ||
    !!db.prepare("SELECT 1 FROM identity_usage WHERE revision<? LIMIT 1").get(receipt.revision);
  let identity: "unknown" | "partial" | "complete" = "unknown";
  if (receipt.generation) {
    identity = receipt.complete ? "complete" : "partial";
  }
  if (query.group === "thread" && (identity !== "complete" || identityPending)) {
    return { ok: false as const, report: calendarUnavailable("identity-unavailable") };
  }
  const scope = queryScope(query);
  return {
    boundaries,
    end,
    identity,
    identityPending,
    latest,
    observedAt,
    ok: true as const,
    scope,
    start,
  };
};
const buildRangeSnapshot = function buildRangeSnapshot(
  db: HistoryDatabase,
  query: CalendarQuery,
  retention: ReturnType<typeof effectiveRetentionState>,
  prepared: Extract<ReturnType<typeof prepareRange>, { ok: true }>,
  totalsDays: CalendarAggregate[],
): CalendarSnapshot {
  const { boundaries, end, identity, identityPending, latest, observedAt, scope, start } = prepared;
  const filter = scopeFilter({ ...scope, group: query.group });
  const { statement: excludedStatement, values: excludedValues } = excludedUsage(db, query);
  const days: CalendarSnapshot["days"] = boundaries.map((day) => {
    const recorded = totalsDays.find((row) => row.date === day.date);
    const fullCoverage = readCoverage(db, { end: day.end, start: day.start, ...scope });
    const coverage =
      day.end > observedAt
        ? { ...fullCoverage, state: "incomplete" as const, zero: false }
        : fullCoverage;
    const dayEnd = day.end < end ? day.end : end;
    const excludedTokens = checkedCount(
      (
        excludedStatement.get(...excludedValues, day.start, dayEnd) as {
          total: number;
        }
      ).total,
    );
    const uncertain = query.includeUncertain
      ? uncertainTotals(
          db,
          day.start,
          dayEnd,
          query.scope.kind === "workspace" ? query.scope.workspace : undefined,
        )
      : undefined;
    return {
      activeEntities: recorded?.activeEntities ?? 0,
      classes:
        !recorded || recorded.detailMissing
          ? { state: "unavailable" }
          : {
              cacheRead: recorded.cacheRead,
              cacheWrite: recorded.cacheWrite,
              input: recorded.input,
              output: recorded.output,
              reasoning: recorded.reasoning,
              state: "available",
            },
      coverage: uncertain?.records
        ? { ...coverage, state: "incomplete" as const, uncertain: true, zero: false }
        : coverage,
      date: day.date,
      excludedTokens,
      modelCosts: recorded?.modelCosts,
      models: recorded?.models ?? { named: [], otherTokens: 0 },
      money: calendarMoney(
        recorded ?? { capturedCost: 0, events: 0, pricedEntities: 0, pricedEvents: 0 },
      ),
      totalTokens: recorded?.totalTokens ?? 0,
      ...(uncertain ? { uncertain } : {}),
    };
  });
  const entity = query.group === "thread" ? "c.verified_thread" : "c.workspace";
  const summary = db
    .prepare(
      `SELECT coalesce(sum(c.total),0) AS totalTokens,count(DISTINCT ${entity}) AS activeEntities,${moneyColumns(entity)} FROM usage_compact c WHERE c.accepted=1 AND ${filter.sql} AND c.occurred_at>=? AND c.occurred_at<?`,
    )
    .get(...filter.values, start, end) as {
    totalTokens: number;
    activeEntities: number;
  } & MoneyAggregate;
  checkedCount(summary.totalTokens);
  checkedCount(summary.activeEntities);
  const inactive = days.every((day) => day.coverage.zero);
  const anyUsage = days.some((day) => day.activeEntities > 0 || (day.uncertain?.records ?? 0) > 0);
  let observedState: CalendarSnapshot["state"] = anyUsage ? "partial" : "unknown";
  if (inactive) {
    observedState = "observed-inactivity";
  }
  const value: CalendarSnapshot = {
    capture: historyObserved(db) ? "observed" : "unconfirmed",
    compactFrom: retention.compact_cutoff,
    days,
    identity,
    identityPending,
    next: shiftDate(query.startDate, 30) <= latest,
    observedAt,
    previous:
      dayBoundary(shiftDate(query.startDate, -30), query.timezone) >= retention.compact_cutoff,
    query,
    ranking: [],
    reason: "ok",
    state: observedState,
    summary: {
      ...(query.includeUncertain
        ? {
            uncertain: uncertainTotals(
              db,
              start,
              end,
              query.scope.kind === "workspace" ? query.scope.workspace : undefined,
            ),
          }
        : {}),
      activeEntities: summary.activeEntities,
      excludedTokens: checkedCount(days.reduce((n, day) => n + day.excludedTokens, 0)),
      money: calendarMoney(summary),
      totalTokens: summary.totalTokens,
    },
    truncated: false,
  };
  return value;
};
const readRange = async function readRange(
  db: HistoryDatabase,
  query: CalendarQuery,
  now: number,
  retention: ReturnType<typeof effectiveRetentionState>,
  options?: { signal?: AbortSignal; cache?: CalendarDayCache },
): Promise<CalendarReport> {
  const prepared = prepareRange(db, query, now, retention);
  if (!prepared.ok) {
    return prepared.report;
  }
  const totalsDays =
    prepared.start < prepared.end
      ? (
          await aggregateDays(
            db,
            {
              end: prepared.end,
              group: query.group,
              start: prepared.start,
              timezone: query.timezone,
              ...prepared.scope,
            },
            retention.detail_cutoff,
            { ...options, observedAt: prepared.observedAt },
          )
        ).filter((day) => day.events > 0)
      : [];
  options?.signal?.throwIfAborted();
  return buildRangeSnapshot(db, query, retention, prepared, totalsDays);
};
const buildPrior = function buildPrior(
  db: HistoryDatabase,
  priorQuery: CalendarQuery,
  range: CalendarReport,
): NonNullable<CalendarSnapshot["comparison"]>["prior"] {
  if (range.state === "unavailable") {
    return range;
  }
  const boundaries = calendarDays(priorQuery.startDate, priorQuery.timezone);
  const coverage = readCoverage(db, {
    end: boundaries[29].end,
    start: boundaries[0].start,
    ...queryScope(priorQuery),
  });
  return {
    capture: range.capture,
    coverage,
    identity: range.identity,
    identityPending: range.identityPending,
    state: range.state === "observed-inactivity" && !coverage.zero ? "unknown" : range.state,
    summary: range.summary,
  };
};
export const readCalendarReport = async function readCalendarReport(
  db: HistoryDatabase,
  input: CalendarQuery,
  now: number,
  options?: { signal?: AbortSignal; cache?: CalendarDayCache },
): Promise<CalendarReport> {
  const query = calendarQuerySchema.parse(input);
  const retention = effectiveRetentionState(db, now);
  const current = await readRange(db, query, now, retention, options);
  if (current.state !== "unavailable" && query.comparison) {
    options?.signal?.throwIfAborted();
    const priorQuery = { ...query, startDate: shiftDate(query.startDate, -30) };
    let prior: NonNullable<CalendarSnapshot["comparison"]>["prior"];
    try {
      prior = buildPrior(db, priorQuery, await readRange(db, priorQuery, now, retention, options));
    } catch (error) {
      if (options?.signal?.aborted) {
        throw error;
      }
      prior = { reason: "storage-unavailable", state: "unavailable" };
    }
    current.comparison = {
      observedAt: current.observedAt,
      percentage: null,
      prior,
      query: priorQuery,
      reasons: comparisonReasons(current, prior),
    };
  }
  return calendarReportSchema.parse(current);
};
