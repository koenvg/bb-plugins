import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import nodePath from "node:path";
import { forEachSerial } from "../../serial.js";
import { createHash } from "node:crypto";
import type { HistoryDatabase } from "./history-storage.js";
import { parseCompact } from "../collection/usage-record.js";
import { projectCompactRecord } from "./history-projection.js";
import { collectorLogNames, completeCollectorDiscovery } from "../collection/history-logs.js";
import { recordReconciliation, recordSourceUncertainty } from "../collection/history-coverage.js";

const { join } = nodePath;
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
type FileHandle = Awaited<ReturnType<typeof open>>;
interface Budget {
  bytes: number;
  rows: number;
}
type CompactRecord = NonNullable<ReturnType<typeof parseCompact>>;
const sourceCursor = async function sourceCursor(
  file: FileHandle,
  size: number,
  identity: string,
  stamp: string,
  saved: Progress | undefined,
  budget: Budget,
  options: IngestOptions,
) {
  let offset = saved?.offset ?? 0;
  let dropping = saved?.dropping ?? 0;
  if (
    saved &&
    (saved.identity !== identity ||
      size < saved.size ||
      (size === saved.size && stamp !== saved.stamp))
  ) {
    offset = 0;
    dropping = 0;
  }
  // A boundary digest catches same-inode rewrites before accepting an append.
  if (saved && offset > 0) {
    options.bodyRead?.();
    const edge = Buffer.alloc(Math.min(64, offset));
    await file.read(edge, 0, edge.length, offset - edge.length);
    budget.bytes -= edge.length;
    if (hash(edge) !== saved.edge) {
      offset = 0;
      dropping = 0;
    }
  }
  return { dropping, offset };
};
const decodeChunk = function decodeChunk(
  chunk: Buffer,
  endOfSource: boolean,
  confirmation: boolean,
  initialDropping: number,
  saved: Progress | undefined,
  budget: Budget,
) {
  let dropping = initialDropping;
  let consumed = 0;
  let stalled = 0;
  let invalid = saved?.invalid ?? 0;
  const records: CompactRecord[] = [];
  while (consumed < chunk.length && budget.rows > 0) {
    const end = chunk.indexOf(10, consumed);
    if (end === -1) {
      if (dropping || chunk.length - consumed >= MAX_LINE) {
        if (!dropping) {
          invalid += 1;
        }
        dropping = 1;
        consumed = chunk.length;
      } else if (endOfSource) {
        stalled = 1;
      }
      break;
    }
    budget.rows -= 1;
    if (dropping) {
      dropping = 0;
    } else if (end - consumed > MAX_LINE) {
      invalid += 1;
    } else {
      const parsed = parseCompact(chunk.subarray(consumed, end).toString("utf-8"), confirmation);
      if (parsed) {
        records.push(parsed);
      } else {
        invalid += 1;
      }
    }
    consumed = end + 1;
  }
  return { consumed, dropping, invalid, records, stalled };
};
const commitSourceProgress = function commitSourceProgress(
  db: HistoryDatabase,
  name: string,
  records: CompactRecord[],
  previousInvalid: number,
  progress: Progress,
  options: IngestOptions,
): void {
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
    if (progress.invalid > previousInvalid) {
      recordSourceUncertainty(
        db,
        `source-${hash(Buffer.from(`${name}:${progress.identity}:${progress.invalid}`))}`,
        options.now ?? Date.now(),
      );
    }
    db.prepare("INSERT OR REPLACE INTO collector_sources VALUES (?,?,?,?,?,?,?,?,?)").run(
      name,
      progress.identity,
      progress.size,
      progress.stamp,
      progress.offset,
      progress.dropping,
      progress.edge,
      progress.invalid,
      progress.stalled,
    );
  });
};
const changedDuringRead = function changedDuringRead(stat: Stats, after: Stats): boolean {
  return (
    after.ino !== stat.ino ||
    after.size < stat.size ||
    (after.size === stat.size && (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs))
  );
};
const reconcileSourceChunk = async function reconcileSourceChunk(
  db: HistoryDatabase,
  name: string,
  file: FileHandle,
  stat: Stats,
  saved: Progress | undefined,
  identity: string,
  stamp: string,
  budget: Budget,
  options: IngestOptions,
): Promise<boolean> {
  const { offset, dropping } = await sourceCursor(
    file,
    stat.size,
    identity,
    stamp,
    saved,
    budget,
    options,
  );
  const bytes = Buffer.alloc(Math.max(0, Math.min(budget.bytes, stat.size - offset)));
  if (!bytes.length) {
    if (offset < stat.size) {
      return true;
    }
    return false;
  }
  options.bodyRead?.();
  const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
  budget.bytes -= bytesRead;
  const chunk = bytes.subarray(0, bytesRead);
  const {
    consumed,
    stalled,
    invalid,
    records,
    dropping: nextDropping,
  } = decodeChunk(
    chunk,
    offset + bytesRead === stat.size,
    name.startsWith("confirmations"),
    dropping,
    saved,
    budget,
  );
  options.signal.throwIfAborted();
  const next = offset + consumed;
  const edge = Buffer.alloc(Math.min(64, next));
  if (edge.length) {
    options.bodyRead?.();
    await file.read(edge, 0, edge.length, next - edge.length);
  }
  const after = await file.stat();
  if (changedDuringRead(stat, after)) {
    return true;
  }
  commitSourceProgress(
    db,
    name,
    records,
    saved?.invalid ?? 0,
    {
      dropping: nextDropping,
      edge: hash(edge),
      identity,
      invalid,
      offset: next,
      size: stat.size,
      stalled,
      stamp,
    },
    options,
  );
  return next < stat.size || nextDropping === 1;
};
const reconcileSource = async function reconcileSource(
  db: HistoryDatabase,
  directory: string,
  name: string,
  options: IngestOptions,
  budget: Budget,
  pending: Set<string>,
): Promise<void> {
  options.signal.throwIfAborted();
  let file;
  try {
    // oxlint-disable-next-line no-bitwise -- Combine POSIX open flags explicitly.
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
    if (budget.bytes <= 0 || budget.rows <= 0) {
      if (stat.size > 0) {
        pending.add(name);
      }
      return;
    }
    if (await reconcileSourceChunk(db, name, file, stat, saved, identity, stamp, budget, options)) {
      pending.add(name);
    }
  } finally {
    await file.close();
  }
};
export const reconcileCollector = async function reconcileCollector(
  db: HistoryDatabase,
  directory: string,
  options: IngestOptions,
): Promise<boolean> {
  const budget = {
    bytes: Math.max(128 * 1024, Math.min(options.bytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024)) - 256,
    rows: Math.min(options.rows ?? 500, 500),
  };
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
  await forEachSerial(sources, (name) =>
    reconcileSource(db, directory, name, options, budget, pending),
  );
  options.signal.throwIfAborted();
  const discoveryPending =
    !options.legacyOnly && completeCollectorDiscovery(db, options.now ?? Date.now(), pending);
  const backlog = pending.size > 0 || discoveryPending;
  if (!options.legacyOnly) {
    recordReconciliation(db, backlog);
  }
  return backlog;
};
