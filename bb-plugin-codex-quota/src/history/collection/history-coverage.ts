import { z } from "zod";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { readImportCoverage } from "../import/import-coverage.js";

const kinds = [
  "writer-active",
  "observed-inactivity",
  "imported",
  "omission",
  "uncertain",
  "backlog",
] as const;
const negativeKinds = new Set<string>(["omission", "uncertain", "backlog"]);
const utcInstant = z.iso.datetime({ offset: true });
export const canonicalInterval = function canonicalInterval(
  start: string,
  end: string,
  maximumDays?: number,
) {
  const first = Date.parse(utcInstant.parse(start));
  const last = Date.parse(utcInstant.parse(end));
  if (last <= first || (maximumDays !== undefined && last - first > maximumDays * 86_400_000)) {
    throw new Error("History range unavailable");
  }
  return { end: new Date(last).toISOString(), start: new Date(first).toISOString() };
};
export const coverageEvidenceSchema = z
  .object({
    end: utcInstant,
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
    kind: z.enum(kinds),
    start: utcInstant,
    threadId: z
      .string()
      .regex(/^thr_[A-Za-z0-9_-]{1,124}$/u)
      .nullable(),
    workspace: z.string().min(1).max(16_384).nullable(),
  })
  .strict()
  .refine((value) => Date.parse(value.start) < Date.parse(value.end));
export type CoverageEvidence = z.infer<typeof coverageEvidenceSchema>;
/** Verified adapters and typed fixtures only. No discovery or transcript access. */
export const recordCoverage = function recordCoverage(
  db: HistoryDatabase,
  input: CoverageEvidence,
) {
  const value = coverageEvidenceSchema.parse(input);
  const interval = canonicalInterval(value.start, value.end);
  db.prepare("INSERT OR IGNORE INTO history_coverage VALUES (?,?,?,?,?,?)").run(
    value.id,
    value.workspace,
    value.threadId,
    interval.start,
    interval.end,
    value.kind,
  );
};
export type HistoryScope =
  | {
      kind: "host";
    }
  | {
      kind: "workspace";
      workspace: string;
    }
  | {
      kind: "thread";
      verifiedThread: string;
      workspace?: string;
    };
export interface CoverageQuery {
  start: string;
  end: string;
  workspace?: string;
  verifiedThread?: string;
}
export const historyScope = function historyScope(
  query: Pick<CoverageQuery, "workspace" | "verifiedThread">,
): HistoryScope {
  if (query.verifiedThread) {
    return { kind: "thread", verifiedThread: query.verifiedThread, workspace: query.workspace };
  }
  return query.workspace ? { kind: "workspace", workspace: query.workspace } : { kind: "host" };
};
interface EvidenceRow {
  workspace: string | null;
  thread_id: string | null;
  started: string;
  ended: string;
  kind: string;
}
/** Interrupted or budget-limited ingestion has unknown original scope and instants.
 * It affects every retained interval on this host until a full reconciliation clears it. */
