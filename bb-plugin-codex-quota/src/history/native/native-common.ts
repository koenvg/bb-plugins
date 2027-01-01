import type { HistoryDatabase } from "../storage/history-storage.js";
import type { RecordedUsageFact, TokenClasses } from "../recorded-usage.js";
import { usageDigest, usageEvidence } from "../collection/usage-evidence.js";
import { usageRecordSchema } from "../collection/usage-record.js";
import { effectiveRetentionState, insertCompact } from "../storage/history-retention.js";
import {
  excludeNative,
  hash,
  recordSourceMetadata,
  responseKey,
} from "../storage/usage-metadata.js";
import type { openSource } from "./native-source.js";

export const MAX_LINE = 1024 * 1024;
export const NATIVE_SOURCE_PENDING_SQL =
  "(identity='' OR (offset<size AND coalesce(json_extract(context,'$.awaitingGrowth'),0)=0 AND coalesce(json_extract(context,'$.oversizedLine'),0)=0 AND coalesce(json_extract(context,'$.stalled'),0)=0))";
const BACKFILL_BATCH = 256;

export interface NativeSourceReader {
  available: () => Promise<boolean>;
  prepare: (
    db: HistoryDatabase,
    signal: AbortSignal,
  ) => Promise<{ pending: boolean; progress: string }>;
  dispose: () => Promise<void>;
}

export interface NativeSourceRow {
  name: string;
  identity: string;
  size: number;
  stamp: string;
  offset: number;
  edge: string;
  context: string;
  incomplete: number;
}

export interface NativeReadBudget {
  bytes: number;
  lines: number;
  deadline: number;
}

export interface NativeLineStopState {
  awaitingGrowth: boolean;
  oversizedLine: boolean;
}

export interface ReadBoundedNativeFileOptions<TContext> {
  budget: NativeReadBudget;
  db: HistoryDatabase;
  handleLine: (line: string, context: TContext, facts: RecordedUsageFact[]) => boolean;
  loadContext: (raw: string) => TContext;
  now: () => number;
  onMalformedLine?: (context: TContext) => void;
  opened: Awaited<ReturnType<typeof openSource>>;
  read?: () => void;
  resetContext: () => TContext;
  serializeContext: (context: TContext, stop: NativeLineStopState) => string;
  signal: AbortSignal;
  source: NativeSourceRow;
}

export const scalar = function scalar(raw: unknown, max = 256): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > max) {
    return null;
  }
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.codePointAt(index);
    if (code === undefined || code < 32 || code === 127) {
      return null;
    }
  }
  return raw;
};

export const object = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

export const count = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0;

