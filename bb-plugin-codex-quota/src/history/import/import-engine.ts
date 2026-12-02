import { randomUUID } from "node:crypto";
import { setImmediate as yieldWork } from "node:timers/promises";
import { whileAsync } from "../../serial.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { importCommandSchema } from "./import-contract.js";
import type { ImportCommand, ImportView } from "./import-contract.js";
import {
  initializeImport,
  unfinished,
  config,
  importStatus,
  diagnostic,
  omit,
} from "./import-state.js";
import type { Frozen, Generation, Candidate, ImportOptions } from "./import-state.js";
import { freeze, validateFrozen, discover } from "./import-catalog.js";
import { header, slice } from "./import-reader.js";

export type { ImportOptions } from "./import-state.js";
const cycle = async function cycle(db: HistoryDatabase, g: Generation, o: ImportOptions) {
  const f = JSON.parse(g.frozen) as Frozen;
  await validateFrozen(f);
  o.signal.throwIfAborted();
  if (g.phase === "discover") {
    await discover(db, g, f, o.signal);
    return;
  }
  const budget = {
    bytes: Math.max(2 * 1024 * 1024, Math.min(o.bytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024)),
    rows: Math.max(1, Math.min(o.rows ?? 500, 500)),
  };
  if (g.phase === "headers") {
    const rows = db
      .prepare(
        "SELECT * FROM import_candidates WHERE generation=? AND state='pending' ORDER BY path LIMIT ?",
      )
      .all(g.id, Math.min(budget.rows, 32)) as Candidate[];
    const readHeaders = async function readHeaders(index: number): Promise<void> {
      const candidate = rows[index];
      if (!candidate) {
        return;
      }
      o.signal.throwIfAborted();
      await header(db, g, f, candidate, o);
      await yieldWork();
      await readHeaders(index + 1);
    };
    if (rows.length > 0) {
      await readHeaders(0);
    }
    if (rows.length < Math.min(budget.rows, 32)) {
      g.phase = "read";
      db.prepare("UPDATE import_generations SET phase='read' WHERE id=?").run(g.id);
    }
    return;
  }
  const nextReadyCandidate = (): Candidate | null => {
    while (budget.bytes > 0 && budget.rows > 0) {
      o.signal.throwIfAborted();
      const c = db
        .prepare(
          `SELECT c.* FROM import_candidates c WHERE c.generation=? AND c.state='ready' AND (c.parent IS NULL OR EXISTS(SELECT 1 FROM import_candidates p WHERE p.generation=c.generation AND p.path=c.parent AND p.state='done')) ORDER BY c.path LIMIT 1`,
        )
        .get(g.id) as Candidate | undefined;
      if (c) {
        return c;
      }
      const waiting = db
        .prepare("SELECT * FROM import_candidates WHERE generation=? AND state='ready' LIMIT 1")
        .get(g.id) as Candidate | undefined;
      if (!waiting) {
        db.prepare("UPDATE import_generations SET state='completed' WHERE id=?").run(g.id);
        return null;
      }
      if (f.includeUncertain) {
        diagnostic(db, g, "unresolved-ancestry");
        db.prepare("INSERT OR REPLACE INTO import_uncertain_candidates VALUES (?,?,?)").run(
          g.id,
          waiting.path,
          "unresolved-ancestry",
        );
        db.prepare("UPDATE import_candidates SET parent=NULL WHERE generation=? AND path=?").run(
          g.id,
          waiting.path,
        );
      } else {
        omit(db, g, waiting, "unresolved-ancestry");
      }
      budget.rows -= 1;
    }
    return null;
  };
  await whileAsync(async () => {
    const c = nextReadyCandidate();
    if (!c) {
      return false;
    }
    await slice(db, g, f, c, o, budget);
    await yieldWork();
    return true;
  });
};
const configureImport = async function configureImport(
  db: HistoryDatabase,
  host: string,
  configuration: Extract<
    ImportCommand,
    {
      action: "configure";
    }
  >["configuration"],
  known: string[],
  generation: number,
  signal: AbortSignal,
): Promise<ImportView> {
  try {
    await freeze(configuration, known, generation);
    signal.throwIfAborted();
    db.transaction(() => {
      db.prepare("INSERT OR IGNORE INTO import_host VALUES (1,?)").run(host);
      db.prepare("INSERT OR REPLACE INTO import_config VALUES (?,?)").run(
        host,
        JSON.stringify(configuration),
      );
    });
    return importStatus(db, host);
  } catch {
    return importStatus(db, host, signal.aborted ? "selection-changed" : "invalid-configuration");
  }
};
const startImport = async function startImport(
  db: HistoryDatabase,
  host: string,
  known: string[],
  receipt: {
    generation: number;
    complete: number;
  },
  includeUncertain: boolean,
  o: ImportOptions,
): Promise<"not-configured" | "metadata-incomplete" | "invalid-configuration" | undefined> {
  const configuration = config(db, host);
  if (!configuration) {
    return "not-configured";
  }
  if (!receipt.complete) {
    return "metadata-incomplete";
  }
  let f: Frozen;
  try {
    f = await freeze(configuration, known, receipt.generation);
  } catch {
    return "invalid-configuration";
  }
  f.includeUncertain = includeUncertain;
  o.signal.throwIfAborted();
  const end = new Date((o.now ?? Date.now)());
  const start = new Date(end);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 3);
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, last) - 9);
  db.prepare(
    "INSERT INTO import_generations VALUES (?,?,'stopped',?,?,?,'discover','',1,0,0,0,0,'[]')",
  ).run(randomUUID(), host, start.toISOString(), end.toISOString(), JSON.stringify(f));
  return undefined;
};
export const executeImport = async function executeImport(
  db: HistoryDatabase,
  host: string,
  input: ImportCommand,
  known: string[],
  o: ImportOptions,
): Promise<ImportView> {
  const command = importCommandSchema.parse(input);
  o.signal.throwIfAborted();
  initializeImport(db);
  const owningHost = db.prepare("SELECT host FROM import_host WHERE id=1").get() as
    | {
        host: string;
      }
    | undefined;
  if (owningHost && owningHost.host !== host) {
    return { configuration: null, generation: null, reason: "foreign-host" };
  }
  const receipt = db
    .prepare("SELECT host_id,generation,complete FROM identity_receipt WHERE id=1")
    .get() as {
    host_id: string | null;
    generation: number;
    complete: number;
  };
  if (receipt.host_id && receipt.host_id !== host) {
    return { configuration: null, generation: null, reason: "foreign-host" };
  }
  let g = unfinished(db, host);
  if (command.action === "status") {
    return importStatus(db, host);
  }
  if (command.action === "cancel") {
    if (g) {
      db.prepare("UPDATE import_generations SET state='canceled' WHERE id=?").run(g.id);
    }
    return importStatus(db, host, g ? "ok" : "no-generation");
  }
  if (command.action === "configure") {
    if (g) {
      return importStatus(db, host, "unfinished-generation");
    }
    return configureImport(db, host, command.configuration, known, receipt.generation, o.signal);
  }
  if (command.action === "start") {
    if (g) {
      return importStatus(db, host, "unfinished-generation");
    }
    const failure = await startImport(
      db,
      host,
      known,
      receipt,
      command.includeUncertain === true,
      o,
    );
    if (failure) {
      return importStatus(db, host, failure);
    }
    g = unfinished(db, host);
  }
  if (!g) {
    return importStatus(db, host, "no-generation");
  }
  try {
    await cycle(db, g, o);
  } catch {
    diagnostic(
      db,
      g,
      o.signal.aborted ? "interrupted" : "source-changed",
      o.signal.aborted ? 0 : 1,
    );
  }
  return importStatus(db, host, o.signal.aborted ? "selection-changed" : "ok");
};
