import { opendir, lstat } from "node:fs/promises";
import type { Dir } from "node:fs";
import { homedir } from "node:os";
import { whileAsync } from "../../serial.js";
import nodePath from "node:path";
import { z } from "zod";
import type { HistoryDatabase } from "../storage/history-storage.js";
import type { RecordedUsageFact } from "../recorded-usage.js";
import { hash, responseId, responseKey } from "../storage/usage-metadata.js";
import { estimateCodexCost } from "./codex-pricing.js";
import { missing, openSource, proveDirectory, stamp } from "./native-source.js";
import {
  NATIVE_SOURCE_PENDING_SQL,
  backfillNativePrices,
  count,
  object,
  readBoundedNativeFile,
  scalar,
  uuid,
} from "./native-common.js";
import type { NativeSourceReader, NativeSourceRow } from "./native-common.js";

const { isAbsolute, join, resolve } = nodePath;
const CODEX_SCOPE = "(name LIKE 'sessions/%' OR name LIKE 'archived_sessions/%')";
const PENDING_FILTER = `${CODEX_SCOPE} AND ${NATIVE_SOURCE_PENDING_SQL}`;

const sourcePath = function sourcePath(home: string, relative: string) {
  const parts = relative.split("/");
  if (
    !["sessions", "archived_sessions"].includes(parts[0]) ||
    parts.some(
      (part) =>
        !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
    ) ||
    relative.length > 16_384
  ) {
    throw new Error("Native confinement unavailable");
  }
  return join(home, relative);
};

interface Context {
  thread: string | null;
  root: string | null;
  workspace: string | null;
  turn: string | null;
  model: string | null;
  blocked: boolean;
}

const emptyContext = (): Context => ({
  blocked: false,
  model: null,
  root: null,
  thread: null,
  turn: null,
  workspace: null,
});

interface Discovery {
  home: string;
  directories: string[];
  reading: string;
  entry: number;
  fileAfter?: string;
}

interface Options {
  home?: () => string;
  now?: () => number;
  read?: () => void;
  lines?: number;
}

const decodeTokens = (usage: Record<string, unknown>) => {
  const input = usage.input_tokens;
  const cached = usage.cached_input_tokens;
  const output = usage.output_tokens;
  const reasoning = usage.reasoning_output_tokens;
  const total = usage.total_tokens;
  const write = usage.cache_write_input_tokens ?? 0;
  if (
    ![input, cached, output, reasoning, total, write].every(count) ||
    !count(input) ||
    !count(cached) ||
    !count(output) ||
    !count(reasoning) ||
    !count(total) ||
    !count(write) ||
    cached > input ||
    reasoning > output ||
    !Number.isSafeInteger(input + output) ||
    total !== input + output
  ) {
    return null;
  }
  return { cached, input, output, reasoning, total, write };
};

const decodeFact = function decodeFact(
  db: HistoryDatabase,
  row: Record<string, unknown>,
  context: Context,
  now: number,
): RecordedUsageFact | null {
  const payload = object(row.payload);
  const usage = object(payload.usage);
  const id = responseId(payload.response_id);
  const timestamp = z.iso.datetime({ offset: true }).safeParse(row.timestamp);
  if (
    context.blocked ||
    !context.thread ||
    !context.workspace ||
    !id ||
    payload.thread_id !== context.thread ||
    !timestamp.success ||
    Date.parse(timestamp.data) > now
  ) {
    return null;
  }
  const tokens = decodeTokens(usage);
  if (!tokens) {
    return null;
  }
  const { cached, input, output, reasoning, total, write } = tokens;
  const turnMatches = !!context.turn && payload.turn_id === context.turn;
  const key = responseKey(db, id);
  const model = turnMatches ? context.model : null;
  const classes =
    write === 0
      ? { cacheRead: cached, cacheWrite: 0, input: input - cached, output, reasoning }
      : null;
  const capturedCost = classes ? estimateCodexCost(model, classes) : null;
  return {
    capturedCost,
    classes,
    eventId: uuid(key),
    model,
    occurredAt: new Date(timestamp.data).toISOString(),
    source: {
      kind: "codex-native",
      providerThreadId: context.thread,
      responseId: id,
      rootSessionId: scalar(payload.session_id) ?? context.root,
    },
    totalTokens: total,
    workspace: context.workspace,
  };
};

