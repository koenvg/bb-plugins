import { lstat, opendir } from "node:fs/promises";
import type { Dir } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { whileAsync } from "../../serial.js";
import { z } from "zod";
import { loadHistoryStorage } from "../storage/history-storage.js";
import type { HistoryDatabase, HistoryDatabaseFactory } from "../storage/history-storage.js";
import type { RecordedUsageFact } from "../recorded-usage.js";
import { usageDigest, usageEvidence } from "../collection/usage-evidence.js";
import { usageRecordSchema } from "../collection/usage-record.js";
import { hash, responseKey } from "../storage/usage-metadata.js";
import { estimateAntigravityCost } from "./antigravity-pricing.js";
import { missing, openSource, proveDirectory, stamp } from "./native-source.js";
import { count, object, readBoundedNativeFile, scalar, uuid } from "./native-common.js";
import type { NativeSourceReader, NativeSourceRow } from "./native-common.js";

const { dirname, isAbsolute, join, normalize, resolve } = nodePath;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const ANTIGRAVITY_PREFIX = "antigravity/";
const ANTIGRAVITY_SUFFIX = "/transcript.jsonl";
const ANTIGRAVITY_SCOPE = "name LIKE 'antigravity/%'";
const PENDING_FILTER = `${ANTIGRAVITY_SCOPE} AND (identity='' OR (offset<size AND coalesce(json_extract(context,'$.awaitingGrowth'),0)=0 AND coalesce(json_extract(context,'$.oversizedLine'),0)=0 AND coalesce(json_extract(context,'$.stalled'),0)=0))`;
const DEFAULT_WORKSPACE = "/antigravity";
const MAX_DIRS = 64;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 256;
const BACKFILL_BATCH = 256;
const PASS_BUDGET_MS = 250;

const sourceName = (conversationId: string) =>
  `${ANTIGRAVITY_PREFIX}${conversationId}${ANTIGRAVITY_SUFFIX}`;

const conversationIdFromSourceName = (name: string): string | null => {
  if (!name.startsWith(ANTIGRAVITY_PREFIX) || !name.endsWith(ANTIGRAVITY_SUFFIX)) {
    return null;
  }
  const id = name.slice(ANTIGRAVITY_PREFIX.length, -ANTIGRAVITY_SUFFIX.length);
  return CONVERSATION_ID.test(id) ? id : null;
};

const transcriptPath = function transcriptPath(root: string, conversationId: string): string {
  if (!CONVERSATION_ID.test(conversationId)) {
    throw new Error("Antigravity confinement unavailable");
  }
  return join(root, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
};

interface Options {
  home?: () => string;
  now?: () => number;
  read?: () => void;
  lines?: number;
  storage?: () => Promise<HistoryDatabaseFactory | null>;
}

type DecodedLine =
  | { kind: "skip" }
  | { kind: "invalid" }
  | { kind: "fact"; fact: RecordedUsageFact };

const parseWorkspaceUri = function parseWorkspaceUri(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(uris)) {
    return null;
  }
  for (const entry of uris) {
    if (typeof entry !== "string" || !entry.startsWith("file://")) {
      continue;
    }
    try {
      const local = fileURLToPath(entry);
      const valid = scalar(local, 16_384);
      if (valid && isAbsolute(valid)) {
        return normalize(valid);
      }
    } catch {
      continue;
    }
  }
  return null;
};

const openWorkspaceLookup = async function openWorkspaceLookup(
  root: string,
  storage?: () => Promise<HistoryDatabaseFactory | null>,
): Promise<{ lookup: (conversationId: string) => string; close: () => void }> {
  const fallback = {
    close: () => {
      /* No lookup database opened. */
    },
    lookup: () => DEFAULT_WORKSPACE,
  };
  const dbPath = join(root, "conversation_summaries.db");
  try {
    await proveDirectory(root);
    const stat = await lstat(dbPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return fallback;
    }
    const factory = await (storage ?? loadHistoryStorage)();
    if (!factory) {
      return fallback;
    }
    const summaryDb = factory(dbPath, true);
    const cache = new Map<string, string>();
    return {
      close: () => {
        try {
          summaryDb.close();
        } catch {
          /* Ignore close failures on read-only lookup database. */
        }
      },
      lookup: (conversationId: string) => {
        const cached = cache.get(conversationId);
        if (cached !== undefined) {
          return cached;
        }
        let resolved = DEFAULT_WORKSPACE;
        try {
          const row = summaryDb
            .prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id=?")
            .get(conversationId) as { workspace_uris?: unknown } | undefined;
          resolved = parseWorkspaceUri(row?.workspace_uris) ?? DEFAULT_WORKSPACE;
        } catch {
          resolved = DEFAULT_WORKSPACE;
        }
        cache.set(conversationId, resolved);
        return resolved;
      },
    };
  } catch {
    return fallback;
  }
};

