import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { forEachSerial } from "../../serial.js";
import { createHash } from "node:crypto";
import type { HistoryDatabase } from "./history-storage.js";
import { parseCompact } from "../collection/usage-record.js";
import { projectCompactRecord } from "./history-projection.js";
import { collectorLogNames, completeCollectorDiscovery } from "../collection/history-logs.js";
import { recordReconciliation, recordSourceUncertainty } from "../collection/history-coverage.js";

export interface IngestOptions {
  signal: AbortSignal;
  bytes?: number;
  rows?: number;
  bodyRead?: () => void;
  now?: number;
  recoveryFloor?: string;
  legacyOnly?: boolean;
}
interface Progress {
  identity: string;
  size: number;
  stamp: string;
  offset: number;
  dropping: number;
  edge: string;
  invalid: number;
  stalled: number;
}
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const MAX_LINE = 64 * 1024;
export const reconcileCollector = async function reconcileCollector(
  db: HistoryDatabase,
  directory: string,
  options: IngestOptions,
): Promise<boolean> {
  let bytesLeft =
    Math.max(128 * 1024, Math.min(options.bytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024)) - 256;
  let rowsLeft = Math.min(options.rows ?? 500, 500);
  const pending = new Set<string>();
  options.signal.throwIfAborted();
  if (!options.legacyOnly) {
    recordReconciliation(db, true);
  }
  const sources = options.legacyOnly
    ? [
        "events-legacy-retained-v1.jsonl",
        "events-v1.jsonl",
        "confirmations-legacy-retained-v1.jsonl",
        "confirmations-v1.jsonl",
      ]
    : collectorLogNames(db, options.now ?? Date.now());
  const ingestSource = async (name: string): Promise<void> => {
    options.signal.throwIfAborted();
    let file;
    try {
      file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return;
      }
    }
    if (!file) {
      throw new Error("Collector source unavailable");
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) {
        throw new Error("Collector source unavailable");
      }
      const identity = `${stat.dev}:${stat.ino}`;
      const stamp = `${stat.mtimeMs}:${stat.ctimeMs}`;
      const saved = db.prepare("SELECT * FROM collector_sources WHERE name=?").get(name) as
        | Progress
        | undefined;
      if (
        saved &&
        saved.identity === identity &&
        saved.size === stat.size &&
        saved.stamp === stamp &&
        (saved.offset === stat.size || saved.stalled === 1)
      ) {
        if (saved.offset < stat.size || saved.dropping === 1) {
          pending.add(name);
        }
        return;
      }
      if (bytesLeft <= 0 || rowsLeft <= 0) {
        if (stat.size > 0) {
          pending.add(name);
        }
        return;
      }
      let offset = saved?.offset ?? 0;
      let dropping = saved?.dropping ?? 0;
      if (
        saved &&
        (saved.identity !== identity ||
          stat.size < saved.size ||
          (stat.size === saved.size && stamp !== saved.stamp))
      ) {
        offset = 0;
        dropping = 0;
      }
      // A boundary digest catches same-inode rewrites before accepting an append.
      if (saved && offset > 0) {
        options.bodyRead?.();
        const edge = Buffer.alloc(Math.min(64, offset));
        await file.read(edge, 0, edge.length, offset - edge.length);
        bytesLeft -= edge.length;
        if (hash(edge) !== saved.edge) {
          offset = 0;
          dropping = 0;
        }
      }
      const bytes = Buffer.alloc(Math.max(0, Math.min(bytesLeft, stat.size - offset)));
      if (!bytes.length) {
        if (offset < stat.size) {
          pending.add(name);
        }
        return;
      }
      options.bodyRead?.();
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      bytesLeft -= bytesRead;
      const chunk = bytes.subarray(0, bytesRead);
      let consumed = 0;
      let stalled = 0;
      let invalid = saved?.invalid ?? 0;
      const records: NonNullable<ReturnType<typeof parseCompact>>[] = [];
      while (consumed < chunk.length && rowsLeft > 0) {
        const end = chunk.indexOf(10, consumed);
        if (end < 0) {
          if (dropping || chunk.length - consumed >= MAX_LINE) {
            if (!dropping) {
              invalid += 1;
            }
            dropping = 1;
            consumed = chunk.length;
          } else if (offset + bytesRead === stat.size) {
            stalled = 1;
          }
          break;
        }
        rowsLeft -= 1;
        if (dropping) {
          dropping = 0;
        } else if (end - consumed > MAX_LINE) {
          invalid += 1;
        } else {
          const parsed = parseCompact(
            chunk.subarray(consumed, end).toString("utf8"),
            name.startsWith("confirmations"),
          );
          if (parsed) {
            records.push(parsed);
          } else {
            invalid += 1;
          }
        }
        consumed = end + 1;
      }
      options.signal.throwIfAborted();
      const next = offset + consumed;
      const edge = Buffer.alloc(Math.min(64, next));
      if (edge.length) {
        options.bodyRead?.();
        await file.read(edge, 0, edge.length, next - edge.length);
      }
      const after = await file.stat();
      if (
        after.ino !== stat.ino ||
        after.size < stat.size ||
        (after.size === stat.size &&
          (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs))
      ) {
        pending.add(name);
        return;
      }
      // Progress and all accepted projections commit together. No partial source bodies persist.
      db.transaction(() => {
        for (const record of records) {
          if (
            "workspace" in record &&
            options.recoveryFloor &&
            (record.provenance !== "observed" || record.occurredAt < options.recoveryFloor)
          ) {
            continue;
          }
          projectCompactRecord(db, record);
        }
        if (invalid > (saved?.invalid ?? 0)) {
          recordSourceUncertainty(
            db,
            `source-${hash(Buffer.from(`${name}:${identity}:${invalid}`))}`,
            options.now ?? Date.now(),
          );
        }
        db.prepare("INSERT OR REPLACE INTO collector_sources VALUES (?,?,?,?,?,?,?,?,?)").run(
          name,
          identity,
          stat.size,
          stamp,
          next,
          dropping,
          hash(edge),
          invalid,
          stalled,
        );
      });
      if (next < stat.size || dropping === 1) {
        pending.add(name);
      }
    } finally {
      await file.close();
    }
  };
  await forEachSerial(sources, ingestSource);
  options.signal.throwIfAborted();
  const discoveryPending =
    !options.legacyOnly && completeCollectorDiscovery(db, options.now ?? Date.now(), pending);
  const backlog = pending.size > 0 || discoveryPending;
  if (!options.legacyOnly) {
    recordReconciliation(db, backlog);
  }
  return backlog;
};
