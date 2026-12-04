import { createHash } from "node:crypto";
import { z } from "zod";
import { calendarReportSchema } from "../history/calendar/calendar-contract.js";
import type { CalendarQuery, CalendarSnapshot } from "../history/calendar/calendar-contract.js";
import { dayBoundary, latestStart, shiftDate } from "../history/calendar/calendar-time.js";
import { retentionCutoffs } from "../history/storage/retention-policy.js";
import { forEachSerial } from "../serial.js";

export interface SummaryStorage {
  get: <T>(key: string) => Promise<T | undefined>;
  set: (key: string, value: unknown) => Promise<void>;
  delete: (key: string) => Promise<void>;
  list: (prefix?: string) => Promise<string[]>;
}
const prefix = "machine-summary-v1/";
const indexSchema = z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(8);
const digest = (query: CalendarQuery) =>
  createHash("sha256").update(JSON.stringify(query)).digest("hex");
const sameScope = (a: CalendarQuery, b: CalendarQuery) =>
  a.timezone === b.timezone &&
  a.group === b.group &&
  !!a.comparison === !!b.comparison &&
  a.includeUncertain === b.includeUncertain &&
  JSON.stringify(a.scope) === JSON.stringify(b.scope);
const overlapDays = (report: CalendarSnapshot, query: CalendarQuery): number => {
  const end = shiftDate(query.startDate, 29);
  let count = 0;
  for (const day of report.days) {
    if (day.date >= query.startDate && day.date <= end) {
      count += 1;
    }
  }
  return count;
};
const eligible = (report: CalendarSnapshot, query: CalendarQuery, clock: number) =>
  sameScope(report.query, query) &&
  query.startDate <= latestStart(clock, query.timezone) &&
  dayBoundary(query.startDate, query.timezone) >= retentionCutoffs(clock).compact &&
  dayBoundary(query.startDate, query.timezone) >= report.compactFrom &&
  overlapDays(report, query) > 0;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const decodeLegacyReport = function decodeLegacyReport(raw: unknown): unknown {
  const strip = (value: unknown, keys: string[]) => {
    if (!object(value)) {
      return value;
    }
    return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  };
  if (!object(raw)) {
    return raw;
  }
  const days = Array.isArray(raw.days)
    ? raw.days.map((value) => {
        const day = strip(value, ["speedTokens"]);
        if (!object(day) || !object(day.models)) {
          return day;
        }
        const models = strip(day.models, ["otherSpeedTokens"]) as Record<string, unknown>;
        if (Array.isArray(models.named)) {
          models.named = models.named.map((row) => strip(row, ["speedTokens"]));
        }
        return { ...day, models };
      })
    : raw.days;
  const comparison =
    object(raw.comparison) && object(raw.comparison.prior)
      ? {
          ...raw.comparison,
          prior: {
            ...raw.comparison.prior,
            ...(raw.comparison.prior.summary === undefined
              ? {}
              : { summary: strip(raw.comparison.prior.summary, ["speedTokens"]) }),
          },
        }
      : raw.comparison;
  return {
    ...raw,
    ...(raw.days === undefined ? {} : { days }),
    ...(raw.summary === undefined ? {} : { summary: strip(raw.summary, ["speedTokens"]) }),
    ...(raw.comparison === undefined ? {} : { comparison }),
  };
};

