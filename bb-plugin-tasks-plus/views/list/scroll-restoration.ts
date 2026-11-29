import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { ListFilterState } from "./filter-bar.js";
import type { TaskSort } from "../../shared/pagination.js";

const STORAGE_PREFIX = "bb-tasks:list-scroll:";

const memoryFallback = new Map<string, number>();

const storage = function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

export const listScrollScopeKey = function listScrollScopeKey(params: {
  projectId: string | null;
  activeOnly: boolean;
  filters: ListFilterState;
  sort: TaskSort;
}): string {
  const list =
    params.projectId !== null
      ? `project:${params.projectId}`
      : params.activeOnly
        ? "active"
        : "all";
  const statuses = JSON.stringify([...params.filters.statuses].sort());
  const priorities = JSON.stringify([...params.filters.priorities].sort());
  const labels = JSON.stringify([...params.filters.labelNames].sort());
  const dependency =
    params.filters.dependency === undefined ? "" : `|d=${params.filters.dependency}`;
  return `${list}|s=${statuses}|p=${priorities}|l=${labels}${dependency}|sort=${params.sort}`;
};

export const readListScroll = function readListScroll(scopeKey: string): number | null {
  const memory = memoryFallback.get(scopeKey);
  if (memory !== undefined) {
    return memory;
  }
  const store = storage();
  if (store === null) {
    return null;
  }
  let raw: string | null;
  try {
    raw = store.getItem(STORAGE_PREFIX + scopeKey);
  } catch {
    return null;
  }
  if (raw === null || !/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : null;
};

export const writeListScroll = function writeListScroll(scopeKey: string, offset: number): void {
  const rounded = Math.max(0, Math.round(offset));
  memoryFallback.set(scopeKey, rounded);
  const store = storage();
  if (store === null) {
    return;
  }
  try {
    store.setItem(STORAGE_PREFIX + scopeKey, String(rounded));
  } catch {
    // The current scroll position does not depend on persistence.
  }
};

export const resolveRestoreTarget = function resolveRestoreTarget(
  saved: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const max = Math.max(0, scrollHeight - clientHeight);
  return Math.min(Math.max(0, saved), max);
};

interface ListScrollState {
  /** Hidden mounted panes have no measurable scroll range. */
  visible?: boolean;
  contentReady: boolean;
  loading: boolean;
  revision: number | string;
}

export const useListScrollRestoration = function useListScrollRestoration(
  ref: RefObject<HTMLDivElement | null>,
  scopeKey: string,
  state: ListScrollState,
): void {
  const { contentReady, loading, revision, visible = true } = state;
  const restoredScope = useRef<string | null>(null);
  const pending = useRef<{
    target: number;
    applied: number;
    revision?: ListScrollState["revision"];
  }>(null);
  const lastOffset = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) {
      return;
    }
    if (!visible) {
      restoredScope.current = null;
      return;
    }
    if (restoredScope.current === scopeKey) {
      return;
    }
    if (!contentReady) {
      el.scrollTop = 0;
      return;
    }
    restoredScope.current = scopeKey;
    const saved = readListScroll(scopeKey);
    if (saved === null) {
      el.scrollTop = 0;
      pending.current = null;
      return;
    }
    const clamped = resolveRestoreTarget(saved, el.scrollHeight, el.clientHeight);
    el.scrollTop = clamped;
    pending.current = clamped < saved && loading ? { target: saved, applied: clamped } : null;
  }, [ref, scopeKey, contentReady, loading, visible]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) {
      return;
    }
    if (!visible || restoredScope.current !== scopeKey) {
      return;
    }
    const restore = pending.current;
    if (!restore || (loading && restore.revision === revision)) {
      return;
    }
    const clamped = resolveRestoreTarget(restore.target, el.scrollHeight, el.clientHeight);
    el.scrollTop = clamped;
    pending.current =
      clamped < restore.target && loading
        ? { target: restore.target, applied: clamped, revision }
        : null;
  }, [ref, scopeKey, revision, loading, visible]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || !visible) {
      return;
    }
    lastOffset.current = null;
    let raf = 0;
    const onScroll = () => {
      if (restoredScope.current !== scopeKey) {
        return;
      }
      const restore = pending.current;
      if (restore && Math.abs(el.scrollTop - restore.applied) > 2) {
        pending.current = null;
      }
      lastOffset.current = el.scrollTop;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => writeListScroll(scopeKey, el.scrollTop));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
      if (restoredScope.current === scopeKey && lastOffset.current !== null) {
        writeListScroll(scopeKey, lastOffset.current);
      }
    };
  }, [ref, scopeKey, visible]);
};
