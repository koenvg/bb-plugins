import { opendir, realpath } from "node:fs/promises";
import nodePath from "node:path";
import type { HistoryDatabase } from "../storage/history-storage.js";
import type { ImportConfiguration } from "./import-contract.js";
import { proveRoot, revalidateRoot } from "./import-source.js";
import { diagnostic } from "./import-state.js";
import type { Frozen, Generation } from "./import-state.js";

const { basename, join, normalize } = nodePath;
export const freeze = async function freeze(
  configuration: ImportConfiguration,
  known: string[],
  catalog: number,
): Promise<Frozen> {
  const workspaces: Frozen["workspaces"] = [];
  const verifyWorkspace = async function verifyWorkspace(index: number): Promise<void> {
    const recorded = configuration.workspaces[index];
    if (recorded === undefined) {
      return;
    }
    const proof = await proveRoot(recorded);
    const isKnown = async function isKnown(index: number): Promise<boolean> {
      const path = known[index];
      if (path === undefined) {
        return false;
      }
      try {
        if ((await realpath(path)) === proof.resolved) {
          return true;
        }
      } catch {
        // An unavailable metadata path cannot confirm the workspace.
      }
      return isKnown(index + 1);
    };
    const verified = await isKnown(0);
    if (!verified) {
      throw new Error("Import workspace unavailable");
    }
    workspaces.push({
      identity: proof.identity,
      recorded: normalize(recorded),
      resolved: proof.resolved,
    });
    await verifyWorkspace(index + 1);
  };
  if (configuration.workspaces.length > 0) {
    await verifyWorkspace(0);
  }
  const roots = await Promise.all(
    [configuration.bbRoot, ...configuration.ordinaryRoots].map(proveRoot),
  );
  if (new Set(roots.map((r) => r.resolved)).size !== roots.length) {
    throw new Error("Import roots overlap");
  }
  return { catalog, roots, workspaces };
};
export const validateFrozen = async function validateFrozen(frozen: Frozen) {
  await frozen.roots.reduce(async (previous, root) => {
    await previous;
    await revalidateRoot(root);
  }, Promise.resolve());
  await frozen.workspaces.reduce(async (previous, w) => {
    await previous;
    await revalidateRoot({
      configured: w.recorded,
      identity: w.identity,
      resolved: w.resolved,
    });
  }, Promise.resolve());
};
const addCandidate = function addCandidate(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  root: number,
  name: string,
  provider: string | null,
) {
  db.prepare(
    "INSERT OR IGNORE INTO import_candidates VALUES (?,?,?,?,?,'pending',0,0,NULL,NULL,NULL,NULL)",
  ).run(g.id, join(f.roots[root].resolved, name), root, name, provider);
};
export const discover = async function discover(
  db: HistoryDatabase,
  g: Generation,
  f: Frozen,
  signal: AbortSignal,
) {
  const providers = db
    .prepare(
      `SELECT DISTINCT provider_identity AS provider FROM identity_edges e JOIN identity_generations g USING(generation) WHERE g.complete=1 AND e.generation<=? AND provider_identity>? ORDER BY provider_identity LIMIT 100`,
    )
    .all(f.catalog, g.provider_cursor) as {
    provider: string;
  }[];
  db.transaction(() => {
    for (const { provider } of providers) {
      signal.throwIfAborted();
      if (
        basename(provider) !== provider ||
        provider === "." ||
        provider === ".." ||
        provider.includes("\\")
      ) {
        diagnostic(db, g, "identity-unresolved");
        continue;
      }
      addCandidate(db, g, f, 0, `${provider}.jsonl`, provider);
    }
    g.provider_cursor = providers.at(-1)?.provider ?? g.provider_cursor;
    db.prepare("UPDATE import_generations SET provider_cursor=? WHERE id=?").run(
      g.provider_cursor,
      g.id,
    );
  });
  if (providers.length === 100) {
    return;
  }
  if (g.root_cursor < f.roots.length) {
    const root = f.roots[g.root_cursor];
    await revalidateRoot(root);
    const directory = await opendir(root.resolved);
    let seen = 0;
    try {
      const readEntries = async function readEntries(): Promise<void> {
        if (seen === 256) {
          return;
        }
        signal.throwIfAborted();
        const entry = await directory.read();
        if (!entry) {
          return;
        }
        seen += 1;
        if (entry.name.endsWith(".jsonl")) {
          addCandidate(db, g, f, g.root_cursor, entry.name, null);
        }
        await readEntries();
      };
      await readEntries();
      if (seen === 256) {
        diagnostic(db, g, "discovery-limit");
      }
    } finally {
      await directory.close();
    }
    g.root_cursor += 1;
    db.prepare("UPDATE import_generations SET root_cursor=? WHERE id=?").run(g.root_cursor, g.id);
    return;
  }
  g.phase = "headers";
  db.prepare("UPDATE import_generations SET phase='headers' WHERE id=?").run(g.id);
};
