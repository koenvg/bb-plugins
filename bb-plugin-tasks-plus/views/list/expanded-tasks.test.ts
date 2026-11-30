// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { makeTask } from "../../test-fixtures.js";
import {
  EXPANDED_TASKS_STORAGE_KEY,
  EXPANDED_TASKS_VERSION,
  loadExpandedTasks,
  storeExpandedTasks,
  useExpandedTasks,
} from "./expanded-tasks.js";
import type { ListTreeEntry } from "./lib.js";

beforeEach(() => {
  window.localStorage.clear();
});

const entry = function entry(id: string, autoExpand = false): ListTreeEntry {
  return {
    autoExpand,
    children: [],
    dimmed: false,
    subDone: 0,
    subTotal: 1,
    task: makeTask({ id }),
  };
};

describe("expanded task storage", () => {
  it("round-trips expanded ids per scope", () => {
    storeExpandedTasks("project:A", new Set(["T1", "T2"]), new Set(["T1", "T2"]));
    storeExpandedTasks("all", new Set(["T3"]), new Set(["T3"]));

    expect(loadExpandedTasks("project:A")).toEqual(new Set(["T1", "T2"]));
    expect(loadExpandedTasks("all")).toEqual(new Set(["T3"]));
    expect(
      JSON.parse(
        window.localStorage.getItem(EXPANDED_TASKS_STORAGE_KEY) ??
          missingValue("Expected a non-null value"),
      ),
    ).toMatchObject({
      version: EXPANDED_TASKS_VERSION,
    });
  });

  it("loads an empty set from bad stored JSON", () => {
    window.localStorage.setItem(EXPANDED_TASKS_STORAGE_KEY, "{not json");
    expect(loadExpandedTasks("all")).toEqual(new Set());

    window.localStorage.setItem(
      EXPANDED_TASKS_STORAGE_KEY,
      JSON.stringify({ scopes: { all: [1, "T1", null] }, version: 1 }),
    );
    expect(loadExpandedTasks("all")).toEqual(new Set(["T1"]));
  });

  it("drops ids that are not in scope when it writes", () => {
    storeExpandedTasks("all", new Set(["T1", "GONE"]), new Set(["T1"]));
    expect(loadExpandedTasks("all")).toEqual(new Set(["T1"]));
  });

  it("does not overwrite a document from a newer version", () => {
    const future = JSON.stringify({ scopes: {}, version: 99 });
    window.localStorage.setItem(EXPANDED_TASKS_STORAGE_KEY, future);
    storeExpandedTasks("all", new Set(["T1"]), new Set(["T1"]));
    expect(window.localStorage.getItem(EXPANDED_TASKS_STORAGE_KEY)).toBe(future);
  });
});

describe("useExpandedTasks", () => {
  const known = new Set(["T1", "T2"]);

  it("is collapsed by default and saves toggles without a filter", () => {
    const { result } = renderHook(() => useExpandedTasks("all", null, known));
    expect(result.current.isExpanded(entry("T1"))).toBe(false);

    act(() => result.current.toggle(entry("T1")));

    expect(result.current.isExpanded(entry("T1"))).toBe(true);
    expect(loadExpandedTasks("all")).toEqual(new Set(["T1"]));
  });

  it("commits the next scope's persisted expansion without exposing the previous scope", () => {
    storeExpandedTasks("all", new Set(["T1"]), known);
    storeExpandedTasks("project", new Set(["T2"]), known);
    const commits: boolean[][] = [];
    const { rerender } = renderHook(
      ({ scope }) => {
        const { isExpanded } = useExpandedTasks(scope, null, known);
        useLayoutEffect(() => {
          commits.push([isExpanded(entry("T1")), isExpanded(entry("T2"))]);
        });
      },
      { initialProps: { scope: "all" } },
    );
    expect(commits.at(-1)).toEqual([true, false]);
    commits.length = 0;

    rerender({ scope: "project" });
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.every(([first, second]) => first === false && second === true)).toBe(true);
    expect(loadExpandedTasks("all")).toEqual(new Set(["T1"]));
  });

  it("uses autoExpand under a filter and does not change the saved set on toggle", () => {
    storeExpandedTasks("all", new Set(["T2"]), known);
    const { result, rerender } = renderHook(
      ({ filterKey }: { filterKey: string | null }) => useExpandedTasks("all", filterKey, known),
      { initialProps: { filterKey: "blocked" as string | null } },
    );
    expect(result.current.isExpanded(entry("T1", true))).toBe(true);
    expect(result.current.isExpanded(entry("T2"))).toBe(false);

    act(() => result.current.toggle(entry("T1", true)));

    expect(result.current.isExpanded(entry("T1", true))).toBe(false);
    expect(loadExpandedTasks("all")).toEqual(new Set(["T2"]));

    rerender({ filterKey: null });
    expect(result.current.isExpanded(entry("T1", true))).toBe(false);
    expect(result.current.isExpanded(entry("T2"))).toBe(true);

    rerender({ filterKey: "blocked" });
    expect(result.current.isExpanded(entry("T1", true))).toBe(true);
  });
});
