import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { identityRowSchema } from "./identity-contract.js";
import type { IdentityBatch } from "./identity-contract.js";
import {
  initializeCatalog,
  fingerprintCatalog,
  deliveryCatalog,
  pruneCatalogSnapshots,
  emptyCatalogCursor,
} from "./identity-catalog.js";
import type { CatalogCursor } from "./identity-catalog.js";
// Public metadata only. No timeline, output, prompt history or storage-file API.
type Sdk = Pick<BbPluginApi["sdk"], "threads" | "environments">;
interface State {
  generation: number;
  phase:
    | "environments"
    | "active"
    | "archived"
    | "ownership"
    | "events"
    | "evidence"
    | "uncertainty"
    | "fingerprint"
    | "complete";
  offset: number;
  returnPhase: "active" | "archived";
  threadOffset: number;
  threadId: string | null;
  afterSeq: number;
  finishedAt: number;
  catalog: CatalogCursor;
  uncertaintyThread?: string;
  uncertaintyProvider?: string;
  evidenceId?: number;
  evidenceAll?: boolean;
  retained?: boolean;
}
const initial = (generation: number, evidenceAll = true): State => ({
  afterSeq: 0,
  catalog: emptyCatalogCursor(),
  evidenceAll,
  finishedAt: 0,
  generation,
  offset: 0,
  phase: "environments",
  retained: !evidenceAll,
  returnPhase: "active",
  threadId: null,
  threadOffset: 0,
});
const PAGE = 50;
const save = (database: HistoryDatabase, state: State) =>
  database.prepare("UPDATE discovery_state SET value=? WHERE id=1").run(JSON.stringify(state));
const carryOwnedEvidence = async function carryOwnedEvidence(
  database: HistoryDatabase,
  state: State,
  signal: AbortSignal,
): Promise<void> {
  // The completed catalog is also the canonical evidence store. On the
  // first upgraded scan, recover unique evidence from all older snapshots
  // before any cleanup. Later scans need only the previous catalog.
  const rows = database
    .prepare(`SELECT id,host_id,thread_id,provider_identity,title,state FROM discovery_rows
      WHERE generation ${state.evidenceAll ? "<" : "="} ? AND host_id!='' AND id<?
      ORDER BY id DESC LIMIT 50`)
    .all(
      state.evidenceAll ? state.generation : state.generation - 1,
      state.evidenceId ?? Number.MAX_SAFE_INTEGER,
    ) as {
    id: number;
    host_id: string;
    thread_id: string;
    provider_identity: string | null;
    title: string | null;
    state: string;
  }[];
  signal.throwIfAborted();
  database.transaction(() => {
    for (const row of rows) {
      signal.throwIfAborted();
      state.evidenceId = row.id;
      const current = database
        .prepare(
          "SELECT title,state FROM discovery_threads WHERE generation=? AND thread_id=? AND host_id=?",
        )
        .get(state.generation, row.thread_id, row.host_id) as
        | {
            title: string | null;
            state: string;
          }
        | undefined;
      database
        .prepare(
          "INSERT OR IGNORE INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,?,?,?,?,?)",
        )
        .run(
          state.generation,
          row.host_id,
          row.thread_id,
          row.provider_identity,
          current ? current.title : row.title,
          current ? current.state : row.state,
        );
    }
    if (rows.length < PAGE) {
      state.phase = "uncertainty";
    }
    save(database, state);
  });
};
const carryUnresolvedEvidence = async function carryUnresolvedEvidence(
  database: HistoryDatabase,
  state: State,
  signal: AbortSignal,
): Promise<void> {
  // Carry retained host-neutral evidence into the next catalog. Absence of
  // metadata is not proof of ownership, including for an offline host.
  const rows = database
    .prepare(`SELECT thread_id,provider_identity,state,
    EXISTS(SELECT 1 FROM discovery_resolved d WHERE d.generation=r.generation AND d.thread_id=r.thread_id) AS resolved
    FROM discovery_rows r WHERE generation=? AND host_id='' AND
    (thread_id,coalesce(provider_identity,''))>(?,?)
    ORDER BY thread_id,coalesce(provider_identity,'') LIMIT 50`)
    .all(state.generation - 1, state.uncertaintyThread ?? "", state.uncertaintyProvider ?? "") as {
    thread_id: string;
    provider_identity: string | null;
    state: string;
    resolved: number;
  }[];
  signal.throwIfAborted();
  database.transaction(() => {
    for (const row of rows) {
      signal.throwIfAborted();
      state.uncertaintyThread = row.thread_id;
      state.uncertaintyProvider = row.provider_identity ?? "";
      const current = database
        .prepare("SELECT host_id FROM discovery_threads WHERE generation=? AND thread_id=?")
        .get(state.generation, row.thread_id) as
        | {
            host_id: string;
          }
        | undefined;
      // Advance over every source row, even if this proof must not be carried.
      if (current && (current.host_id || row.resolved)) {
        continue;
      }
      if (row.resolved) {
        database
          .prepare("INSERT OR IGNORE INTO discovery_resolved VALUES (?,?)")
          .run(state.generation, row.thread_id);
      }
      database
        .prepare(
          "INSERT OR IGNORE INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,'',?,?,NULL,?)",
        )
        .run(state.generation, row.thread_id, row.provider_identity, row.state);
    }
    if (rows.length < PAGE) {
      state.phase = "fingerprint";
    }
    save(database, state);
  });
};

