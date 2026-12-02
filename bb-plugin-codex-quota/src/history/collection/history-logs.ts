import { lstat, unlink } from "node:fs/promises";
import nodePath from "node:path";
import type { HistoryDatabase } from "../storage/history-storage.js";

const { join } = nodePath;
const DAY = 86_400_000;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const names = (date: string) => [`events-v1-${date}.jsonl`, `confirmations-v1-${date}.jsonl`];
const absent = (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "ENOENT";
// This reserved metadata key is not a filename. Neutral numeric fields keep it out of
// source backlog and invalid-record queries. Its stamp stores the next unchecked date.
const DISCOVERY = "@collector-discovery-v1";
export const collectorDiscoveryProgress = function collectorDiscoveryProgress(db: HistoryDatabase) {
  const saved = db.prepare("SELECT stamp FROM collector_sources WHERE name=?").get(DISCOVERY) as
    | {
        stamp: string;
      }
    | undefined;
  if (saved) {
    return saved.stamp;
  }
  return (
    db.prepare("SELECT first_observed FROM collector_meta WHERE id=1").get() as {
      first_observed: string;
    }
  ).first_observed.slice(0, 10);
};
const olderDates = function olderDates(db: HistoryDatabase, now: number) {
  const start = Date.parse(`${collectorDiscoveryProgress(db)}T00:00:00Z`);
  const cutoff = day(now - 45 * DAY);
  return Array.from({ length: 14 }, (_, n) => day(start + n * DAY)).filter((date) => date < cutoff);
};
/** Advance only after both owned sources on every date in this slice are drained or absent.
 * An interrupted request can replay the slice from its committed per-source offsets. */
export const completeCollectorDiscovery = function completeCollectorDiscovery(
  db: HistoryDatabase,
  now: number,
  pending: Set<string>,
) {
  const dates = olderDates(db, now);
  if (dates.length && !dates.flatMap(names).some((name) => pending.has(name))) {
    const next = day(Date.parse(dates.at(-1) + "T00:00:00Z") + DAY);
    db.prepare("INSERT OR REPLACE INTO collector_sources VALUES (?, '', 0, ?, 0, 0, '', 0, 0)").run(
      DISCOVERY,
      next,
    );
  }
  return collectorDiscoveryProgress(db) < day(now - 45 * DAY);
};
const retentionCursor = function retentionCursor(db: HistoryDatabase) {
  const meta = db.prepare("SELECT first_observed FROM collector_meta WHERE id=1").get() as {
    first_observed: string;
  };
  db.prepare("INSERT OR IGNORE INTO collector_log_retention VALUES (1,?)").run(
    meta.first_observed.slice(0, 10),
  );
  return (
    db.prepare("SELECT date FROM collector_log_retention WHERE id=1").get() as {
      date: string;
    }
  ).date;
};
/** Deterministic daily names bound discovery without a directory or transcript scan. */
export const collectorLogNames = function collectorLogNames(db: HistoryDatabase, now: number) {
  const recent = Array.from({ length: 47 }, (_, n) => names(day(now - n * DAY))).flat();
  const aging = olderDates(db, now).flatMap(names);
  const events = [
    "events-v1.jsonl",
    ...new Set([...aging, ...recent].filter((n) => n.startsWith("events"))),
  ];
  const confirmations = [
    "confirmations-v1.jsonl",
    ...new Set([...aging, ...recent].filter((n) => n.startsWith("confirmations"))),
  ];
  events.unshift("events-legacy-retained-v1.jsonl");
  confirmations.unshift("confirmations-legacy-retained-v1.jsonl");
  return [...events, ...confirmations];
};
export const pruneCollectorLogs = async function pruneCollectorLogs(
  db: HistoryDatabase,
  directory: string,
  now: number,
  signal: AbortSignal,
) {
  let date = retentionCursor(db);
  const cutoff = day(now - 45 * DAY);
  const prune = async function prune(name: string): Promise<boolean> {
    signal.throwIfAborted();
    const path = join(directory, name);
    let stat;
    try {
      stat = await lstat(path);
    } catch (error) {
      if (absent(error)) {
        return true;
      }
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Collector source unavailable");
    }
    const source = db.prepare("SELECT * FROM collector_sources WHERE name=?").get(name) as
      | { identity: string; stamp: string; offset: number; dropping: number; invalid: number }
      | undefined;
    if (
      !source ||
      source.identity !== `${stat.dev}:${stat.ino}` ||
      source.stamp !== `${stat.mtimeMs}:${stat.ctimeMs}` ||
      source.offset !== stat.size ||
      source.dropping
    ) {
      return false;
    }
    // Current writers only append to today's partition. Old partitions have been indexed fully.
    await unlink(path);
    db.transaction(() => {
      db.prepare("UPDATE history_counters SET invalid_records=invalid_records+? WHERE id=1").run(
        source.invalid,
      );
      db.prepare("DELETE FROM collector_sources WHERE name=?").run(name);
    });
    return true;
  };

  const pruneDates = async function pruneDates(remaining: number): Promise<void> {
    if (date >= cutoff || remaining === 0) {
      return;
    }
    const [events, confirmations] = names(date);
    const eventsReady = await prune(events);
    const confirmationsReady = await prune(confirmations);
    if (!eventsReady || !confirmationsReady) {
      return;
    }
    date = day(Date.parse(date + "T00:00:00Z") + DAY);
    db.prepare("UPDATE collector_log_retention SET date=? WHERE id=1").run(date);
    await pruneDates(remaining - 1);
  };
  if (date < cutoff) {
    await pruneDates(14);
  }
  // Legacy writers do not obey partition ownership. Never rewrite or delete their shared files.
  const hasLegacyLog = async function hasLegacyLog(name: string): Promise<boolean> {
    try {
      const stat = await lstat(join(directory, name));
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("Collector source unavailable");
      }
      return true;
    } catch (error) {
      if (!absent(error)) {
        throw error;
      }
    }
    return false;
  };
  const legacyEvents = await hasLegacyLog("events-v1.jsonl");
  const legacyConfirmations = await hasLegacyLog("confirmations-v1.jsonl");
  return { legacyLogsPending: legacyEvents || legacyConfirmations, pending: date < cutoff };
};
