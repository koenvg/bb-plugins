// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  DEFAULT_LIST_PREFERENCE,
  LIST_PREFERENCE_STORAGE_KEY,
  LIST_PREFERENCE_VERSION,
  listPreferenceScope,
  loadListPreference,
  sanitizeListPreference,
  storeListPreference,
} from "./list-preference.js";
import type { ListPreference } from "./list-preference.js";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listPreferenceScope", () => {
  it("maps list surfaces to independent scopes", () => {
    expect(listPreferenceScope(null, false)).toBe("all");
    expect(listPreferenceScope(null, true)).toBe("active");
    expect(listPreferenceScope("01HZZZZZZZZZZZZZZZZZZZZZP1", false)).toBe(
      "project:01HZZZZZZZZZZZZZZZZZZZZZP1",
    );
    expect(listPreferenceScope("01HZZZZZZZZZZZZZZZZZZZZZP1", true)).toBe("active");
  });
});

describe("sanitizeListPreference", () => {
  it("returns defaults for missing or garbage input", () => {
    expect(sanitizeListPreference(undefined)).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
    expect(sanitizeListPreference(null)).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
    expect(sanitizeListPreference("nope")).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
  });

  it("drops invalid statuses, priorities, and sort; keeps label names", () => {
    expect(
      sanitizeListPreference({
        filters: {
          labelNames: [" Bug ", "", "Bug", "Feature", 12],
          priorities: ["high", 3, "high", "telepathic"],
          statuses: ["todo", "not-a-status", "todo", "done"],
        },
        sort: "priority-please",
      }),
    ).toEqual({
      collapsedStatuses: [],
      filters: {
        labelNames: ["Bug", "Feature"],
        priorities: ["high"],
        statuses: ["todo", "done"],
      },
      sort: "manual",
    });
  });

  it("accepts a valid preference and known sort modes", () => {
    expect(
      sanitizeListPreference({
        filters: {
          labelNames: ["infra"],
          priorities: ["urgent", "none"],
          statuses: ["in_progress"],
        },
        sort: "due",
      }),
    ).toEqual({
      collapsedStatuses: [],
      filters: {
        labelNames: ["infra"],
        priorities: ["urgent", "none"],
        statuses: ["in_progress"],
      },
      sort: "due",
    });
  });
});

describe("loadListPreference / storeListPreference", () => {
  it("requires complete preferences at the write boundary", () => {
    expectTypeOf<Parameters<typeof storeListPreference>[1]>().toEqualTypeOf<ListPreference>();
    expectTypeOf<Omit<ListPreference, "collapsedStatuses">>().not.toExtend<
      Parameters<typeof storeListPreference>[1]
    >();
  });

  it("defaults when storage is empty", () => {
    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: [],
      filters: { ...DEFAULT_LIST_PREFERENCE.filters },
      sort: "manual",
    });
  });

  it("round-trips a preference for one scope without touching another", () => {
    storeListPreference("all", {
      collapsedStatuses: ["todo", "backlog"],
      filters: {
        labelNames: ["Bug"],
        priorities: ["high"],
        statuses: ["todo"],
      },
      sort: "priority",
    });
    storeListPreference("project:p1", {
      collapsedStatuses: ["done"],
      filters: {
        labelNames: [],
        priorities: [],
        statuses: ["done"],
      },
      sort: "due",
    });

    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: ["todo", "backlog"],
      filters: {
        labelNames: ["Bug"],
        priorities: ["high"],
        statuses: ["todo"],
      },
      sort: "priority",
    });
    expect(loadListPreference("project:p1")).toEqual({
      collapsedStatuses: ["done"],
      filters: {
        labelNames: [],
        priorities: [],
        statuses: ["done"],
      },
      sort: "due",
    });
    expect(loadListPreference("active")).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });

    const stored = JSON.parse(
      window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY) ??
        missingValue("Expected a non-null value"),
    );
    expect(stored.version).toBe(LIST_PREFERENCE_VERSION);
    expect(Object.keys(stored.scopes).toSorted()).toEqual(["all", "project:p1"]);
  });

  it("persists an explicit clear (empty filters + manual sort)", () => {
    storeListPreference("all", {
      collapsedStatuses: ["done"],
      filters: { labelNames: [], priorities: [], statuses: ["todo"] },
      sort: "priority",
    });
    storeListPreference("all", {
      collapsedStatuses: ["done"],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: ["done"],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
  });

  it("recovers from corrupt JSON and invalid document shapes", () => {
    window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, "{not-json");
    expect(loadListPreference("all").sort).toBe("manual");

    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ scopes: "nope", version: 1 }),
    );
    expect(loadListPreference("all").filters.statuses).toEqual([]);

    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        scopes: {
          all: {
            filters: { priorities: ["high"], statuses: ["bogus"] },
            sort: "priority",
          },
        },
        version: 1,
      }),
    );
    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: ["high"], statuses: [] },
      sort: "priority",
    });
  });

  it("best-effort reads scopes from an unknown future version without rewriting it", () => {
    const future = JSON.stringify({
      scopes: {
        all: {
          extraFutureField: true,
          filters: { labelNames: [], priorities: [], statuses: ["todo"] },
          sort: "due",
        },
      },
      version: 99,
    });
    window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, future);
    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: ["todo"] },
      sort: "due",
    });
    storeListPreference("all", {
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: ["done"] },
      sort: "manual",
    });
    expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
  });

  it("swallows storage write failures", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    expect(() =>
      storeListPreference("all", {
        collapsedStatuses: [],
        filters: { labelNames: [], priorities: [], statuses: ["todo"] },
        sort: "manual",
      }),
    ).not.toThrow();
  });

  it("swallows storage read failures", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    expect(loadListPreference("all")).toEqual({
      collapsedStatuses: [],
      filters: { labelNames: [], priorities: [], statuses: [] },
      sort: "manual",
    });
  });
});

