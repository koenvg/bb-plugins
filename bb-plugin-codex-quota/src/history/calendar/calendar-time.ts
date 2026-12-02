// Calendar arithmetic uses date labels. UTC instants are only used at timezone boundaries.
export const validTimezone = function validTimezone(value: string): boolean {
  if (!value || value.length > 100 || /^[+-]/u.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
};
export const validDate = function validDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
};
export const shiftDate = function shiftDate(date: string, days: number): string {
  if (!validDate(date) || !Number.isSafeInteger(days) || Math.abs(days) > 366) {
    throw new Error("Calendar date unavailable");
  }
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  const result = value.toISOString().slice(0, 10);
  if (!validDate(result)) {
    throw new Error("Calendar date unavailable");
  }
  return result;
};
const dateFromParts = function dateFromParts(parts: Intl.DateTimeFormatPart[]): string {
  const part = (type: "year" | "month" | "day") => {
    const value = parts.find((entry) => entry.type === type)?.value;
    if (value === undefined) {
      throw new Error(`Calendar date is missing ${type}.`);
    }
    return value;
  };
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
};
export const localDate = function localDate(instant: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    calendar: "iso8601",
    day: "2-digit",
    month: "2-digit",
    numberingSystem: "latn",
    timeZone: timezone,
    year: "numeric",
  }).formatToParts(instant);
  return dateFromParts(parts);
};
export const dayBoundary = function dayBoundary(date: string, timezone: string): string {
  if (!validDate(date) || !validTimezone(timezone)) {
    throw new Error("Calendar boundary unavailable");
  }
  const nominal = Date.parse(`${date}T00:00:00Z`);
  // Find the first real instant belonging to this local date. Midnight can be skipped or repeated.
  const format = new Intl.DateTimeFormat("en-CA", {
    calendar: "iso8601",
    day: "2-digit",
    month: "2-digit",
    numberingSystem: "latn",
    timeZone: timezone,
    year: "numeric",
  });
  const label = (n: number) => dateFromParts(format.formatToParts(n));
  let low = nominal - 48 * 3_600_000;
  let high = nominal + 48 * 3_600_000;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (label(middle) < date) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  if (label(low) !== date) {
    throw new Error("Calendar date unavailable");
  }
  return new Date(low).toISOString();
};
export const latestStart = function latestStart(now: number, timezone: string): string {
  return shiftDate(localDate(now, timezone), -29);
};
export const calendarDays = function calendarDays(startDate: string, timezone: string, count = 30) {
  if (!Number.isInteger(count) || count < 1 || count > 34) {
    throw new Error("Calendar range unavailable");
  }
  const boundaries = Array.from({ length: count + 1 }, (_, n) =>
    dayBoundary(shiftDate(startDate, n), timezone),
  );
  return boundaries
    .slice(0, -1)
    .map((start, n) => ({ date: shiftDate(startDate, n), end: boundaries[n + 1], start }));
};
