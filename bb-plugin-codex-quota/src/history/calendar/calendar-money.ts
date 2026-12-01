import type { CalendarMoney } from "./calendar-contract.js";

export interface MoneyAggregate {
  capturedCost: number | null;
  pricedEvents: number;
  events: number;
  pricedEntities: number;
}
// Matches the original canonical capture/import price contract. Never consult model prices.
export const eligiblePrice =
  "typeof(c.captured_cost) IN ('integer','real') AND c.captured_cost>0 AND c.captured_cost<=1e9";
export const moneyColumns = function moneyColumns(entity: string): string {
  return `sum(CASE WHEN ${eligiblePrice} THEN c.captured_cost ELSE 0.0 END) AS capturedCost,
    count(CASE WHEN ${eligiblePrice} THEN 1 END) AS pricedEvents,count(*) AS events,
    count(DISTINCT CASE WHEN ${eligiblePrice} THEN ${entity} END) AS pricedEntities`;
};
export const safeCapturedSum = function safeCapturedSum(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
};
export const calendarMoney = function calendarMoney(row: MoneyAggregate): CalendarMoney {
  const counts = {
    pricedEntities: row.pricedEntities,
    pricedRecords: row.pricedEvents,
    records: row.events,
  };
  if (!row.pricedEvents) {
    return { ...counts, capturedCost: null, reason: "missing-prices", state: "unavailable" };
  }
  const capturedCost = safeCapturedSum(row.capturedCost);
  if (capturedCost === null || capturedCost === 0) {
    return { ...counts, capturedCost: null, reason: "unsafe-sum", state: "unavailable" };
  }
  return {
    ...counts,
    capturedCost,
    reason: row.pricedEvents === row.events ? "ok" : "missing-prices",
    state: row.pricedEvents === row.events ? "available" : "partial",
  };
};
