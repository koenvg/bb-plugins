import { useSyncExternalStore } from "react";

export const DARK_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

interface MediaQueryRef {
  mql: MediaQueryList;
  subscribe: (notify: () => void) => () => void;
}

const mediaQueryCache = new Map<string, MediaQueryRef>();

const createMediaQueryRef = function createMediaQueryRef(query: string): MediaQueryRef | null {
  if (typeof window === "undefined" || !window.matchMedia) {
    return null;
  }

  let ref = mediaQueryCache.get(query);
  if (ref) {
    return ref;
  }

  const mql = window.matchMedia(query);
  const listeners = new Set<() => void>();
  const onChange = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  ref = {
    mql,
    subscribe(notify) {
      const wasEmpty = listeners.size === 0;
      listeners.add(notify);
      if (wasEmpty) {
        mql.addEventListener("change", onChange);
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) {
          mql.removeEventListener("change", onChange);
          mediaQueryCache.delete(query);
        }
      };
    },
  };
  mediaQueryCache.set(query, ref);
  return ref;
};

const noop = function noop() {
  // No-op unsubscribe when matchMedia is unavailable.
};

export const subscribeMediaQuery = function subscribeMediaQuery(
  query: string,
  notify: () => void,
): () => void {
  return createMediaQueryRef(query)?.subscribe(notify) ?? noop;
};

export const getMediaQuerySnapshot = function getMediaQuerySnapshot(query: string): boolean {
  if (typeof window === "undefined" || !window.matchMedia) {
    return false;
  }
  return mediaQueryCache.get(query)?.mql.matches ?? window.matchMedia(query).matches;
};

export const useMediaQuery = function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => subscribeMediaQuery(query, notify),
    () => getMediaQuerySnapshot(query),
    () => false,
  );
};

export const usePrefersReducedMotion = function usePrefersReducedMotion(): boolean {
  return useMediaQuery(REDUCED_MOTION_QUERY);
};
