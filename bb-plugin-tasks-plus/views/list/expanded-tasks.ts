import { useCallback, useState } from "react";
import type { ListTreeEntry } from "./lib.js";

export const EXPANDED_TASKS_STORAGE_KEY = "bb-tasks:list-expanded";
export const EXPANDED_TASKS_VERSION = 1 as const;

interface StoredDocumentV1 {
  version: typeof EXPANDED_TASKS_VERSION;
  scopes: Record<string, string[]>;
}

interface ParsedStorage {
  scopes: Record<string, unknown>;
  isFutureVersion: boolean;
}

const readStorage = function readStorage(): ParsedStorage | null {
  try {
    const raw = window.localStorage.getItem(EXPANDED_TASKS_STORAGE_KEY);
    if (raw === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.version !== "number" ||
      record.version < EXPANDED_TASKS_VERSION ||
      record.scopes === null ||
      typeof record.scopes !== "object" ||
      Array.isArray(record.scopes)
    ) {
      return null;
    }
    return {
      isFutureVersion: record.version > EXPANDED_TASKS_VERSION,
      scopes: record.scopes as Record<string, unknown>,
    };
  } catch {
    return null;
  }
};

const validIds = function validIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.filter((id): id is string => typeof id === "string"))];
};

export const loadExpandedTasks = function loadExpandedTasks(scope: string): Set<string> {
  return new Set(validIds(readStorage()?.scopes[scope]));
};

export const storeExpandedTasks = function storeExpandedTasks(
  scope: string,
  ids: ReadonlySet<string>,
  knownIds: ReadonlySet<string>,
): void {
  try {
    const existing = readStorage();
    if (existing?.isFutureVersion) {
      return;
    }
    const scopes: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(existing?.scopes ?? {})) {
      scopes[key] = validIds(value);
    }
    scopes[scope] = [...ids].filter((id) => knownIds.has(id));
    const document: StoredDocumentV1 = {
      scopes,
      version: EXPANDED_TASKS_VERSION,
    };
    window.localStorage.setItem(EXPANDED_TASKS_STORAGE_KEY, JSON.stringify(document));
  } catch {
    // The current expansion state remains usable without persistence.
  }
};

interface SessionToggles {
  filterKey: string | null;
  overrides: ReadonlyMap<string, boolean>;
}

const NO_OVERRIDES: ReadonlyMap<string, boolean> = new Map();

export const useExpandedTasks = function useExpandedTasks(
  scope: string,
  filterKey: string | null,
  knownIds: ReadonlySet<string>,
) {
  const [expansion, setExpansion] = useState(() => ({ saved: loadExpandedTasks(scope), scope }));
  const saved = expansion.scope === scope ? expansion.saved : loadExpandedTasks(scope);
  if (expansion.scope !== scope) {
    setExpansion({ saved, scope });
  }
  const [session, setSession] = useState<SessionToggles>({
    filterKey,
    overrides: NO_OVERRIDES,
  });
  const overrides = session.filterKey === filterKey ? session.overrides : NO_OVERRIDES;
  if (session.filterKey !== filterKey) {
    setSession({ filterKey, overrides });
  }

  const isExpanded = useCallback(
    (entry: ListTreeEntry): boolean =>
      filterKey === null
        ? saved.has(entry.task.id)
        : (overrides.get(entry.task.id) ?? entry.autoExpand),
    [filterKey, saved, overrides],
  );
  const toggle = useCallback(
    (entry: ListTreeEntry) => {
      const { id } = entry.task;
      if (filterKey === null) {
        const next = new Set(saved);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        storeExpandedTasks(scope, next, knownIds);
        setExpansion({ saved: next, scope });
        return;
      }
      setSession({
        filterKey,
        overrides: new Map(overrides).set(id, !isExpanded(entry)),
      });
    },
    [filterKey, saved, scope, knownIds, overrides, isExpanded],
  );

  return { isExpanded, toggle };
};
