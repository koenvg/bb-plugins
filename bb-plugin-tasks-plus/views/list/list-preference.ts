import { TASK_PRIORITIES, TASK_STATUSES } from "../../shared/contract.js";
import type { TaskPriority, TaskStatus } from "../../shared/contract.js";
import { TASK_SORTS } from "../../shared/pagination.js";
import type { TaskSort } from "../../shared/pagination.js";
import { EMPTY_FILTERS } from "./filter-bar.js";
import type { DependencyFilter, ListFilterState } from "./filter-bar.js";

export const LIST_PREFERENCE_STORAGE_KEY = "bb-tasks:list-preferences";
export const LIST_PREFERENCE_VERSION = 1 as const;

type ListPreferenceScope = "all" | "active" | `project:${string}`;

export interface ListPreference {
  filters: ListFilterState;
  sort: TaskSort;
  collapsedStatuses: TaskStatus[];
}

export const DEFAULT_LIST_PREFERENCE: ListPreference = {
  filters: EMPTY_FILTERS,
  sort: "manual",
  collapsedStatuses: [],
};

interface StoredDocumentV1 {
  version: typeof LIST_PREFERENCE_VERSION;
  scopes: Record<string, unknown>;
}

export const listPreferenceScope = function listPreferenceScope(
  projectId: string | null,
  activeOnly: boolean,
): ListPreferenceScope {
  if (activeOnly) {
    return "active";
  }
  if (projectId !== null) {
    return `project:${projectId}`;
  }
  return "all";
};

const STATUS_SET = new Set<string>(TASK_STATUSES);
const PRIORITY_SET = new Set<string>(TASK_PRIORITIES);
const SORT_SET = new Set<string>(TASK_SORTS);

const uniqueValidValues = function uniqueValidValues<T extends string>(
  values: unknown,
  allowed: ReadonlySet<string>,
): T[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !allowed.has(value)) {
      continue;
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value as T);
  }
  return result;
};

const uniqueLabelNames = function uniqueLabelNames(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const name = value.trim();
    if (name.length === 0 || seen.has(name)) {
      continue;
    }
    seen.add(name);
    result.push(name);
  }
  return result;
};

const sanitizeDependency = function sanitizeDependency(value: unknown): {
  dependency?: DependencyFilter;
} {
  return value === "ready" || value === "blocked" ? { dependency: value } : {};
};

const sanitizeSort = function sanitizeSort(value: unknown): TaskSort {
  if (typeof value === "string" && SORT_SET.has(value)) {
    return value as TaskSort;
  }
  return DEFAULT_LIST_PREFERENCE.sort;
};

export const sanitizeListPreference = function sanitizeListPreference(
  raw: unknown,
): ListPreference {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      filters: { ...EMPTY_FILTERS },
      sort: DEFAULT_LIST_PREFERENCE.sort,
      collapsedStatuses: [],
    };
  }
  const record = raw as Record<string, unknown>;
  const filtersRaw =
    record.filters !== undefined &&
    record.filters !== null &&
    typeof record.filters === "object" &&
    !Array.isArray(record.filters)
      ? (record.filters as Record<string, unknown>)
      : record;
  return {
    filters: {
      statuses: uniqueValidValues<TaskStatus>(filtersRaw.statuses, STATUS_SET),
      priorities: uniqueValidValues<TaskPriority>(filtersRaw.priorities, PRIORITY_SET),
      labelNames: uniqueLabelNames(filtersRaw.labelNames),
      ...sanitizeDependency(filtersRaw.dependency),
    },
    sort: sanitizeSort(record.sort),
    collapsedStatuses: uniqueValidValues<TaskStatus>(record.collapsedStatuses, STATUS_SET),
  };
};

interface ParsedStorage {
  scopes: Record<string, unknown>;
  isFutureVersion: boolean;
}

const readStorage = function readStorage(): ParsedStorage | null {
  try {
    const raw = window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY);
    if (raw === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const version =
      typeof record.version === "number" && Number.isFinite(record.version) ? record.version : null;
    const isFutureVersion = version !== null && version > LIST_PREFERENCE_VERSION;
    if (
      record.scopes === null ||
      typeof record.scopes !== "object" ||
      Array.isArray(record.scopes)
    ) {
      // A future format can change scope encoding. Keep it read-only even when unreadable.
      return isFutureVersion ? { scopes: {}, isFutureVersion } : null;
    }
    if (version !== null && version < LIST_PREFERENCE_VERSION) {
      return null;
    }
    return {
      scopes: record.scopes as Record<string, unknown>,
      isFutureVersion,
    };
  } catch {
    return null;
  }
};

export const loadListPreference = function loadListPreference(
  scope: ListPreferenceScope,
): ListPreference {
  const document = readStorage();
  if (document === null) {
    return {
      filters: { ...EMPTY_FILTERS },
      sort: DEFAULT_LIST_PREFERENCE.sort,
      collapsedStatuses: [],
    };
  }
  return sanitizeListPreference(document.scopes[scope]);
};

export const storeListPreference = function storeListPreference(
  scope: ListPreferenceScope,
  preference: ListPreference,
): void {
  const sanitized = sanitizeListPreference(preference);
  try {
    const existing = readStorage();
    if (existing?.isFutureVersion) {
      return;
    }
    const scopes = { ...existing?.scopes };
    scopes[scope] = sanitized;
    const document: StoredDocumentV1 = {
      version: LIST_PREFERENCE_VERSION,
      scopes,
    };
    window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, JSON.stringify(document));
  } catch {
    // Keep list preferences in memory when persistence fails.
  }
};