export const recordReconciliation = function recordReconciliation(
  db: HistoryDatabase,
  pending: boolean,
) {
  const retention = db.prepare("SELECT compact_cutoff FROM history_retention WHERE id=1").get() as {
    compact_cutoff: string;
  };
  db.prepare("INSERT OR REPLACE INTO history_reconciliation VALUES (1,?,?,?)").run(
    retention.compact_cutoff || "0000-01-01T00:00:00.000Z",
    "9999-12-31T23:59:59.999Z",
    pending ? 1 : 0,
  );
};
/** Keep an invalid source's past uncertainty after its log/progress row is retired. */
export const recordSourceUncertainty = function recordSourceUncertainty(
  db: HistoryDatabase,
  id: string,
  observedAt: number,
) {
  const retention = db.prepare("SELECT compact_cutoff FROM history_retention WHERE id=1").get() as {
    compact_cutoff: string;
  };
  const start = retention.compact_cutoff || "0000-01-01T00:00:00.000Z";
  const end = new Date(observedAt).toISOString();
  if (start >= end) {
    return;
  }
  recordCoverage(db, { end, id, kind: "uncertain", start, threadId: null, workspace: null });
};
const evidenceScope = function evidenceScope(scope: HistoryScope) {
  if (scope.kind === "host") {
    return { sql: "1=1", values: [] as string[] };
  }
  if (scope.kind === "workspace") {
    return {
      sql: "thread_id IS NULL AND (workspace IS NULL OR workspace=?)",
      values: [scope.workspace],
    };
  }
  // If original workspace is not established, broader negative evidence remains uncertain.
  // It must not certify zero by guessing that this thread belongs to a different workspace.
  return scope.workspace
    ? {
        sql: "thread_id=? OR (thread_id IS NULL AND (workspace IS NULL OR workspace=?))",
        values: [scope.verifiedThread, scope.workspace],
      }
    : { sql: "thread_id=? OR thread_id IS NULL", values: [scope.verifiedThread] };
};
const positiveApplies = function positiveApplies(row: EvidenceRow, scope: HistoryScope) {
  if (scope.kind === "host") {
    return row.workspace === null && row.thread_id === null;
  }
  if (scope.kind === "workspace") {
    return row.workspace === scope.workspace && row.thread_id === null;
  }
  return row.thread_id === scope.verifiedThread;
};
const persistedCoverageSignals = function persistedCoverageSignals(
  db: HistoryDatabase,
  start: string,
  end: string,
) {
  const pauses = db
    .prepare(
      "SELECT id FROM collector_pauses WHERE started<? AND (ended IS NULL OR ended>?) LIMIT 1001",
    )
    .all(end, start);
  const recovery = !!db
    .prepare("SELECT id FROM history_recovery WHERE started<? AND ended>? LIMIT 1")
    .get(end, start);
  const retention = db
    .prepare("SELECT backfill_done,compact_cutoff FROM history_retention WHERE id=1")
    .get() as {
    backfill_done: number;
    compact_cutoff: string;
  };
  const reconciliation = !!db
    .prepare(
      "SELECT id FROM history_reconciliation WHERE pending=1 AND started<? AND ended>? LIMIT 1",
    )
    .get(end, start);
  const nativeLayout =
    (
      db.prepare("PRAGMA user_version").get() as {
        user_version: number;
      }
    ).user_version >= 5;
  const nativePending =
    nativeLayout &&
    (!!db.prepare("SELECT id FROM native_discovery WHERE pending=1 LIMIT 1").get() ||
      !!db
        .prepare(
          "SELECT name FROM native_sources WHERE identity='' OR (offset<size AND coalesce(json_extract(context,'$.awaitingGrowth'),0)=0 AND coalesce(json_extract(context,'$.oversizedLine'),0)=0 AND coalesce(json_extract(context,'$.stalled'),0)=0) LIMIT 1",
        )
        .get());
  const nativeUncertain =
    nativeLayout &&
    (!!db.prepare("SELECT id FROM native_discovery WHERE incomplete=1 LIMIT 1").get() ||
      !!db.prepare("SELECT name FROM native_sources WHERE incomplete=1 LIMIT 1").get() ||
      !!db
        .prepare("SELECT response_key FROM usage_response_owners WHERE native_conflicted=1 LIMIT 1")
        .get());
  const sourcePending = !!db
    .prepare("SELECT name FROM collector_sources WHERE offset<size OR dropping=1 LIMIT 1")
    .get();
  const sourceUncertain = !!db
    .prepare("SELECT name FROM collector_sources WHERE invalid>0 LIMIT 1")
    .get();
  const legacyPending = !!db
    .prepare("SELECT id FROM history_legacy_pending WHERE pending=1 LIMIT 1")
    .get();
  return {
    compactCutoff: retention.compact_cutoff,
    pauses,
    persistedBacklog:
      nativePending || legacyPending || !retention.backfill_done || reconciliation || sourcePending,
    recovery,
    sourceUncertain: nativeUncertain || sourceUncertain,
  };
};
const eventCoverage = function eventCoverage(
  db: HistoryDatabase,
  scope: HistoryScope,
  start: string,
  end: string,
) {
  let eventFilter;
  if (scope.kind === "host") {
    eventFilter = { sql: "1=1", values: [] as string[] };
  } else if (scope.kind === "workspace") {
    eventFilter = { sql: "workspace=?", values: [scope.workspace] };
  } else {
    eventFilter = { sql: "verified_thread=?", values: [scope.verifiedThread] };
  }
  const hasEvents = !!db
    .prepare(`SELECT event_id FROM usage_compact WHERE ${eventFilter.sql}
    AND occurred_at>=? AND occurred_at<? LIMIT 1`)
    .get(...eventFilter.values, start, end);
  const hasObserved =
    hasEvents &&
    !!db
      .prepare(`SELECT event_id FROM usage_compact WHERE ${eventFilter.sql}
    AND provenance='observed' AND occurred_at>=? AND occurred_at<? LIMIT 1`)
      .get(...eventFilter.values, start, end);
  return { hasEvents, hasObserved };
};
const coverageState = function coverageState(
  expired: boolean,
  incomplete: boolean,
  inactivity: boolean,
  hasImportEvidence: () => boolean,
  hasEvents: boolean,
) {
  let state:
    | "unavailable"
    | "incomplete"
    | "observed-inactivity"
    | "imported"
    | "observed"
    | "uncovered";
  if (expired) {
    state = "unavailable";
  } else if (incomplete) {
    state = "incomplete";
  } else if (inactivity) {
    state = "observed-inactivity";
  } else if (hasImportEvidence()) {
    state = "imported";
  } else {
    state = hasEvents ? "observed" : "uncovered";
  }
  return state;
};
/** Single coverage authority: evidence, source progress, pauses and recovery are read together. */
export const readCoverage = function readCoverage(db: HistoryDatabase, query: CoverageQuery) {
  const { start, end } = canonicalInterval(query.start, query.end, 32);
  const scope = historyScope(query);
  const filter = evidenceScope(scope);
  const rows = db
    .prepare(`SELECT workspace,thread_id,started,ended,kind FROM history_coverage
    WHERE (${filter.sql}) AND started<? AND ended>? ORDER BY started,id LIMIT 1001`)
    .all(...filter.values, end, start) as EvidenceRow[];
  const { pauses, recovery, compactCutoff, persistedBacklog, sourceUncertain } =
    persistedCoverageSignals(db, start, end);
  const expired = start < compactCutoff;
  const imported = readImportCoverage(db, start, end, scope);
  const backlog =
    persistedBacklog || imported.pending || rows.some((row) => row.kind === "backlog");
  const truncated = imported.truncated || rows.length > 1000 || pauses.length > 1000;
  const incomplete =
    imported.uncertain ||
    recovery ||
    pauses.length > 0 ||
    rows.some((row) => negativeKinds.has(row.kind)) ||
    backlog ||
    sourceUncertain ||
    truncated;
  const { hasEvents, hasObserved } = eventCoverage(db, scope, start, end);
  const covers = function covers(kind: string): boolean {
    let cursor = start;
    for (const row of rows) {
      if (row.kind !== kind || !positiveApplies(row, scope)) {
        continue;
      }
      if (row.started > cursor) {
        return false;
      }
      if (row.ended > cursor) {
        cursor = row.ended;
      }
      if (cursor >= end) {
        return true;
      }
    }
    return false;
  };
  const inactivity = !hasEvents && !incomplete && covers("observed-inactivity");
  const state = coverageState(
    expired,
    incomplete,
    inactivity,
    () => imported.imported || covers("imported") || (hasEvents && !hasObserved),
    hasEvents,
  );
  return {
    backlog,
    omissions: imported.omissions + rows.filter((row) => row.kind === "omission").length,
    pauses: Math.min(pauses.length, 1000),
    recoveryGap: recovery,
    state,
    truncated,
    uncertain:
      imported.uncertain ||
      sourceUncertain ||
      rows.some((row) => row.kind === "uncertain") ||
      (scope.kind === "thread" &&
        !scope.workspace &&
        rows.some(
          (row) => row.workspace !== null && row.thread_id === null && negativeKinds.has(row.kind),
        )),
    writerActive: covers("writer-active"),
    zero: inactivity && !expired,
  };
};
