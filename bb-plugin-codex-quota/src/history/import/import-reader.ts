import { keepUncertainUsage, uncertainCandidate } from "./import-uncertain.js";
import type { UncertainReason } from "./import-uncertain.js";
import { whileAsync } from "../../serial.js";
import { realpath } from "node:fs/promises";
import nodePath from "node:path";
import { setImmediate as yieldWork } from "node:timers/promises";
import type { HistoryDatabase } from "../storage/history-storage.js";
import type { ImportDiagnostic } from "./import-contract.js";
import { recordConfirmedRelationship, verifyWorkspaceAlias } from "../identity/identity-storage.js";
import {
  admitImportedUsage,
  confirmedReplay,
  excludeCompactIdentity,
} from "../storage/history-projection.js";
import { confinedFile, revalidateFile } from "./import-source.js";
import { parseLine, importedHeaderSchema, entryIdentity, importedUsage } from "./import-parser.js";
import { diagnostic, omit } from "./import-state.js";
import type { Frozen, Generation, Candidate, ImportOptions } from "./import-state.js";
import { validateFrozen } from "./import-catalog.js";

const { basename, join, normalize } = nodePath;
export const header = async function header(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  c: Candidate,
  o: ImportOptions,
) {
  let source: Awaited<ReturnType<typeof confinedFile>> | undefined;
  const previousBytes = g.bytes;
  try {
    o.signal.throwIfAborted();
    source = await confinedFile(f.roots[c.root], c.name);
    await revalidateFile(source.file, f.roots[c.root], c.name, source.stamp);
    o.signal.throwIfAborted();
    const bytes = Buffer.alloc(Math.min(64 * 1024, source.stamp.size));
    o.bodyRead?.();
    const { bytesRead } = await source.file.read(bytes, 0, bytes.length, 0);
    g.bytes += bytesRead;
    const end = bytes.subarray(0, bytesRead).indexOf(10);
    if (end === -1) {
      omit(db, g, c, bytesRead >= 64 * 1024 ? "oversize-record" : "invalid-record");
      return;
    }
    let parsed: ReturnType<typeof importedHeaderSchema.safeParse>;
    try {
      parsed = importedHeaderSchema.safeParse(parseLine(bytes.subarray(0, end)));
    } catch {
      omit(db, g, c, "invalid-record");
      return;
    }
    if (!parsed.success) {
      omit(db, g, c, "invalid-record");
      return;
    }
    await recordHeader(db, g, f, c, source, parsed.data, end + 1, o.signal);
  } catch {
    if (o.signal.aborted) {
      throw o.signal.reason;
    }
    omit(db, g, c, source ? "source-changed" : "missing-source");
  } finally {
    if (source) {
      await source.file.close();
    }
    if (g.bytes !== previousBytes) {
      db.prepare("UPDATE import_generations SET bytes=? WHERE id=?").run(g.bytes, g.id);
    }
  }
};
const recordHeader = async function recordHeader(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  c: Candidate,
  source: Awaited<ReturnType<typeof confinedFile>>,
  h: ReturnType<typeof importedHeaderSchema.parse>,
  offset: number,
  signal: AbortSignal,
): Promise<void> {
  let workspace = h.cwd;
  let uncertainty: UncertainReason | null = null;
  try {
    workspace = await realpath(h.cwd);
  } catch {
    uncertainty = "workspace-unverified";
  }
  if (!f.workspaces.some((w) => w.resolved === workspace)) {
    uncertainty = "workspace-unverified";
  }
  if (uncertainty && !f.includeUncertain) {
    omit(db, g, c, uncertainty);
    return;
  }
  await revalidateFile(source.file, f.roots[c.root], c.name, source.stamp);
  signal.throwIfAborted();
  // Parent is a claim until its independently verified confined source and entry chain agree.
  let parent: string | null = null;
  if (h.parentSession) {
    const claimed = normalize(h.parentSession);
    const allowed = f.roots.find(
      (r) =>
        claimed === join(r.configured, basename(claimed)) ||
        claimed === join(r.resolved, basename(claimed)),
    );
    if (allowed) {
      parent = join(allowed.resolved, basename(claimed));
    } else {
      if (!f.includeUncertain) {
        omit(db, g, c, "unresolved-ancestry");
        return;
      }
      uncertainty ??= "unresolved-ancestry";
    }
  }
  if (
    parent &&
    !db.prepare("SELECT 1 FROM import_candidates WHERE generation=? AND path=?").get(g.id, parent)
  ) {
    if (!f.includeUncertain) {
      omit(db, g, c, "unresolved-ancestry");
      return;
    }
    uncertainty ??= "unresolved-ancestry";
  }
  if (uncertainty) {
    parent = null;
    db.prepare("INSERT OR REPLACE INTO import_uncertain_candidates VALUES (?,?,?)").run(
      g.id,
      c.path,
      uncertainty,
    );
    diagnostic(db, g, uncertainty);
  }
  db.prepare(
    "UPDATE import_candidates SET state='ready',offset=?,stamp=?,session=?,workspace=?,parent=? WHERE generation=? AND path=?",
  ).run(offset, JSON.stringify(source.stamp), h.id, h.cwd, parent, g.id, c.path);
  if (c.provider && !uncertainty) {
    await verifyWorkspaceAlias(db, h.cwd, workspace, realpath);
    await revalidateFile(source.file, f.roots[c.root], c.name, source.stamp);
    signal.throwIfAborted();
    recordConfirmedRelationship(db, {
      providerIdentity: c.provider,
      sessionId: h.id,
      workspace: h.cwd,
    });
  }
};
interface Entry {
  parent_entry: string | null;
  event_id: string | null;
}
const findImportAncestor = function findImportAncestor(
  db: HistoryDatabase,
  generation: Generation["id"],
  c: Candidate,
  e: {
    id: string;
    parentId: string | null;
  },
): Entry | "unresolved" | undefined {
  let copy: Entry | undefined;
  if (c.parent) {
    const parent = db
      .prepare("SELECT * FROM import_candidates WHERE generation=? AND path=? AND state='done'")
      .get(generation, c.parent) as Candidate | undefined;
    if (!parent || parent.workspace !== c.workspace) {
      return "unresolved";
    }
    copy = db
      .prepare(
        "SELECT parent_entry,event_id FROM import_entries WHERE generation=? AND path=? AND entry=?",
      )
      .get(generation, c.parent, e.id) as Entry | undefined;
    const prior = e.parentId
      ? db
          .prepare("SELECT 1 FROM import_entries WHERE generation=? AND path=? AND entry=?")
          .get(generation, c.path, e.parentId)
      : null;
    if ((copy && copy.parent_entry !== e.parentId) || (!copy && (!e.parentId || !prior))) {
      return "unresolved";
    }
  }
  if (
    !copy &&
    db
      .prepare(
        // A recorded copy is related only through the verified per-generation entry chain.
        // Session or entry equality alone must not turn an unrelated source into ancestry.
        `WITH RECURSIVE related(generation,path,entry,parent_entry,event_id) AS (
          SELECT e.generation,e.path,e.entry,e.parent_entry,e.event_id
          FROM import_entries e JOIN import_candidates c
            ON c.generation=e.generation AND c.path=e.path
          WHERE e.entry=? AND c.session=? AND c.workspace=? AND e.parent_entry IS ?
          UNION
          SELECT e.generation,e.path,e.entry,e.parent_entry,e.event_id
          FROM related p JOIN import_candidates c
            ON c.generation=p.generation AND c.parent=p.path
          JOIN import_entries e ON e.generation=c.generation AND e.path=c.path
            AND e.entry=p.entry AND e.parent_entry IS p.parent_entry AND e.event_id IS p.event_id
          WHERE c.workspace=?
        )
        SELECT 1 FROM import_entries e JOIN import_candidates c
          ON c.generation=e.generation AND c.path=e.path
        WHERE e.entry=? AND c.session<>? AND NOT EXISTS (
          SELECT 1 FROM related r WHERE r.generation=e.generation AND r.path=e.path AND r.entry=e.entry
        ) LIMIT 1`,
      )
      .get(e.id, c.session, c.workspace, e.parentId, c.workspace, e.id, c.session)
  ) {
    return "unresolved";
  }
  return copy;
};
const projectImportUsage = function projectImportUsage(
  db: HistoryDatabase,
  g: Generation,
  entryId: string,
  usage: ReturnType<typeof importedUsage>,
  copy: Entry | undefined,
  exclude: (reason: "unresolved-ancestry" | "unresolved-overlap") => void,
): string | null | undefined {
  let eventId: string | null = copy?.event_id ?? null;
  if (usage.kind === "invalid") {
    diagnostic(db, g, "invalid-record");
    return undefined;
  }
  if (
    usage.kind === "usage" &&
    usage.record.occurredAt >= g.start_at &&
    usage.record.occurredAt <= g.end_at
  ) {
    if (copy) {
      const original = copy.event_id ? confirmedReplay(db, copy.event_id, usage.record) : null;
      if (!original) {
        exclude("unresolved-ancestry");
        return undefined;
      }
      ({ eventId } = original);
      g.replayed += 1;
    } else {
      const admission = admitImportedUsage(db, usage.record, entryId);
      if (admission.kind === "unresolved-overlap") {
        exclude("unresolved-overlap");
      } else {
        eventId = admission.owner?.eventId ?? null;
        g.records += 1;
      }
    }
  }
  return eventId;
};
const projectEntry = function projectEntry(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  c: Candidate,
  value: unknown,
) {
  const parsed = entryIdentity(value);
  if (!parsed.success) {
    diagnostic(db, g, "invalid-record");
    return;
  }
  const e = parsed.data;
  if (c.session === null || c.workspace === null) {
    diagnostic(db, g, "invalid-record");
    return;
  }
  const usage = importedUsage(value, c.session, c.workspace, c.provider ? c.name : null);
  const uncertainty = f.includeUncertain ? uncertainCandidate(db, g.id, c.path) : undefined;
  if (uncertainty) {
    if (usage.kind === "usage") {
      keepUncertainUsage(db, g, e.id, usage.record, uncertainty);
    } else if (usage.kind === "invalid") {
      diagnostic(db, g, "invalid-record");
    }
    return;
  }
  const exclude = (code: "unresolved-ancestry" | "unresolved-overlap") => {
    if (usage.kind === "usage") {
      if (f.includeUncertain) {
        keepUncertainUsage(db, g, e.id, usage.record, code);
      } else {
        excludeCompactIdentity(db, usage.record.eventId);
      }
    }
    diagnostic(db, g, code);
  };
  const copy = findImportAncestor(db, g.id, c, e);
  if (copy === "unresolved") {
    exclude("unresolved-ancestry");
    return;
  }
  const eventId = projectImportUsage(db, g, e.id, usage, copy, exclude);
  if (eventId === undefined) {
    return;
  }
  db.prepare("INSERT OR IGNORE INTO import_entries VALUES (?,?,?,?,?)").run(
    g.id,
    c.path,
    e.id,
    e.parentId,
    eventId,
  );
};
const validateImportParent = async function validateImportParent(
  db: HistoryDatabase,
  generation: Generation["id"],
  frozen: Frozen,
  path: string,
): Promise<void> {
  const parent = db
    .prepare("SELECT * FROM import_candidates WHERE generation=? AND path=? AND state='done'")
    .get(generation, path) as Candidate | undefined;
  if (!parent || parent.stamp === null) {
    throw new Error("Import parent unavailable");
  }
  const root = frozen.roots[parent.root];
  const { file, stamp } = await confinedFile(root, parent.name, JSON.parse(parent.stamp));
  try {
    await revalidateFile(file, root, parent.name, stamp);
  } finally {
    await file.close();
  }
};
export const slice = async function slice(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  c: Candidate,
  o: ImportOptions,
  budget: {
    bytes: number;
    rows: number;
  },
) {
  let source: Awaited<ReturnType<typeof confinedFile>> | undefined;
  try {
    if (c.stamp === null) {
      throw new Error("Import source stamp unavailable");
    }
    source = await confinedFile(f.roots[c.root], c.name, JSON.parse(c.stamp));
    await validateFrozen(f);
    await revalidateFile(source.file, f.roots[c.root], c.name, source.stamp);
    o.signal.throwIfAborted();
    if (c.parent) {
      await validateImportParent(db, g.id, f, c.parent);
    }
    const { size } = source.stamp;
    const length = Math.min(budget.bytes, size - c.offset);
    if (!length) {
      db.prepare("UPDATE import_candidates SET state='done' WHERE generation=? AND path=?").run(
        g.id,
        c.path,
      );
      return;
    }
    const bytes = Buffer.alloc(length);
    o.bodyRead?.();
    const { bytesRead } = await source.file.read(bytes, 0, length, c.offset);
    g.bytes += bytesRead;
    budget.bytes -= bytesRead;
    let at = 0;
    const operations: { value?: unknown; code?: ImportDiagnostic }[] = [];
    const parseUntilYield = (): boolean => {
      while (at < bytesRead && budget.rows > 0) {
        const end = bytes.subarray(0, bytesRead).indexOf(10, at);
        if (end === -1) {
          if (c.dropping || bytesRead - at >= 1024 * 1024) {
            if (!c.dropping) {
              operations.push({ code: "oversize-record" });
            }
            c.dropping = 1;
            at = bytesRead;
          } else if (c.offset + bytesRead === size) {
            operations.push({ code: "invalid-record" });
            at = bytesRead;
          }
          return false;
        }
        budget.rows -= 1;
        if (c.dropping) {
          c.dropping = 0;
        } else if (end - at > 1024 * 1024) {
          operations.push({ code: "oversize-record" });
        } else {
          try {
            operations.push({ value: parseLine(bytes.subarray(at, end)) });
          } catch {
            operations.push({ code: "invalid-record" });
          }
        }
        at = end + 1;
        if (operations.length % 25 === 0) {
          return true;
        }
      }
      return false;
    };
    await whileAsync(async () => {
      if (!parseUntilYield()) {
        return false;
      }
      await yieldWork();
      o.signal.throwIfAborted();
      return true;
    });
    await revalidateFile(source.file, f.roots[c.root], c.name, source.stamp);
    o.signal.throwIfAborted();
    db.transaction(() => {
      for (const op of operations) {
        o.signal.throwIfAborted();
        if (op.code) {
          diagnostic(db, g, op.code);
        } else {
          projectEntry(db, g, f, c, op.value);
        }
      }
      c.offset += at;
      db.prepare(
        "UPDATE import_candidates SET offset=?,dropping=?,state=? WHERE generation=? AND path=?",
      ).run(c.offset, c.dropping, c.offset === size ? "done" : "ready", g.id, c.path);
      db.prepare("UPDATE import_generations SET bytes=?,records=?,replayed=? WHERE id=?").run(
        g.bytes,
        g.records,
        g.replayed,
        g.id,
      );
    });
  } catch {
    if (o.signal.aborted) {
      throw o.signal.reason;
    }
    omit(db, g, c, "source-changed");
  } finally {
    if (source) {
      await source.file.close();
    }
  }
};