const decodeAntigravityLine = function decodeAntigravityLine(
  db: HistoryDatabase,
  row: Record<string, unknown>,
  conversationId: string,
  workspace: string,
  now: number,
): DecodedLine {
  if (
    row.source !== "MODEL" ||
    row.type !== "PLANNER_RESPONSE" ||
    row.status !== "DONE" ||
    !count(row.input_tokens) ||
    !count(row.output_tokens)
  ) {
    return { kind: "skip" };
  }
  const cacheRead = row.cache_read_tokens ?? 0;
  if (!count(cacheRead)) {
    return { kind: "skip" };
  }
  const stepIndex = row.step_index;
  const timestamp = z.iso.datetime({ offset: true }).safeParse(row.created_at);
  if (!count(stepIndex) || !timestamp.success) {
    return { kind: "invalid" };
  }
  if (Date.parse(timestamp.data) > now) {
    return { kind: "skip" };
  }
  const input = row.input_tokens;
  const output = row.output_tokens;
  const inputTotal = input + cacheRead;
  const totalTokens = inputTotal + output;
  if (!Number.isSafeInteger(inputTotal) || !Number.isSafeInteger(totalTokens)) {
    return { kind: "invalid" };
  }
  const thinking = row.thinking_tokens ?? 0;
  const reasoning = count(thinking) && thinking <= output ? thinking : 0;
  const id = `${conversationId}:${stepIndex}`;
  const key = responseKey(db, id, "antigravity");
  const model = scalar(row.model, 128);
  const capturedCost = estimateAntigravityCost(model, { cacheRead, input, output });
  return {
    fact: {
      capturedCost,
      classes: {
        cacheRead,
        cacheWrite: 0,
        input,
        output,
        reasoning,
      },
      eventId: uuid(key),
      model,
      occurredAt: new Date(timestamp.data).toISOString(),
      source: {
        conversationId,
        kind: "antigravity-native",
        responseId: id,
      },
      totalTokens,
      workspace,
    },
    kind: "fact",
  };
};

