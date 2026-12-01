// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OVERVIEW_LAYOUT_KEY, useOverviewLayout } from "./use-overview-layout";

afterEach(() => localStorage.clear());

const stored = function stored() {
  return JSON.parse(localStorage.getItem(OVERVIEW_LAYOUT_KEY) ?? "null");
};

describe("useOverviewLayout", () => {
  it.each([
    [null, { maximized: false, width: 440 }],
    [
      { maximized: true, width: 600 },
      { maximized: true, width: 600 },
    ],
    [{ width: 5000 }, { maximized: false, width: 960 }],
    [
      { maximized: false, width: 100 },
      { maximized: false, width: 360 },
    ],
    [
      { maximized: "yes", width: "wide" },
      { maximized: false, width: 440 },
    ],
    ["not json", { maximized: false, width: 440 }],
  ])("loads %j as %j", (saved, layout) => {
    if (saved !== null) {
      localStorage.setItem(
        OVERVIEW_LAYOUT_KEY,
        typeof saved === "string" ? saved : JSON.stringify(saved),
      );
    }

    expect(renderHook(() => useOverviewLayout()).result.current.layout).toEqual(layout);
  });

  it("previews a clamped width without saving it", () => {
    const { result } = renderHook(() => useOverviewLayout());

    act(() => result.current.previewWidth(2000));

    expect(result.current.layout.width).toBe(960);
    expect(stored()).toBeNull();
  });

  it("commits a clamped width and saves it with the maximized flag", () => {
    const { result } = renderHook(() => useOverviewLayout());

    act(() => result.current.commitWidth(100));

    expect(result.current.layout.width).toBe(360);
    expect(stored()).toEqual({ maximized: false, width: 360 });
  });

  it("toggles maximized and keeps the width", () => {
    localStorage.setItem(OVERVIEW_LAYOUT_KEY, JSON.stringify({ maximized: false, width: 500 }));
    const { result } = renderHook(() => useOverviewLayout());

    act(() => result.current.toggleMaximized());
    expect(stored()).toEqual({ maximized: true, width: 500 });

    act(() => result.current.toggleMaximized());
    expect(stored()).toEqual({ maximized: false, width: 500 });
  });

  it("resets the width to the default", () => {
    localStorage.setItem(OVERVIEW_LAYOUT_KEY, JSON.stringify({ maximized: true, width: 700 }));
    const { result } = renderHook(() => useOverviewLayout());

    act(() => result.current.resetWidth());

    expect(stored()).toEqual({ maximized: true, width: 440 });
  });
});