export const uuid = function uuid(key: string) {
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-5${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
};

const nativeSourceConfig = function nativeSourceConfig(fact: RecordedUsageFact) {
  if (fact.source.kind === "codex-native") {
    return {
      id: fact.source.providerThreadId,
      idField: "providerThreadId" as const,
      provider: "openai-codex" as const,
      responseId: fact.source.responseId,
      source: "codex-native" as const,
    };
  }
  if (fact.source.kind === "antigravity-native") {
    return {
      id: fact.source.conversationId,
      idField: "conversationId" as const,
      provider: "antigravity" as const,
      responseId: fact.source.responseId,
      source: "antigravity-native" as const,
    };
  }
  throw new Error("Native admission unavailable");
};

const hashUnpricedOwnershipProof = function hashUnpricedOwnershipProof(
  fact: RecordedUsageFact,
  idField: "conversationId" | "providerThreadId",
) {
  return hash(
    JSON.stringify({ ...fact, capturedCost: null }, [
      "eventId",
      "occurredAt",
      "workspace",
      "model",
      "totalTokens",
      "capturedCost",
      "classes",
      "input",
      "cacheRead",
      "cacheWrite",
      "output",
      "reasoning",
      "source",
      "kind",
      "responseId",
      idField,
    ]),
  );
};

export const admitNativeFact = function admitNativeFact(
  db: HistoryDatabase,
  fact: RecordedUsageFact,
  now: number,
) {
  const config = nativeSourceConfig(fact);
  const key = responseKey(db, config.responseId, config.provider);
  const retention = effectiveRetentionState(db, now);
  const proof = hashUnpricedOwnershipProof(fact, config.idField);
  const owner = db.prepare("SELECT * FROM usage_response_owners WHERE response_key=?").get(key) as
    | {
        pi_event: string | null;
        native_event: string | null;
        native_evidence: string | null;
        native_conflicted: number;
      }
    | undefined;
  if (owner?.native_evidence && owner.native_evidence !== proof) {
    if (owner.native_event) {
      excludeNative(db, owner.native_event);
    }
    db.prepare("UPDATE usage_response_owners SET native_conflicted=1 WHERE response_key=?").run(
      key,
    );
    return;
  }
  if (owner?.native_event || owner?.pi_event) {
    return;
  }
  if (
    fact.occurredAt < retention.compact_cutoff ||
    db.prepare("SELECT event_id FROM usage_expired WHERE event_id=?").get(fact.eventId)
  ) {
    return;
  }
  const classes = fact.classes ?? {
    cacheRead: 0,
    cacheWrite: 0,
    input: 0,
    output: 0,
    reasoning: 0,
  };
  const sessionId = `${config.source}:${config.id}`;
  const payload = JSON.stringify(
    Object.fromEntries([
      ["version", 1],
      ["eventId", fact.eventId],
      ["provenance", "imported"],
      ["occurredAt", fact.occurredAt],
      ["sessionId", sessionId],
      ["workspace", fact.workspace],
      ["providerSessionKey", null],
      ["claimedThreadId", null],
      ["provider", config.provider],
      ["model", fact.model ?? "unavailable"],
      ["inputTokens", classes.input],
      ["outputTokens", classes.output],
      ["reasoningTokens", classes.reasoning],
      ["cacheReadTokens", classes.cacheRead],
      ["cacheWriteTokens", classes.cacheWrite],
      ["totalTokens", fact.totalTokens],
      ["capturedCost", fact.capturedCost],
    ]),
  );
  insertCompact(db, payload, 1, 1);
  if (fact.classes && fact.occurredAt >= retention.detail_cutoff) {
    db.prepare("INSERT INTO usage_events VALUES (?,?,?,?,?,1,1)").run(
      fact.eventId,
      sessionId,
      fact.workspace,
      fact.totalTokens,
      payload,
    );
  } else {
    db.prepare("UPDATE usage_compact SET detail_available=0 WHERE event_id=?").run(fact.eventId);
  }
  db.prepare(
    "INSERT INTO workspace_totals VALUES (?,?,1) ON CONFLICT(workspace) DO UPDATE SET total_tokens=total_tokens+excluded.total_tokens,events=events+1",
  ).run(fact.workspace, fact.totalTokens);
  const totals = db
    .prepare("SELECT total_tokens,events FROM workspace_totals WHERE workspace=?")
    .get(fact.workspace) as { total_tokens: number; events: number };
  if (![totals.total_tokens, totals.events].every(count)) {
    throw new Error("Native total unavailable");
  }
  recordSourceMetadata(db, fact.eventId, config.source, config.id, !!fact.classes);
  db.prepare("INSERT INTO usage_response_owners VALUES (?,NULL,?,?,0)").run(
    key,
    fact.eventId,
    proof,
  );
  // Provider-qualified identity cannot collide with legacy Pi identities or claims.
  db.prepare("INSERT OR IGNORE INTO identity_imports VALUES (?,?,?)").run(
    sessionId,
    sessionId,
    fact.workspace,
  );
  db.prepare("UPDATE identity_receipt SET revision=revision+1 WHERE id=1").run();
};

export const backfillNativePrices = function backfillNativePrices(
  db: HistoryDatabase,
  source: "antigravity-native" | "codex-native",
  estimateCost: (
    model: string | null,
    classes: Pick<TokenClasses, "cacheRead" | "input" | "output">,
  ) => number | null,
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
        WHERE m.source = ?
          AND m.event_id > ?
          AND c.accepted = 1
          AND c.captured_cost IS NULL
          AND c.detail_available = 1
        ORDER BY m.event_id
        LIMIT ?`,
      )
      .all(source, after, BACKFILL_BATCH) as { event_id: string; payload: string }[];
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
      if (
        !parsed.success ||
        parsed.data.capturedCost !== null ||
        parsed.data.cacheWriteTokens !== 0
      ) {
        continue;
      }
      const cost = estimateCost(parsed.data.model, {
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

export const readBoundedNativeFile = async function readBoundedNativeFile<TContext>(
  options: ReadBoundedNativeFileOptions<TContext>,
) {
  const {
    budget,
    db,
    handleLine,
    loadContext,
    now,
    onMalformedLine,
    opened,
    read,
    resetContext,
    serializeContext,
    signal,
    source,
  } = options;
  try {
    let { offset } = source;
    let context = loadContext(source.context);
    let bad = source.incomplete;
    if (
      source.identity !== opened.identity ||
      opened.size < offset ||
      (opened.size === offset && opened.stamp !== source.stamp)
    ) {
      offset = 0;
      context = resetContext();
    }
    if (offset > 0) {
      const edge = Buffer.alloc(Math.min(64, offset));
      await opened.file.read(edge, 0, edge.length, offset - edge.length);
      budget.bytes -= edge.length;
      if (hash(edge.toString("hex")) !== source.edge) {
        offset = 0;
        context = resetContext();
      }
    }
    const chunk = Buffer.alloc(
      Math.max(0, Math.min(MAX_LINE + 1, budget.bytes, opened.size - offset)),
    );
    read?.();
    const { bytesRead } = await opened.file.read(chunk, 0, chunk.length, offset);
    budget.bytes -= bytesRead;
    signal.throwIfAborted();
    const facts: RecordedUsageFact[] = [];
    let consumed = 0;
    let awaitingGrowth = false;
    let oversizedLine = false;
    while (consumed < bytesRead && budget.lines > 0 && performance.now() < budget.deadline) {
      signal.throwIfAborted();
      const end = chunk.indexOf(10, consumed);
      if (end === -1 || end >= bytesRead) {
        if (bytesRead - consumed >= MAX_LINE) {
          bad = 1;
          oversizedLine = true;
        } else {
          const hasPartialTrailingLineAtEof = offset + bytesRead === opened.size;
          if (hasPartialTrailingLineAtEof) {
            awaitingGrowth = true;
          }
        }
        break;
      }
      budget.lines -= 1;
      if (end - consumed > MAX_LINE) {
        bad = 1;
        oversizedLine = true;
        break;
      }
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
          chunk.subarray(consumed, end),
        );
        if (!handleLine(decoded, context, facts)) {
          bad = 1;
        }
      } catch {
        onMalformedLine?.(context);
        bad = 1;
      }
      consumed = end + 1;
    }
    await opened.verify();
    signal.throwIfAborted();
    const next = offset + consumed;
    const edge = Buffer.alloc(Math.min(64, next));
    if (edge.length > 0) {
      await opened.file.read(edge, 0, edge.length, next - edge.length);
    }
    await opened.verify();
    signal.throwIfAborted();
    db.transaction(() => {
      for (const fact of facts) {
        signal.throwIfAborted();
        admitNativeFact(db, fact, now());
      }
      db.prepare("INSERT OR REPLACE INTO native_sources VALUES (?,?,?,?,?,?,?,?)").run(
        source.name,
        opened.identity,
        opened.size,
        opened.stamp,
        next,
        hash(edge.toString("hex")),
        serializeContext(context, { awaitingGrowth, oversizedLine }),
        bad,
      );
      signal.throwIfAborted();
    });
  } finally {
    await opened.file.close();
  }
};