export const createIdentityDiscovery = function createIdentityDiscovery(
  sdk: Sdk,
  openHistory: () => HistoryDatabase,
  now = Date.now,
) {
  let queue = Promise.resolve<unknown>(null);
  const deliveryIds = new WeakMap<IdentityBatch, number>();
  const progress = new WeakMap<IdentityBatch, string>();
  const db = function db() {
    const value = openHistory();
    value.exec(`CREATE TABLE IF NOT EXISTS discovery_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS discovery_environments (generation INTEGER NOT NULL, environment_id TEXT NOT NULL, host_id TEXT NOT NULL, PRIMARY KEY(generation,environment_id));
      CREATE TABLE IF NOT EXISTS discovery_threads (generation INTEGER NOT NULL, thread_id TEXT NOT NULL, host_id TEXT NOT NULL, title TEXT, state TEXT NOT NULL, scanned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(generation,thread_id));
      CREATE INDEX IF NOT EXISTS discovery_pending ON discovery_threads(generation,scanned,thread_id);
      CREATE TABLE IF NOT EXISTS discovery_ownership (generation INTEGER NOT NULL, thread_id TEXT NOT NULL, environment_id TEXT, reason TEXT NOT NULL, PRIMARY KEY(generation,thread_id));
      CREATE INDEX IF NOT EXISTS discovery_ownership_pending ON discovery_ownership(generation,reason,environment_id);
      CREATE INDEX IF NOT EXISTS discovery_ownership_environment ON discovery_ownership(generation,environment_id,reason);
      CREATE TABLE IF NOT EXISTS discovery_resolved (generation INTEGER NOT NULL, thread_id TEXT NOT NULL, PRIMARY KEY(generation,thread_id));
      CREATE TABLE IF NOT EXISTS discovery_rows (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, host_id TEXT NOT NULL, thread_id TEXT NOT NULL, provider_identity TEXT, title TEXT, state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS discovery_delivery ON discovery_rows(generation,host_id,id);
      CREATE TABLE IF NOT EXISTS discovery_receipts (generation INTEGER NOT NULL, host_id TEXT NOT NULL, offset INTEGER NOT NULL, last_id INTEGER NOT NULL, total INTEGER NOT NULL, PRIMARY KEY(generation,host_id));`);
    value.exec(
      "CREATE TABLE IF NOT EXISTS discovery_providers (generation INTEGER NOT NULL,thread_id TEXT NOT NULL,provider TEXT NOT NULL,PRIMARY KEY(generation,thread_id))",
    );
    initializeCatalog(value);
    value
      .prepare("INSERT OR IGNORE INTO discovery_state VALUES (1,?)")
      .run(JSON.stringify(initial(1)));
    return value;
  };
  const advanceOwnership = async function advanceOwnership(
    database: HistoryDatabase,
    state: State,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = database
      .prepare(
        "SELECT environment_id FROM discovery_ownership WHERE generation=? AND reason='pending' ORDER BY environment_id LIMIT 1",
      )
      .get(state.generation) as
      | {
          environment_id: string;
        }
      | undefined;
    if (!pending) {
      state.phase = "events";
      save(database, state);
      return;
    }
    let hostId = "";
    let reason = "no-host";
    try {
      const env = await sdk.environments.get({ environmentId: pending.environment_id, signal });
      signal.throwIfAborted();
      if (env.id === pending.environment_id && env.hostId) {
        ({ hostId } = env);
        reason = "resolved";
      }
    } catch {
      signal.throwIfAborted();
      reason = "lookup-failed";
    }
    signal.throwIfAborted();
    database.transaction(() => {
      if (hostId) {
        database
          .prepare("INSERT OR REPLACE INTO discovery_environments VALUES (?,?,?)")
          .run(state.generation, pending.environment_id, hostId);
        database
          .prepare(`UPDATE discovery_threads SET host_id=? WHERE generation=? AND thread_id IN
          (SELECT thread_id FROM discovery_ownership WHERE generation=? AND environment_id=? AND reason='pending')`)
          .run(hostId, state.generation, state.generation, pending.environment_id);
      }
      database
        .prepare(
          "UPDATE discovery_ownership SET reason=? WHERE generation=? AND environment_id=? AND reason='pending'",
        )
        .run(reason, state.generation, pending.environment_id);
      save(database, state);
    });
  };

  const advance = async function advance(
    database: HistoryDatabase,
    state: State,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (state.phase === "environments") {
      const page = await sdk.environments.list({ limit: PAGE, offset: state.offset, signal });
      signal.throwIfAborted();
      database.transaction(() => {
        for (const env of page) {
          if (env.hostId) {
            database
              .prepare("INSERT OR REPLACE INTO discovery_environments VALUES (?,?,?)")
              .run(state.generation, env.id, env.hostId);
          }
        }
        state.offset += page.length;
        if (page.length < PAGE) {
          state.phase = "active";
          state.offset = 0;
        }
        save(database, state);
      });
      return;
    }
    if (state.phase === "active" || state.phase === "archived") {
      const { phase } = state;
      const page = await sdk.threads.list({
        archived: phase === "archived",
        includeHidden: true,
        limit: PAGE,
        offset: state.offset,
        signal,
      });
      signal.throwIfAborted();
      database.transaction(() => {
        for (const thread of page) {
          if (thread.providerId !== "pi" && thread.providerId !== "codex") {
            continue;
          }
          database
            .prepare("INSERT OR REPLACE INTO discovery_providers VALUES (?,?,?)")
            .run(state.generation, thread.id, thread.providerId);
          const env = thread.environmentId
            ? (database
                .prepare(
                  "SELECT host_id FROM discovery_environments WHERE generation=? AND environment_id=?",
                )
                .get(state.generation, thread.environmentId) as
                | {
                    host_id: string;
                  }
                | undefined)
            : undefined;
          let threadState: "deleted" | "archived" | "available" = "deleted";
          if (thread.deletedAt === null) {
            threadState = thread.archivedAt === null ? "available" : "archived";
          }
          const row = identityRowSchema.safeParse({
            providerIdentity: null,
            state: threadState,
            threadId: thread.id,
            title: (thread.title ?? thread.titleFallback)?.slice(0, 256) || null,
          });
          if (!row.success) {
            throw new Error("Identity metadata unavailable");
          }
          database
            .prepare(
              "INSERT OR IGNORE INTO discovery_threads(generation,thread_id,host_id,title,state) VALUES (?,?,?,?,?)",
            )
            .run(state.generation, thread.id, env?.host_id ?? "", row.data.title, row.data.state);
          if (!env) {
            database
              .prepare(`INSERT OR IGNORE INTO discovery_ownership VALUES (?,?,?,
              coalesce((SELECT reason FROM discovery_ownership WHERE generation=? AND environment_id=? AND reason!='pending' LIMIT 1),?))`)
              .run(
                state.generation,
                thread.id,
                thread.environmentId,
                state.generation,
                thread.environmentId,
                thread.environmentId ? "pending" : "no-environment",
              );
          }
        }
        state.offset += page.length;
        state.returnPhase = phase;
        state.threadOffset = page.length < PAGE ? -1 : state.offset;
        state.phase = "ownership";
        save(database, state);
      });
      return;
    }
    if (state.phase === "ownership") {
      return advanceOwnership(database, state, signal);
    }
    if (state.phase === "events") {
      const nextThread = database
        .prepare(
          "SELECT thread_id,host_id,title,state FROM discovery_threads WHERE generation=? AND scanned=0 ORDER BY thread_id LIMIT 1",
        )
        .get(state.generation) as
        | {
            thread_id: string;
            host_id: string;
            title: string | null;
            state: "available" | "archived" | "deleted";
          }
        | undefined;
      if (!nextThread) {
        if (state.threadOffset < 0) {
          state.phase = state.returnPhase === "active" ? "archived" : "evidence";
          state.offset = 0;
        } else {
          state.phase = state.returnPhase;
          state.offset = state.threadOffset;
        }
        save(database, state);
        return;
      }
      if (state.threadId !== nextThread.thread_id) {
        state.threadId = nextThread.thread_id;
        state.afterSeq = 0;
      }
      let page: Awaited<ReturnType<Sdk["threads"]["events"]["list"]>>;
      try {
        page = await sdk.threads.events.list({
          afterSeq: String(state.afterSeq),
          limit: String(PAGE),
          order: "asc",
          signal,
          threadId: nextThread.thread_id,
          types: ["thread/identity"],
        });
      } catch (error) {
        signal.throwIfAborted();
        if (
          typeof error !== "object" ||
          error === null ||
          !("status" in error && error.status === 404) ||
          !("code" in error && error.code === "thread_not_found")
        ) {
          throw error;
        }
        database.transaction(() => {
          database
            .prepare("DELETE FROM discovery_threads WHERE generation=? AND thread_id=?")
            .run(state.generation, nextThread.thread_id);
          state.threadId = null;
          state.afterSeq = 0;
          save(database, state);
        });
        return;
      }
      signal.throwIfAborted();
      database.transaction(() => {
        if (state.afterSeq === 0) {
          database
            .prepare(
              "INSERT OR IGNORE INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,?,?,NULL,?,?)",
            )
            .run(
              state.generation,
              nextThread.host_id,
              nextThread.thread_id,
              nextThread.host_id ? nextThread.title : null,
              nextThread.state,
            );
        }
        if (
          state.afterSeq === 0 &&
          nextThread.host_id &&
          database
            .prepare(
              "SELECT 1 FROM discovery_rows WHERE generation=? AND host_id='' AND thread_id=? LIMIT 1",
            )
            .get(state.generation - 1, nextThread.thread_id)
        ) {
          // Resolve earlier host-neutral uncertainty on every host without
          // claiming this thread belongs to any other receiving host.
          database
            .prepare("INSERT OR IGNORE INTO discovery_resolved VALUES (?,?)")
            .run(state.generation, nextThread.thread_id);
          database
            .prepare(
              "INSERT OR IGNORE INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,'',?,NULL,NULL,?)",
            )
            .run(state.generation, nextThread.thread_id, nextThread.state);
        }
        const provider = database
          .prepare("SELECT provider FROM discovery_providers WHERE generation=? AND thread_id=?")
          .get(state.generation, nextThread.thread_id) as
          | {
              provider: string;
            }
          | undefined;
        let seq = state.afterSeq;
        for (const event of page) {
          // Reject non-progressing or wrong-scope pages instead of declaring completeness.
          if (
            !Number.isSafeInteger(event.seq) ||
            event.seq <= seq ||
            event.type !== "thread/identity" ||
            event.threadId !== nextThread.thread_id
          ) {
            throw new Error("Identity page unavailable");
          }
          ({ seq } = event);
          const row = identityRowSchema.safeParse({
            providerIdentity: event.data.providerThreadId,
            state: nextThread.state,
            threadId: nextThread.thread_id,
            title: nextThread.host_id ? nextThread.title : null,
          });
          if (!row.success) {
            throw new Error("Identity evidence unavailable");
          }
          database
            .prepare(
              "INSERT OR IGNORE INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,?,?,?,?,?)",
            )
            .run(
              state.generation,
              nextThread.host_id,
              nextThread.thread_id,
              provider?.provider === "codex"
                ? `codex-native:${row.data.providerIdentity}`
                : row.data.providerIdentity,
              nextThread.host_id ? nextThread.title : null,
              nextThread.state,
            );
        }
        state.afterSeq = seq;
        if (page.length < PAGE) {
          database
            .prepare("UPDATE discovery_threads SET scanned=1 WHERE generation=? AND thread_id=?")
            .run(state.generation, nextThread.thread_id);
          state.threadId = null;
          state.afterSeq = 0;
        }
        save(database, state);
      });
    }
    if (state.phase === "evidence") {
      return carryOwnedEvidence(database, state, signal);
    }
    if (state.phase === "uncertainty") {
      return carryUnresolvedEvidence(database, state, signal);
    }
    if (state.phase === "fingerprint") {
      database.transaction(() => {
        if (fingerprintCatalog(database, state.generation, state.catalog, signal)) {
          state.phase = "complete";
          state.finishedAt = now();
          state.retained = true;
        }
        save(database, state);
      });
    }
  };
  const readNextBatch = async function readNextBatch(
    hostId: string,
    signal: AbortSignal,
    refresh: boolean,
  ): Promise<IdentityBatch> {
    signal.throwIfAborted();
    const database = db();
    let state = JSON.parse(
      (
        database.prepare("SELECT value FROM discovery_state WHERE id=1").get() as {
          value: string;
        }
      ).value,
    ) as State;
    if (state.evidenceAll === undefined) {
      state.evidenceAll = true;
      if (state.phase === "uncertainty" || state.phase === "fingerprint") {
        state.phase = "evidence";
        state.catalog = emptyCatalogCursor();
        database.prepare("DELETE FROM discovery_catalogs WHERE generation=?").run(state.generation);
      }
      save(database, state);
    }
    if (refresh && state.phase === "complete" && now() - state.finishedAt >= 60000) {
      state = initial(state.generation + 1, !state.retained);
      save(database, state);
    }
    // Metadata lookup failures are explicit per-entry uncertainty. Other failures
    // must reach the caller, not masquerade as a successful partial heartbeat.
    if (state.retained && state.phase !== "complete") {
      pruneCatalogSnapshots(database, state.generation, signal);
    }
    const advanceWithinLimit = async function advanceWithinLimit(remaining: number): Promise<void> {
      if (remaining === 0 || state.phase === "complete") {
        return;
      }
      await advance(database, state, signal);
      await advanceWithinLimit(remaining - 1);
    };
    if (state.phase !== "complete") {
      await advanceWithinLimit(4);
    }
    signal.throwIfAborted();
    if (state.phase !== "complete") {
      const batch = { generation: state.generation, hostId, offset: 0, rows: [], total: null };
      const pendingThread = database
        .prepare(
          "SELECT thread_id FROM discovery_threads WHERE generation=? AND scanned=0 ORDER BY thread_id LIMIT 1",
        )
        .get(state.generation);
      const pendingOwner = database
        .prepare(
          "SELECT environment_id FROM discovery_ownership WHERE generation=? AND reason='pending' ORDER BY environment_id LIMIT 1",
        )
        .get(state.generation);
      progress.set(
        batch,
        createHash("sha256")
          .update(JSON.stringify([state, pendingThread, pendingOwner]))
          .digest("hex"),
      );
      return batch;
    }
    const catalog = deliveryCatalog(database, state.generation, hostId);
    const { generation } = catalog;
    if (state.retained) {
      pruneCatalogSnapshots(database, state.generation, signal);
    }
    let receipt = database
      .prepare(
        "SELECT offset,last_id,total FROM discovery_receipts WHERE generation=? AND host_id=?",
      )
      .get(generation, hostId) as
      | {
          offset: number;
          last_id: number;
          total: number;
        }
      | undefined;
    if (!receipt) {
      database
        .prepare("INSERT INTO discovery_receipts VALUES (?,?,0,0,?)")
        .run(generation, hostId, catalog.total);
      receipt = { last_id: 0, offset: 0, total: catalog.total };
    }
    const rows = database
      .prepare(
        "SELECT id,thread_id AS threadId,provider_identity AS providerIdentity,title,state,host_id,EXISTS(SELECT 1 FROM discovery_resolved d WHERE d.generation=r.generation AND d.thread_id=r.thread_id) AS ownership_resolved FROM discovery_rows r WHERE generation=? AND host_id IN (?, '') AND id>? ORDER BY id LIMIT 100",
      )
      .all(generation, hostId, receipt.last_id) as (IdentityBatch["rows"][number] & {
      id: number;
      host_id: string;
      ownership_resolved: number;
    })[];
    const batch = {
      generation,
      hostId,
      offset: receipt.offset,
      rows: rows.map(({ id: _id, host_id, ownership_resolved, ...row }) => ({
        ...row,
        ...(row.providerIdentity?.startsWith("codex-native:")
          ? { provider: "codex-native" as const, providerIdentity: row.providerIdentity.slice(13) }
          : {}),
        ...(host_id ? {} : { ownershipUnknown: !ownership_resolved }),
      })),
      total: receipt.total,
    };
    deliveryIds.set(batch, rows.at(-1)?.id ?? receipt.last_id);
    progress.set(
      batch,
      createHash("sha256")
        .update(JSON.stringify([state, batch.generation, batch.offset, batch.total]))
        .digest("hex"),
    );
    return batch;
  };
  return {
    delivered(batch: IdentityBatch) {
      const lastId = deliveryIds.get(batch);
      if (batch.total === null || lastId === undefined) {
        return;
      }
      db()
        .prepare(
          "UPDATE discovery_receipts SET offset=max(offset,?),last_id=max(last_id,?) WHERE generation=? AND host_id=?",
        )
        .run(batch.offset + batch.rows.length, lastId, batch.generation, batch.hostId);
    },
    next(hostId: string, signal: AbortSignal, refresh = true) {
      const result = queue.then(() => readNextBatch(hostId, signal, refresh));
      queue = result.catch(() => null);
      return result;
    },
    progress(batch: IdentityBatch) {
      return progress.get(batch) ?? "";
    },
    resetDelivery(batch: IdentityBatch) {
      if (batch.total === null || !deliveryIds.has(batch)) {
        return;
      }
      db()
        .prepare(
          "UPDATE discovery_receipts SET offset=0,last_id=0 WHERE generation=? AND host_id=?",
        )
        .run(batch.generation, batch.hostId);
    },
  };
};
