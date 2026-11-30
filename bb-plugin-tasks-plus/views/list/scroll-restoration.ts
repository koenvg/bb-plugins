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
  const list = (() => {
    if (params.projectId === null) {
      if (params.activeOnly) {
        return "active";
      }
      return "all";
    }
    return `project:${params.projectId}`;
  })();
  const statuses = JSON.stringify([...params.filters.statuses].toSorted());
  const priorities = JSON.stringify([...params.filters.priorities].toSorted());
  const labels = JSON.stringify([...params.filters.labelNames].toSorted());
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
  if (raw === null || !/^\d+$/u.test(raw)) {
    return null;
  }
  const value = Number(raw);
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
}

export const useListScrollRestoration = function useListScrollRestoration(
  ref: RefObject<HTMLDivElement | null>,
  scopeKey: string,
  state: ListScrollState,
): void {
  const { contentReady, visible = true } = state;
  const restoredScope = useRef<string | null>(null);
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
    const saved = readListScroll(scopeKey) ?? 0;
    el.scrollTop = resolveRestoreTarget(saved, el.scrollHeight, el.clientHeight);
  }, [ref, scopeKey, contentReady, visible]);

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