/** Private source reader. The host queue owns admission and cursor acknowledgement. No report scans. */
export const createNativeUsage = function createNativeUsage(
  options: Options = {},
): NativeSourceReader {
  let directory: Dir | null = null;
  let directoryPath = "";
  let directoryProof = "";
  let entry = 0;
  let backfillHostKey: string | null = null;
  let backfillAfter = "";
  let backfillDone = false;
  let backfilledCount = 0;
  const home = () =>
    resolve((options.home ?? (() => process.env.CODEX_HOME || join(homedir(), ".codex")))());
  const now = () => options.now?.() ?? Date.now();
  const close = async function close() {
    const held = directory;
    directory = null;
    if (held) {
      await held.close();
    }
  };
  const rootExists = async function rootExists(root: string): Promise<boolean> {
    try {
      await lstat(join(home(), root));
      return true;
    } catch (error) {
      if (!missing(error)) {
        throw error;
      }
      return false;
    }
  };
  const available = async function available() {
    return (await rootExists("sessions")) || (await rootExists("archived_sessions"));
  };
  const discoverSources = async (
    db: HistoryDatabase,
    discovery: Discovery,
    deadline: number,
    signal: AbortSignal,
    initialIncomplete: number,
  ) => {
    let incomplete = initialIncomplete;
    let discovered = 0;
    await whileAsync(async () => {
      if (discovered >= 128 || performance.now() >= deadline) {
        return false;
      }
      signal.throwIfAborted();
      if (!directory) {
        const name = discovery.reading || discovery.directories.shift();
        if (!name) {
          return false;
        }
        discovery.reading = name;
        directoryPath = sourcePath(discovery.home, name);
        try {
          directoryProof = await proveDirectory(directoryPath);
          directory = await opendir(directoryPath, { bufferSize: 1 });
          entry = 0;
        } catch (error) {
          discovery.reading = "";
          discovery.entry = 0;
          if (!missing(error)) {
            incomplete = 1;
          }
          return true;
        }
      }
      // Reopen after a process interruption. Skipped entries consume the same bounded discovery budget.
      const item = await directory.read();
      discovered += 1;
      if (!item) {
        await close();
        discovery.reading = "";
        discovery.entry = 0;
        return true;
      }
      entry += 1;
      if (entry <= discovery.entry) {
        return true;
      }
      discovery.entry = entry;
      if ((await proveDirectory(directoryPath)) !== directoryProof) {
        throw new Error("Native directory changed");
      }
      const relative = join(discovery.reading, item.name);
      const path = sourcePath(discovery.home, relative);
      if (item.isSymbolicLink()) {
        incomplete = 1;
        return true;
      }
      if (item.isDirectory()) {
        discovery.directories.push(relative);
        return true;
      }
      if (!item.isFile() || !item.name.endsWith(".jsonl")) {
        if (!item.isFile()) {
          incomplete = 1;
        }
        return true;
      }
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        incomplete = 1;
        return true;
      }
      db.prepare(`INSERT INTO native_sources VALUES (?,?,?, ?,0,'',?,0)
        ON CONFLICT(name) DO UPDATE SET
          size=CASE WHEN native_sources.stamp!=excluded.stamp THEN max(excluded.size,native_sources.offset+1) ELSE excluded.size END,
          context=CASE WHEN native_sources.stamp!=excluded.stamp OR native_sources.size!=excluded.size THEN json_remove(native_sources.context,'$.awaitingGrowth','$.oversizedLine','$.stalled') ELSE native_sources.context END`).run(
        relative,
        "",
        stat.size,
        stamp(stat),
        JSON.stringify(emptyContext()),
      );
      return true;
    });
    return incomplete;
  };
  const collectFact = (
    db: HistoryDatabase,
    decoded: string,
    context: Context,
    facts: RecordedUsageFact[],
  ): boolean => {
    const row = object(JSON.parse(decoded));
    const payload = object(row.payload);
    if (row.type === "session_meta") {
      const thread = scalar(payload.id);
      const workspace = scalar(payload.cwd, 16_384);
      if (!context.thread) {
        if (!thread || !workspace || !isAbsolute(workspace)) {
          context.blocked = true;
          return false;
        }
        context.thread = thread;
        context.root = scalar(payload.session_id);
        context.workspace = workspace;
        return true;
      }
      if (thread !== context.thread) {
        context.turn = null;
        return false;
      }
      return true;
    }
    if (row.type === "turn_context") {
      context.turn = scalar(payload.turn_id);
      context.model = scalar(payload.model, 128);
      return true;
    }
    if (row.type === "token_usage_record") {
      const fact = decodeFact(db, row, context, now());
      if (!fact) {
        return false;
      }
      facts.push(fact);
      return true;
    }
    if (
      row.type === "event_msg" &&
      payload.type === "token_count" &&
      payload.info !== null &&
      payload.info !== undefined
    ) {
      // Snapshots have no stable request identity. Never admit them, including legacy-only segments.
      return false;
    }
    return true;
  };
  const prepareNativeUsage = async function prepareNativeUsage(
    db: HistoryDatabase,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const deadline = performance.now() + 250;
    const saved = db
      .prepare("SELECT value,pending,incomplete FROM native_discovery WHERE id=1")
      .get() as { value: string; pending: number; incomplete: number } | undefined;
    let discovery: Discovery = saved
      ? JSON.parse(saved.value)
      : { directories: ["sessions", "archived_sessions"], entry: 0, home: home(), reading: "" };
    if (discovery.home !== home()) {
      await close();
      backfillHostKey = null;
      discovery = {
        directories: ["sessions", "archived_sessions"],
        entry: 0,
        home: home(),
        reading: "",
      };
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
    if (!discovery.directories.length && !discovery.reading) {
      discovery.directories = ["sessions", "archived_sessions"];
    }
    let incomplete = saved?.incomplete ?? 0;
    db.prepare("INSERT OR REPLACE INTO native_discovery VALUES (1,?,1,?)").run(
      JSON.stringify(discovery),
      incomplete,
    );
    try {
      incomplete = await discoverSources(db, discovery, deadline, signal, incomplete);
      const budget = {
        bytes: 2 * 1024 * 1024,
        deadline,
        lines: Math.min(options.lines ?? 256, 256),
      };
      // Small reads rotate by acknowledged progress; a large active file cannot monopolize the pass.
      let sources = db
        .prepare(
          `SELECT * FROM native_sources WHERE ${PENDING_FILTER} AND name>? ORDER BY name LIMIT 128`,
        )
        .all(discovery.fileAfter ?? "") as NativeSourceRow[];
      if (!sources.length) {
        sources = db
          .prepare(`SELECT * FROM native_sources WHERE ${PENDING_FILTER} ORDER BY name LIMIT 128`)
          .all() as NativeSourceRow[];
      }
      const readSource = async (source: NativeSourceRow): Promise<void> => {
        signal.throwIfAborted();
        discovery.fileAfter = source.name;
        let opened;
        try {
          opened = await openSource(sourcePath(discovery.home, source.name));
        } catch {
          signal.throwIfAborted();
          db.prepare("UPDATE native_sources SET incomplete=1 WHERE name=?").run(source.name);
          incomplete = 1;
          return;
        }
        await readBoundedNativeFile({
          budget,
          db,
          handleLine: (decoded, context, facts) => collectFact(db, decoded, context, facts),
          loadContext: (raw) => {
            const parsed = JSON.parse(raw) as Context & {
              awaitingGrowth?: unknown;
              oversizedLine?: unknown;
              stalled?: unknown;
              tier?: unknown;
            };
            delete parsed.tier;
            delete parsed.awaitingGrowth;
            delete parsed.oversizedLine;
            delete parsed.stalled;
            return parsed;
          },
          now,
          onMalformedLine: (context) => {
            context.turn = null;
          },
          opened,
          read: options.read,
          resetContext: emptyContext,
          serializeContext: (context, stop) =>
            JSON.stringify({
              ...context,
              ...(stop.awaitingGrowth ? { awaitingGrowth: 1 } : {}),
              ...(stop.oversizedLine ? { oversizedLine: 1 } : {}),
            }),
          signal,
          source,
        });
      };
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
        await readSource(source);
        return true;
      });
      signal.throwIfAborted();
      if (!backfillDone && performance.now() < deadline) {
        const result = backfillNativePrices(
          db,
          "codex-native",
          estimateCodexCost,
          backfillAfter,
          signal,
        );
        backfillAfter = result.after;
        backfilledCount += result.count;
        backfillDone = result.done;
      }
      signal.throwIfAborted();
      const discoveryPending =
        !!discovery.reading ||
        discovery.directories.length > 0 ||
        !!db.prepare(`SELECT name FROM native_sources WHERE ${PENDING_FILTER} LIMIT 1`).get();
      const pending = discoveryPending || !backfillDone;
      db.prepare("INSERT OR REPLACE INTO native_discovery VALUES (1,?,?,?)").run(
        JSON.stringify(discovery),
        discoveryPending ? 1 : 0,
        incomplete,
      );
      const progress = db
        .prepare(
          `SELECT name,identity,size,offset,incomplete FROM native_sources WHERE ${CODEX_SCOPE} ORDER BY name LIMIT 128`,
        )
        .all();
      return {
        pending,
        progress: hash(
          JSON.stringify([
            discovery,
            pending,
            incomplete,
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
  return { available, dispose: close, prepare: prepareNativeUsage };
};