describe("section preference recovery", () => {
  const legacy = {
    filters: {
      dependency: "blocked",
      labelNames: ["Bug"],
      priorities: ["high"],
      statuses: ["todo", "done"],
    },
    sort: "due",
  };

  it.each(
    [undefined, null, "todo", 7, {}, ["unknown", null, 7]].map((collapsedStatuses) => ({
      collapsedStatuses,
    })),
  )(
    "uses expanded defaults for invalid section field $collapsedStatuses without losing legacy fields",
    ({ collapsedStatuses }) => {
      const raw = { ...legacy, collapsedStatuses };
      expect(sanitizeListPreference(raw)).toEqual({ ...legacy, collapsedStatuses: [] });
      window.localStorage.setItem(
        LIST_PREFERENCE_STORAGE_KEY,
        JSON.stringify({ scopes: { all: raw }, version: 1 }),
      );
      expect(loadListPreference("all")).toEqual({ ...legacy, collapsedStatuses: [] });
    },
  );

  it("loads additive section choices and preserves a legacy scope during a complete write", () => {
    const raw = {
      ...legacy,
      collapsedStatuses: ["todo", "unknown", "todo", null, "backlog", "done", "done"],
    };
    const expected = { ...legacy, collapsedStatuses: ["todo", "backlog", "done"] };
    expect(sanitizeListPreference(raw)).toEqual(expected);
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ scopes: { active: legacy, all: raw }, version: 1 }),
    );
    expect(loadListPreference("all")).toEqual(expected);
    storeListPreference("all", loadListPreference("all"));
    expect(loadListPreference("all")).toEqual(expected);
    expect(loadListPreference("active")).toEqual({ ...legacy, collapsedStatuses: [] });
    expect(
      JSON.parse(
        window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY) ??
          missingValue("Expected a non-null value"),
      ).version,
    ).toBe(1);
  });

  it.each(
    [
      undefined,
      null,
      "new-scope-encoding",
      [],
      { all: { ...legacy, collapsedStatuses: ["todo"] } },
    ].map((scopes) => ({ scopes })),
  )("never rewrites a future document with scopes $scopes", ({ scopes }) => {
    const future = JSON.stringify({ newFormat: { preserve: true }, scopes, version: 99 });
    window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, future);
    expect(() => loadListPreference("all")).not.toThrow();
    storeListPreference("all", { ...DEFAULT_LIST_PREFERENCE, collapsedStatuses: ["done"] });
    expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
  });
});
