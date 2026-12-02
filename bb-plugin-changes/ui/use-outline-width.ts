import { useState } from "react";

export const OUTLINE_WIDTH_KEY = "bb-changes:outline-width";
export const OUTLINE_WIDTH = { default: 320, max: 520, min: 240 } as const;

const clamp = function clamp(width: number): number {
  return Math.round(Math.min(OUTLINE_WIDTH.max, Math.max(OUTLINE_WIDTH.min, width)));
};

const readWidth = function readWidth(): number {
  try {
    const stored = localStorage.getItem(OUTLINE_WIDTH_KEY)?.trim();
    const parsed = stored ? Number(stored) : Number.NaN;
    return Number.isFinite(parsed) ? clamp(parsed) : OUTLINE_WIDTH.default;
  } catch {
    return OUTLINE_WIDTH.default;
  }
};

export const useOutlineWidth = function useOutlineWidth() {
  const [width, setWidth] = useState(readWidth);

  const preview = function preview(next: number) {
    setWidth(clamp(next));
  };

  const commit = function commit(next: number) {
    const clamped = clamp(next);
    setWidth(clamped);
    try {
      localStorage.setItem(OUTLINE_WIDTH_KEY, String(clamped));
    } catch {
      // Keep the resized width for this session even if storage is unavailable.
    }
  };

  const reset = function reset() {
    setWidth(OUTLINE_WIDTH.default);
    try {
      localStorage.removeItem(OUTLINE_WIDTH_KEY);
    } catch {
      // Keep the reset width for this session even if storage is unavailable.
    }
  };

  return { commit, preview, reset, width };
};