/** Serialized ownership includes physical expiry, not only filtering expired reads. */
export const createReportCache = function createReportCache(
  storage: SummaryStorage,
  now = Date.now,
) {
  let writes: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work);
    writes = run.then(
      () => null,
      () => null,
    );
    return run;
  };
  const pruneHost = async (hostId: string) => {
    const root = `${prefix}${hostId}/`;
    const keys = indexSchema.parse((await storage.get<unknown>(`${root}index`)) ?? []);
    const retained: { key: string; report: CalendarSnapshot }[] = [];
    const clock = now();
    const cutoff = retentionCutoffs(clock).compact;
    await forEachSerial(keys, async (key) => {
      const parsed = calendarReportSchema.safeParse(
        decodeLegacyReport(await storage.get<unknown>(root + key)),
      );
      const report = parsed.success && parsed.data.state !== "unavailable" ? parsed.data : null;
      if (
        !report ||
        Date.parse(report.observedAt) > clock + 60_000 ||
        dayBoundary(report.query.startDate, report.query.timezone) <
          (report.compactFrom > cutoff ? report.compactFrom : cutoff)
      ) {
        await storage.delete(root + key);
      } else {
        retained.push({ key, report });
      }
    });
    const indexKey = `${root}index`;
    await (retained.length
      ? storage.set(
          indexKey,
          retained.map((value) => value.key),
        )
      : storage.delete(indexKey));
    return retained;
  };
  const removeHost = async (hostId: string) => {
    const root = `${prefix}${hostId}/`;
    // The index is the durable reachability boundary when body deletion fails.
    await storage.set(`${root}index`, []);
    const allKeys = await storage.list(root);
    const keys = allKeys.filter((key) => key !== `${root}index`);
    await forEachSerial(keys, (key) => storage.delete(key));
    await storage.delete(`${root}index`);
  };
  return {
    pruneMachines(ids: Set<string>) {
      return serial(async () => {
        const entries = await storage.list(prefix);
        const hosts = new Set(entries.map((key) => key.slice(prefix.length).split("/")[0]));
        await forEachSerial(
          [...hosts].filter((hostId) => !ids.has(hostId)),
          removeHost,
        );
        await forEachSerial(ids, pruneHost);
      });
    },
    read(hostId: string, query: CalendarQuery): Promise<CalendarSnapshot | null> {
      return serial(async () => {
        const values = await pruneHost(hostId);
        const exact = digest(query);
        const clock = now();
        const candidates = values.filter(({ report }) => eligible(report, query, clock));
        candidates.sort(
          (a, b) =>
            Number(b.key === exact) - Number(a.key === exact) ||
            overlapDays(b.report, query) - overlapDays(a.report, query),
        );
        return candidates[0]?.report ?? null;
      });
    },
    remove(hostId: string, admit = () => true) {
      return serial(async () => {
        if (!admit()) {
          return;
        }
        await removeHost(hostId);
      });
    },
    removeQuery(hostId: string, query: CalendarQuery, admit = () => true) {
      return serial(async () => {
        if (!admit()) {
          return;
        }
        const root = `${prefix}${hostId}/`;
        const keys = indexSchema.parse((await storage.get<unknown>(`${root}index`)) ?? []);
        const remove: string[] = [];
        await forEachSerial(keys, async (key) => {
          const parsed = calendarReportSchema.safeParse(
            decodeLegacyReport(await storage.get<unknown>(root + key)),
          );
          if (
            !parsed.success ||
            parsed.data.state === "unavailable" ||
            eligible(parsed.data, query, now())
          ) {
            remove.push(key);
          }
        });
        if (!admit()) {
          return;
        }
        // Exclude invalid summaries durably even if deleting their bodies fails.
        await storage.set(
          `${root}index`,
          keys.filter((key) => !remove.includes(key)),
        );
        await forEachSerial(remove, (key) => storage.delete(root + key));
      });
    },
    save(hostId: string, report: CalendarSnapshot, admit = () => true) {
      return serial(async () => {
        if (!admit()) {
          return;
        }
        const parsed = calendarReportSchema.parse(report);
        if (parsed.state === "unavailable") {
          return;
        }
        const root = `${prefix}${hostId}/`;
        const key = digest(parsed.query);
        const retained = await pruneHost(hostId);
        const old = retained.map((value) => value.key);
        if (!admit()) {
          return;
        }
        const keys = [key, ...old.filter((entry) => entry !== key)].slice(0, 8);
        await storage.set(root + key, parsed);
        if (!admit()) {
          return;
        }
        await storage.set(`${root}index`, keys);
        await forEachSerial(
          old.filter((entry) => !keys.includes(entry)),
          (remove) => storage.delete(root + remove),
        );
        await pruneHost(hostId);
      });
    },
  };
};