const backfillAntigravityPrices = function backfillAntigravityPrices(
  db: HistoryDatabase,
  after: string,
  signal: AbortSignal,
): { after: string; count: number; done: boolean } {
  signal.throwIfAborted();
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT c.event_id, e.payload
        FROM usage_metadata m
        JOIN usage_compact c ON c.event_id = m.event_id
        JOIN usage_events e ON e.event_id = m.event_id
        WHERE m.source = 'antigravity-native'
          AND m.event_id > ?
          AND c.captured_cost IS NULL
          AND c.detail_available = 1
        ORDER BY m.event_id
        LIMIT ?`,
      )
      .all(after, BACKFILL_BATCH) as { event_id: string; payload: string }[];
    const updateEvent = db.prepare("UPDATE usage_events SET payload=? WHERE event_id=?");
    const updateCompact = db.prepare(
      "UPDATE usage_compact SET captured_cost=?, digest=?, evidence=? WHERE event_id=? AND captured_cost IS NULL",
    );
    let cursor = after;
    let updated = 0;
    for (const row of rows) {
      signal.throwIfAborted();
      cursor = row.event_id;
      let raw: unknown;
      try {
        raw = JSON.parse(row.payload);
      } catch {
        continue;
      }
      const parsed = usageRecordSchema.safeParse(raw);
      if (!parsed.success || parsed.data.capturedCost !== null) {
        continue;
      }
      const cost = estimateAntigravityCost(parsed.data.model, {
        cacheRead: parsed.data.cacheReadTokens,
        input: parsed.data.inputTokens,
        output: parsed.data.outputTokens,
      });
      if (cost === null) {
        continue;
      }
      const updatedPayload = JSON.stringify({ ...parsed.data, capturedCost: cost });
      updateEvent.run(updatedPayload, row.event_id);
      updateCompact.run(
        cost,
        usageDigest(updatedPayload),
        usageEvidence(updatedPayload),
        row.event_id,
      );
      updated += 1;
    }
    signal.throwIfAborted();
    return { after: cursor, count: updated, done: rows.length < BACKFILL_BATCH };
  });
};

const markUnsafeSource = function markUnsafeSource(db: HistoryDatabase, name: string) {
  db.prepare("INSERT OR REPLACE INTO native_sources VALUES (?,'unsafe',0,'',0,'','{}',1)").run(
    name,
  );
};

const recordDiscoveredTranscript = async function recordDiscoveredTranscript(
  db: HistoryDatabase,
  root: string,
  conversationId: string,
  name: string,
) {
  const path = transcriptPath(root, conversationId);
  try {
    await proveDirectory(dirname(path));
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      markUnsafeSource(db, name);
      return;
    }
    db.prepare(`INSERT INTO native_sources VALUES (?,?,?, ?,0,'','{}',0)
      ON CONFLICT(name) DO UPDATE SET
        identity=CASE WHEN native_sources.identity='unsafe' THEN '' ELSE native_sources.identity END,
        size=CASE WHEN native_sources.stamp!=excluded.stamp THEN max(excluded.size,native_sources.offset+1) ELSE excluded.size END,
        context=CASE WHEN native_sources.stamp!=excluded.stamp OR native_sources.size!=excluded.size THEN '{}' ELSE native_sources.context END,
        incomplete=CASE WHEN native_sources.identity='unsafe' THEN 0 ELSE native_sources.incomplete END`).run(
      name,
      "",
      stat.size,
      stamp(stat),
    );
  } catch (error) {
    if (!missing(error)) {
      markUnsafeSource(db, name);
    }
  }
};

export const createAntigravityUsage = function createAntigravityUsage(
  options: Options = {},
): NativeSourceReader {
  let brainDir: Dir | null = null;
  let brainRoot = "";
  let brainPath = "";
  let brainProof = "";
  let scannedEntries = 0;
  let fileAfter = "";
  let backfillHostKey: string | null = null;
  let backfillAfter = "";
  let backfillDone = false;
  let backfilledCount = 0;

  const home = () =>
    resolve(
      (
        options.home ??
        (() => process.env.ANTIGRAVITY_CLI_HOME || join(homedir(), ".gemini", "antigravity-cli"))
      )(),
    );

  const close = async function close() {
    const held = brainDir;
    brainDir = null;
    if (held) {
      await held.close();
    }
  };

  const available = async function available() {
    try {
      const stat = await lstat(join(home(), "brain"));
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch (error) {
      if (missing(error)) {
        return false;
      }
      throw error;
    }
  };

  const discoverAntigravitySources = async function discoverAntigravitySources(
    db: HistoryDatabase,
    root: string,
    deadline: number,
    signal: AbortSignal,
  ) {
    let discovered = 0;
    if (!brainDir) {
      scannedEntries = 0;
      try {
        brainProof = await proveDirectory(brainPath);
        brainDir = await opendir(brainPath, { bufferSize: 1 });
      } catch (error) {
        if (!missing(error)) {
          markUnsafeSource(db, `${ANTIGRAVITY_PREFIX}_root${ANTIGRAVITY_SUFFIX}`);
        }
        brainDir = null;
      }
    }
    await whileAsync(async () => {
      if (!brainDir || discovered >= MAX_DIRS || performance.now() >= deadline) {
        return false;
      }
      signal.throwIfAborted();
      const item = await brainDir.read();
      discovered += 1;
      if (!item) {
        await close();
        scannedEntries = 0;
        return false;
      }
      scannedEntries += 1;
      if ((await proveDirectory(brainPath)) !== brainProof) {
        throw new Error("Antigravity directory changed");
      }
      if (!CONVERSATION_ID.test(item.name)) {
        return true;
      }
      const name = sourceName(item.name);
      if (item.isSymbolicLink()) {
        markUnsafeSource(db, name);
        return true;
      }
      if (!item.isDirectory()) {
        return true;
      }
      await recordDiscoveredTranscript(db, root, item.name, name);
      return true;
    });
  };

  const readAntigravitySource = async function readAntigravitySource(
    db: HistoryDatabase,
    root: string,
    source: NativeSourceRow,
    workspaces: { lookup: (conversationId: string) => string },
    budget: { bytes: number; deadline: number; lines: number },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    fileAfter = source.name;
    const conversationId = conversationIdFromSourceName(source.name);
    if (!conversationId) {
      return;
    }
    let opened;
    try {
      opened = await openSource(transcriptPath(root, conversationId));
    } catch {
      signal.throwIfAborted();
      db.prepare(
        "UPDATE native_sources SET incomplete=1,offset=size,identity=CASE WHEN identity='' THEN 'unsafe' ELSE identity END WHERE name=?",
      ).run(source.name);
      return;
    }
    const workspace = workspaces.lookup(conversationId);
    const now = options.now?.() ?? Date.now();
    await readBoundedNativeFile({
      budget,
      db,
      handleLine: (decoded, _context, facts) => {
        if (decoded.trim().length === 0) {
          return true;
        }
        const row = object(JSON.parse(decoded));
        const result = decodeAntigravityLine(db, row, conversationId, workspace, now);
        if (result.kind === "fact") {
          facts.push(result.fact);
        }
        return result.kind !== "invalid";
      },
      loadContext: () => null,
      now: () => now,
      opened,
      read: options.read,
      resetContext: () => null,
      serializeContext: (_context, stop) =>
        JSON.stringify({
          ...(stop.awaitingGrowth ? { awaitingGrowth: 1 } : {}),
          ...(stop.oversizedLine ? { oversizedLine: 1 } : {}),
        }),
      signal,
      source,
    });
  };

  const readAntigravitySources = async function readAntigravitySources(
    db: HistoryDatabase,
    root: string,
    deadline: number,
    signal: AbortSignal,
  ) {
    const budget = {
      bytes: MAX_BYTES,
      deadline,
      lines: Math.min(options.lines ?? MAX_LINES, MAX_LINES),
    };
    let sources = db
      .prepare(
        `SELECT * FROM native_sources WHERE ${PENDING_FILTER} AND name>? ORDER BY name LIMIT 64`,
      )
      .all(fileAfter) as NativeSourceRow[];
    if (!sources.length) {
      sources = db
        .prepare(`SELECT * FROM native_sources WHERE ${PENDING_FILTER} ORDER BY name LIMIT 64`)
        .all() as NativeSourceRow[];
    }
    const workspaces = sources.length
      ? await openWorkspaceLookup(root, options.storage)
      : {
          close: () => {
            /* No lookup database opened. */
          },
          lookup: () => DEFAULT_WORKSPACE,
        };
    try {
      let sourceIndex = 0;
      await whileAsync(async () => {
        if (
          sourceIndex >= sources.length ||
          budget.bytes <= 0 ||
          budget.lines <= 0 ||
          performance.now() >= deadline
        ) {
          return false;
        }
        const source = sources[sourceIndex];
        sourceIndex += 1;
        await readAntigravitySource(db, root, source, workspaces, budget, signal);
        return true;
      });
    } finally {
      workspaces.close();
    }
  };

  const prepareAntigravityUsage = async function prepareAntigravityUsage(
    db: HistoryDatabase,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const deadline = performance.now() + PASS_BUDGET_MS;
    const root = home();
    if (brainRoot !== root) {
      await close();
      brainRoot = root;
      brainPath = join(root, "brain");
      brainProof = "";
      scannedEntries = 0;
      fileAfter = "";
      backfillHostKey = null;
    }
    const hostKey =
      (
        db.prepare("SELECT host_key FROM history_owner WHERE id=1").get() as
          | { host_key: string }
          | undefined
      )?.host_key ?? "";
    if (hostKey !== backfillHostKey) {
      backfillHostKey = hostKey;
      backfillAfter = "";
      backfillDone = false;
      backfilledCount = 0;
    }
    try {
      await discoverAntigravitySources(db, root, deadline, signal);
      await readAntigravitySources(db, root, deadline, signal);

      signal.throwIfAborted();
      if (!backfillDone && performance.now() < deadline) {
        const result = backfillAntigravityPrices(db, backfillAfter, signal);
        backfillAfter = result.after;
        backfilledCount += result.count;
        backfillDone = result.done;
      }

      signal.throwIfAborted();
      const pending =
        !!brainDir ||
        !backfillDone ||
        !!db.prepare(`SELECT name FROM native_sources WHERE ${PENDING_FILTER} LIMIT 1`).get();
      const progress = db
        .prepare(
          `SELECT name,identity,size,offset,incomplete FROM native_sources WHERE ${ANTIGRAVITY_SCOPE} ORDER BY name LIMIT 128`,
        )
        .all();
      return {
        pending,
        progress: hash(
          JSON.stringify([
            pending,
            scannedEntries,
            fileAfter,
            progress,
            backfillDone,
            backfillAfter,
            backfilledCount,
          ]),
        ),
      };
    } catch (error) {
      await close();
      throw error;
    }
  };

  return { available, dispose: close, prepare: prepareAntigravityUsage };
};
