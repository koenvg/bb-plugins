import { useState } from "react";

export interface OverviewLayout {
  width: number;
  maximized: boolean;
}

export const OVERVIEW_LAYOUT_KEY = "bb-github-insight:overview-layout";
export const OVERVIEW_WIDTH = { default: 440, max: 960, min: 360 } as const;

const DEFAULT_LAYOUT: OverviewLayout = { maximized: false, width: OVERVIEW_WIDTH.default };

const clampWidth = function clampWidth(width: number): number {
  return Math.round(Math.min(OVERVIEW_WIDTH.max, Math.max(OVERVIEW_WIDTH.min, width)));
};

const readLayout = function readLayout(): OverviewLayout {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(OVERVIEW_LAYOUT_KEY) ?? "null");
    if (typeof stored !== "object" || stored === null) {
      return DEFAULT_LAYOUT;
    }
    const { width, maximized } = stored as Partial<Record<keyof OverviewLayout, unknown>>;
    return {
      maximized: maximized === true,
      width:
        typeof width === "number" && Number.isFinite(width)
          ? clampWidth(width)
          : OVERVIEW_WIDTH.default,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
};

export const useOverviewLayout = function useOverviewLayout() {
  const [layout, setLayout] = useState(readLayout);

  const save = function save(next: OverviewLayout) {
    setLayout(next);
    try {
      localStorage.setItem(OVERVIEW_LAYOUT_KEY, JSON.stringify(next));
    } catch {
      // Use the new layout for this session even if storage is unavailable.
    }
  };

  const previewWidth = function previewWidth(width: number) {
    setLayout((current) => ({ ...current, width: clampWidth(width) }));
  };

  const commitWidth = function commitWidth(width: number) {
    save({ ...layout, width: clampWidth(width) });
  };

  const resetWidth = function resetWidth() {
    save({ ...layout, width: OVERVIEW_WIDTH.default });
  };

  const toggleMaximized = function toggleMaximized() {
    save({ ...layout, maximized: !layout.maximized });
  };

  return { commitWidth, layout, previewWidth, resetWidth, toggleMaximized };
};
