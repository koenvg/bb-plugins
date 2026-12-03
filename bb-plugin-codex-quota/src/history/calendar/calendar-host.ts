import type { HistoryDatabaseFactory } from "../storage/history-storage.js";
import { withRetainedHistory, retainedHistoryReason } from "../storage/retained-history.js";
import { calendarQuerySchema, calendarUnavailable } from "./calendar-contract.js";
import type { CalendarQuery, CalendarReport } from "./calendar-contract.js";
import type { CalendarAggregate, CalendarDayCache } from "./calendar-aggregation.js";
import { readCalendarReport } from "./calendar-report.js";

const MAX_CACHED_DAYS = 180;
export interface HostDayCache {
  forFile: (stamp: string) => CalendarDayCache;
  clear: () => void;
}
export const createHostDayCache = function createHostDayCache(): HostDayCache {
  let currentStamp = "";
  const entries = new Map<string, CalendarAggregate>();
  return {
    clear() {
      currentStamp = "";
      entries.clear();
    },
    forFile(stamp: string): CalendarDayCache {
      if (stamp !== currentStamp) {
        currentStamp = stamp;
        entries.clear();
      }
      return {
        get(key: string) {
          const hit = entries.get(key);
          if (!hit) {
            return undefined;
          }
          entries.delete(key);
          entries.set(key, hit);
          return hit;
        },
        set(key: string, value: CalendarAggregate) {
          entries.delete(key);
          entries.set(key, value);
          while (entries.size > MAX_CACHED_DAYS) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) {
              break;
            }
            entries.delete(oldest);
          }
        },
      };
    },
  };
};
/** Read-only report path. Validates control but changes no collector assets/control, metadata discovery, imports or account calls. */
export const readHostCalendar = async function readHostCalendar(
  context: { signal: AbortSignal; dataDir: string; calendar: CalendarQuery },
  deps: {
    storage?: () => Promise<HistoryDatabaseFactory | null>;
    now?: () => number;
    dayCache?: HostDayCache;
  },
): Promise<CalendarReport> {
  const { signal } = context;
  if (signal.aborted) {
    return calendarUnavailable("selection-changed");
  }
  try {
    const query = calendarQuerySchema.parse(context.calendar);
    return await withRetainedHistory(context, deps, true, async (db, meta) => {
      // A deferred read transaction holds one SQLite snapshot without a writer reservation.
      db.exec("BEGIN");
      try {
        let cache: CalendarDayCache | undefined;
        if (deps.dayCache) {
          // Acquire the SHARED read lock before reading the header change counter so cached days match this snapshot.
          db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
          const stamp = await meta.snapshotStamp();
          if (stamp) {
            cache = deps.dayCache.forFile(stamp);
          }
        }
        const report = await readCalendarReport(db, query, (deps.now ?? Date.now)(), {
          cache,
          signal,
        });
        db.exec("COMMIT");
        return report;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  } catch (error) {
    return calendarUnavailable(retainedHistoryReason(error, signal));
  }
};
