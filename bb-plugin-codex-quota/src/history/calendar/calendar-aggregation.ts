import { setImmediate as yieldTurn } from "node:timers/promises";
import { metadataColumns } from "../storage/usage-metadata.js";
import type { HistoryDatabase, SqlValue } from "../storage/history-storage.js";
import { compareId, MODEL_LIMIT, dayModelsSchema } from "./calendar-models.js";
import type { DayModels } from "./calendar-models.js";
import { calendarDays, localDate } from "./calendar-time.js";
import { checkedCount } from "./calendar-contract.js";
import type { CalendarQuery } from "./calendar-contract.js";
import { canonicalInterval } from "../collection/history-coverage.js";
import { safeCapturedSum, eligiblePrice } from "./calendar-money.js";
import { capturedSubtotal, dayModelCostsSchema } from "./calendar-model-costs.js";
import type { DayModelCosts } from "./calendar-model-costs.js";

export const scopeFilter = function scopeFilter(query: {
  workspace?: string;
  verifiedThread?: string;
  group?: "workspace" | "thread";
}) {
  const clauses = [];
  const values: string[] = [];
  if (query.workspace) {
    clauses.push("c.workspace=?");
    values.push(query.workspace);
  }
  if (query.verifiedThread) {
    clauses.push("c.verified_thread=?");
    values.push(query.verifiedThread);
  }
  if (query.group === "thread") {
    clauses.push("c.verified_thread IS NOT NULL");
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "1=1", values };
};
export const queryScope = function queryScope(query: CalendarQuery) {
  if (query.scope.kind === "workspace") {
    return { workspace: query.scope.workspace };
  }
  if (query.scope.kind === "thread") {
    return { verifiedThread: query.scope.threadId };
  }
  return {};
};
export interface CalendarAggregate {
  date: string;
  models: DayModels;
  modelCosts: DayModelCosts;
  totalTokens: number;
  capturedCost: number | null;
  pricedEvents: number;
  events: number;
  pricedEntities: number;
  activeEntities: number;
  detailMissing: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface AggregateQuery {
  start: string;
  end: string;
  timezone: string;
  workspace?: string;
  verifiedThread?: string;
  group?: "workspace" | "thread";
}
export interface CalendarDayCache {
  get: (key: string) => CalendarAggregate | undefined;
  set: (key: string, value: CalendarAggregate) => void;
}
interface RawEventRow {
  entity: string | null;
  missing: number;
  native: number;
  payload: string | null;
  price: number | null;
  total: number;
}
interface ModelBucket {
  price: number;
  priced: number;
  records: number;
  tokens: number;
}
const YIELD_ROW_BATCH = 4000;
const createAccumulator = () => ({
  activeEntities: new Set<string>(),
  cacheRead: 0,
  cacheWrite: 0,
  capturedCost: 0,
  detailMissing: 0,
  events: 0,
  input: 0,
  models: new Map<string, ModelBucket>(),
  output: 0,
  pricedEntities: new Set<string>(),
  pricedEvents: 0,
  reasoning: 0,
  totalTokens: 0,
  unknown: { price: 0, priced: 0, records: 0, tokens: 0 },
});
const addRow = function addRow(acc: ReturnType<typeof createAccumulator>, row: RawEventRow) {
  acc.events += 1;
  acc.totalTokens += row.total;
  if (row.entity !== null) {
    acc.activeEntities.add(row.entity);
  }
  const { price } = row;
  if (price !== null) {
    acc.capturedCost += price;
    acc.pricedEvents += 1;
    if (row.entity !== null) {
      acc.pricedEntities.add(row.entity);
    }
  }
  if (row.missing) {
    acc.detailMissing += 1;
  }
  let model: string | null = null;
  if (row.payload !== null) {
    const parsed = JSON.parse(row.payload) as Record<string, unknown>;
    const rawModel = parsed.model;
    if (rawModel !== null && rawModel !== undefined) {
      if (typeof rawModel !== "string") {
        throw new TypeError("Calendar model unavailable");
      }
      if (!(row.native && rawModel === "unavailable")) {
        model = rawModel;
      }
    }
    if (typeof parsed.inputTokens === "number") {
      acc.input += parsed.inputTokens;
    }
    if (typeof parsed.outputTokens === "number") {
      acc.output += parsed.outputTokens;
    }
    if (typeof parsed.reasoningTokens === "number") {
      acc.reasoning += parsed.reasoningTokens;
    }
    if (typeof parsed.cacheReadTokens === "number") {
      acc.cacheRead += parsed.cacheReadTokens;
    }
    if (typeof parsed.cacheWriteTokens === "number") {
      acc.cacheWrite += parsed.cacheWriteTokens;
    }
  }
  let bucket: ModelBucket;
  if (model === null) {
    bucket = acc.unknown;
  } else {
    const existing = acc.models.get(model);
    if (existing) {
      bucket = existing;
    } else {
      bucket = { price: 0, priced: 0, records: 0, tokens: 0 };
      acc.models.set(model, bucket);
    }
  }
  bucket.tokens += row.total;
  bucket.records += 1;
  if (price !== null) {
    bucket.priced += 1;
    bucket.price += price;
  }
};
const rankPrice = (bucket: ModelBucket) =>
  bucket.priced > 0 && bucket.price <= Number.MAX_SAFE_INTEGER ? bucket.price : null;
const finalizeDay = function finalizeDay(
  date: string,
  acc: ReturnType<typeof createAccumulator>,
): CalendarAggregate {
  const tokenEntries = [...acc.models.entries()]
    .filter(([, bucket]) => bucket.tokens > 0)
    .toSorted((a, b) => b[1].tokens - a[1].tokens || compareId(a[0], b[0]));
  let knownTokens = 0;
  for (const [, bucket] of tokenEntries) {
    knownTokens = checkedCount(knownTokens + bucket.tokens);
  }
  const named: DayModels["named"] = [];
  let namedTokens = 0;
  for (const [model, bucket] of tokenEntries.slice(0, MODEL_LIMIT)) {
    const tokens = checkedCount(bucket.tokens);
    namedTokens = checkedCount(namedTokens + tokens);
    named.push({ model, totalTokens: tokens });
  }
  const models = dayModelsSchema.parse({ named, otherTokens: knownTokens - namedTokens });
  const costEntries = [...acc.models.entries()].toSorted((a, b) => {
    const left = rankPrice(a[1]);
    const right = rankPrice(b[1]);
    if (left !== null && right !== null) {
      return right - left || compareId(a[0], b[0]);
    }
    if (left !== null) {
      return -1;
    }
    if (right !== null) {
      return 1;
    }
    return compareId(a[0], b[0]);
  });
  const costNamed: DayModelCosts["named"] = costEntries
    .slice(0, MODEL_LIMIT)
    .map(([model, bucket]) => ({
      model,
      money: capturedSubtotal(bucket.price, bucket.records, bucket.priced),
    }));
  let otherPrice = 0;
  let otherRecords = 0;
  let otherPriced = 0;
  for (const [, bucket] of costEntries.slice(MODEL_LIMIT)) {
    otherPrice += bucket.price;
    otherRecords += bucket.records;
    otherPriced += bucket.priced;
  }
  const modelCosts = dayModelCostsSchema.parse({
    named: costNamed,
    other:
      otherRecords > 0
        ? capturedSubtotal(otherPrice, otherRecords, otherPriced)
        : capturedSubtotal(null, 0, 0),
    unknown:
      acc.unknown.records > 0
        ? capturedSubtotal(acc.unknown.price, acc.unknown.records, acc.unknown.priced)
        : capturedSubtotal(null, 0, 0),
  });
  const totalTokens = checkedCount(acc.totalTokens);
  const pricedEvents = checkedCount(acc.pricedEvents);
  const events = checkedCount(acc.events);
  const pricedEntities = checkedCount(acc.pricedEntities.size);
  const activeEntities = checkedCount(acc.activeEntities.size);
  const detailMissing = checkedCount(acc.detailMissing);
  if (!detailMissing) {
    checkedCount(acc.input);
    checkedCount(acc.output);
    checkedCount(acc.reasoning);
    checkedCount(acc.cacheRead);
    checkedCount(acc.cacheWrite);
  }
  return {
    activeEntities,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    capturedCost: events === 0 ? null : safeCapturedSum(acc.capturedCost),
    date,
    detailMissing,
    events,
    input: acc.input,
    modelCosts,
    models,
    output: acc.output,
    pricedEntities,
    pricedEvents,
    reasoning: acc.reasoning,
    totalTokens,
  };
};
const prepareDayReader = function prepareDayReader(
  db: HistoryDatabase,
  query: AggregateQuery,
  detailCutoff: string,
) {
  const interval = canonicalInterval(query.start, query.end, 32);
  const filter = scopeFilter(query);
  const first = localDate(Date.parse(interval.start), query.timezone);
  const last = localDate(Date.parse(interval.end) - 1, query.timezone);
  const count =
    Math.round((Date.parse(last + "T00:00:00Z") - Date.parse(first + "T00:00:00Z")) / 86_400_000) +
    1;
  const entity = query.group === "thread" ? "c.verified_thread" : "c.workspace";
  const metadata = metadataColumns(db);
  const detailStatement = db.prepare(
    `SELECT c.total,${entity} AS entity,CASE WHEN ${eligiblePrice} THEN c.captured_cost END AS price,CASE WHEN ${metadata.missing} THEN 1 ELSE 0 END AS missing,CASE WHEN ${metadata.native} THEN 1 ELSE 0 END AS native,e.payload FROM usage_compact c ${metadata.join} LEFT JOIN usage_events e ON e.event_id=c.event_id AND c.detail_available=1 AND c.occurred_at>=? WHERE c.accepted=1 AND ${filter.sql} AND c.occurred_at>=? AND c.occurred_at<?`,
  );
  const expiredStatement = db.prepare(
    `SELECT c.total,${entity} AS entity,CASE WHEN ${eligiblePrice} THEN c.captured_cost END AS price,1 AS missing,0 AS native,NULL AS payload FROM usage_compact c WHERE c.accepted=1 AND ${filter.sql} AND c.occurred_at>=? AND c.occurred_at<?`,
  );
  const rowsForDay = (dayStart: string, dayEnd: string): Iterable<RawEventRow> => {
    const expired = dayEnd <= detailCutoff;
    const statement = expired ? expiredStatement : detailStatement;
    const params: SqlValue[] = expired
      ? [...filter.values, dayStart, dayEnd]
      : [detailCutoff, ...filter.values, dayStart, dayEnd];
    return (
      statement.iterate ? statement.iterate(...params) : statement.all(...params)
    ) as Iterable<RawEventRow>;
  };
  return {
    days: calendarDays(first, query.timezone, count),
    interval,
    rowsForDay,
  };
};
const dayCacheKey = function dayCacheKey(
  query: AggregateQuery,
  day: { date: string; start: string; end: string },
  detailCutoff: string,
) {
  let detailKey = detailCutoff;
  if (detailCutoff <= day.start) {
    detailKey = "all";
  } else if (detailCutoff >= day.end) {
    detailKey = "none";
  }
  return JSON.stringify([
    query.group ?? "workspace",
    query.workspace ?? null,
    query.verifiedThread ?? null,
    query.timezone,
    day.date,
    day.start,
    day.end,
    detailKey,
  ]);
};
const resolveDayWindow = function resolveDayWindow(
  day: { date: string; start: string; end: string },
  interval: { start: string; end: string },
  query: AggregateQuery,
  detailCutoff: string,
  observedAt: string | undefined,
  hasCache: boolean,
) {
  const dayStart = day.start < interval.start ? interval.start : day.start;
  const dayEnd = day.end > interval.end ? interval.end : day.end;
  const completeDay =
    dayStart === day.start &&
    dayEnd === day.end &&
    observedAt !== undefined &&
    day.end <= observedAt;
  const key = completeDay && hasCache ? dayCacheKey(query, day, detailCutoff) : null;
  return { dayEnd, dayStart, key };
};
/** Fixed number of indexed SQL scans. Streams per-day JSON parse and yields so worker heartbeats stay responsive. */
export const aggregateDays = async function aggregateDays(
  db: HistoryDatabase,
  query: AggregateQuery,
  detailCutoff: string,
  options?: {
    signal?: AbortSignal;
    cache?: CalendarDayCache;
    observedAt?: string;
  },
): Promise<CalendarAggregate[]> {
  const { signal, cache, observedAt } = options ?? {};
  const checkAbort = () => {
    signal?.throwIfAborted();
  };
  const { days, interval, rowsForDay } = prepareDayReader(db, query, detailCutoff);
  const results: CalendarAggregate[] = [];
  for (const day of days) {
    checkAbort();
    const { dayStart, dayEnd, key } = resolveDayWindow(
      day,
      interval,
      query,
      detailCutoff,
      observedAt,
      cache !== undefined,
    );
    const cached = key ? cache?.get(key) : undefined;
    if (cached) {
      results.push(cached);
      continue;
    }
    const acc = createAccumulator();
    let seen = 0;
    for (const row of rowsForDay(dayStart, dayEnd)) {
      addRow(acc, row);
      seen += 1;
      if (seen % YIELD_ROW_BATCH === 0) {
        checkAbort();
        // oxlint-disable-next-line no-await-in-loop -- Cooperative yield inside long SQLite scan.
        await yieldTurn();
        checkAbort();
      }
    }
    const aggregated = finalizeDay(day.date, acc);
    if (key) {
      cache?.set(key, aggregated);
    }
    results.push(aggregated);
    // oxlint-disable-next-line no-await-in-loop -- Cooperative yield between days keeps worker heartbeats alive.
    await yieldTurn();
    checkAbort();
  }
  return results;
};
