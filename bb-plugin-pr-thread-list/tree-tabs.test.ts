import { describe, expect, it } from "vitest";
import type { PluginSidebarThread, PluginSidebarThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { project, thread } from "./fixtures";
import { visibleItems, naturalTreePlacements } from "./list-model";
import type { TreePlacement, ListOptions } from "./list-model";
import type { PrSummary } from "./pr-insight";

const options: ListOptions = {
  collapsedGroups: [],
  collapsedThreads: [],
  direction: "asc",
  lifecycles: ["active"],
  mode: "project",
  sort: "title",
  tab: "attention",
};
const conflicts: PrSummary = {
  blockers: ["conflicts"],
  failedChecks: 0,
  failedNames: [],
  mergeQueue: null,
  number: 42,
  passedChecks: 0,
  pendingNames: [],
  pendingReviews: 0,
  runningChecks: 0,
  skippedChecks: 0,
  state: "open",
  url: "https://example.com/pull/42",
  waitingChecks: 0,
};
const prs = new Map([["problem", conflicts]]);
const activity = (changes: Partial<PluginSidebarThread["activity"]>) => ({
  backgroundAgents: 0,
  backgroundCommands: 0,
  planMode: 0,
  workflows: 0,
  ...changes,
});
const work: [string, Partial<PluginSidebarThread>][] = [
  ["starting", { status: "starting" }],
  ["running", { status: "active" }],
  ["stopping", { status: "stopping" }],
  ["a workflow", { activity: activity({ workflows: 1 }) }],
  ["a background agent", { activity: activity({ backgroundAgents: 1 }) }],
  ["plan mode", { activity: activity({ planMode: 1 }) }],
  ["a queued message", { queuedWork: "waiting" }],
];
const directAttention: [string, Partial<PluginSidebarThread>][] = [
  ["unread output", { isUnread: true }],
  ["an approval", { hasPendingInteraction: true }],
  ["input requested", { indicator: "waiting-for-input" }],
  ["an unread error", { indicator: "unread-error" }],
  ["a failed queued message", { queuedWork: "failed" }],
  ["a queued failure indicator", { indicator: "queued-failed" }],
];
const rows = (changes: Record<string, Partial<PluginSidebarThread>> = {}) => [
  thread({ displayTitle: "A top", id: "top", ...changes.top }),
  thread({ displayTitle: "B mid", id: "mid", parentThreadId: "top", ...changes.mid }),
  thread({ displayTitle: "C leaf", id: "leaf", parentThreadId: "mid", ...changes.leaf }),
  thread({ displayTitle: "D problem", id: "problem", parentThreadId: "top", ...changes.problem }),
];
const shape = (
  threads: PluginSidebarThread[],
  tab: "attention" | "inflight",
  summaries = prs,
  snoozed: ReadonlyMap<string, number> = new Map(),
) =>
  visibleItems(threads, [project], [], { ...options, tab }, summaries, snoozed)
    .filter((item) => item.kind === "thread")
    .map((item) => [item.id, item.depth, item.context]);
const tree = [
  ["top", 0, false],
  ["mid", 1, false],
  ["leaf", 2, false],
  ["problem", 1, false],
];

// The same public list derivation checks membership, nesting, and exclusivity.
describe("tree-wide tab priority", () => {
  describe.each(["top", "mid", "leaf"])("work at %s", (id) => {
    it.each(work)("keeps the conflicted tree in flight with %s", (_, changes) => {
      const threads = rows({ [id]: changes });
      expect(shape(threads, "attention")).toEqual([]);
      expect(shape(threads, "inflight")).toEqual(tree);
    });
  });

  it.each(["top", "mid", "leaf"])(
    "puts the conflicted tree in Needs attention when %s only runs a background command",
    (id) => {
      const threads = rows({ [id]: { activity: activity({ backgroundCommands: 1 }) } });
      expect(shape(threads, "attention")).toEqual(tree);
      expect(shape(threads, "inflight")).toEqual([]);
    },
  );

  describe.each(["top", "mid", "leaf"])("rowStatus at %s", (id) => {
    const statuses = (tone: PluginSidebarThreadRowStatus["tone"]) =>
      new Map<string, PluginSidebarThreadRowStatus>([[id, { icon: "Hand", label: "Run", tone }]]);
    const tabOf = (rowStatuses: ReadonlyMap<string, PluginSidebarThreadRowStatus>) =>
      naturalTreePlacements(
        rows({ problem: { status: "active" } }),
        prs,
        new Map(),
        rowStatuses,
      ).get(id)?.tab;

    it("puts the running, conflicted tree in Needs attention for an error rowStatus on an idle, read thread", () => {
      expect(tabOf(statuses("error"))).toBe("attention");
    });

    it("keeps the running, conflicted tree in flight for a running rowStatus or none", () => {
      expect(tabOf(statuses("running"))).toBe("inflight");
      expect(tabOf(new Map())).toBe("inflight");
    });
  });

  describe.each(["top", "mid", "leaf"])("attention at %s", (id) => {
    it.each(directAttention)(
      "keeps the running, conflicted tree in Needs attention for %s",
      (_, changes) => {
        const threads = rows({ problem: { status: "active" }, [id]: changes });
        expect(shape(threads, "attention")).toEqual(tree);
        expect(shape(threads, "inflight")).toEqual([]);
      },
    );
  });

  const waiting: PrSummary = { ...conflicts, blockers: ["checks_running"], runningChecks: 1 };
  const waitingTop = new Map([
    ["top", waiting],
    ["problem", conflicts],
  ]);

  it.each([
    ["snoozed", {}, new Map([["excluded", 9000]])],
    ["archived", { archivedAt: 1, isArchived: true }, new Map<string, number>()],
    ["hidden", { isHidden: true }, new Map<string, number>()],
  ] as const)("ignores %s work when an awake child has conflicts", (_, changes, snoozed) => {
    const threads = [
      ...rows(),
      thread({ id: "excluded", parentThreadId: "mid", status: "active", ...changes }),
    ];
    expect(shape(threads, "attention", waitingTop, snoozed)).toEqual(tree);
    expect(shape(threads, "inflight", waitingTop, snoozed)).toEqual([]);
  });

  it.each([
    ["snoozed", {}, new Map([["top", 9000]])],
    ["archived", { archivedAt: 1, isArchived: true }, new Map<string, number>()],
  ] as const)("ignores a working %s ancestor rendered only as context", (_, changes, snoozed) => {
    const threads = rows({ top: { status: "active", ...changes } });
    expect(shape(threads, "attention", waitingTop, snoozed)).toEqual([
      ["top", 0, true],
      ["mid", 1, false],
      ["leaf", 2, false],
      ["problem", 1, false],
    ]);
    expect(shape(threads, "inflight", waitingTop, snoozed)).toEqual([]);
  });

  it("does not let work in an unrelated tree hide conflicts", () => {
    const threads = [
      ...rows(),
      thread({ displayTitle: "Elsewhere", id: "elsewhere", status: "active" }),
    ];
    expect(shape(threads, "attention", waitingTop)).toEqual(tree);
    expect(shape(threads, "inflight", waitingTop)).toEqual([["elsewhere", 0, false]]);
  });

  it.each(work)("returns to Needs attention when the last member stops %s", (_, changes) => {
    const working = rows({ mid: changes });
    expect(shape(working, "attention", waitingTop)).toEqual([]);
    expect(shape(working, "inflight", waitingTop)).toEqual(tree);
    const stopped = rows();
    expect(shape(stopped, "attention", waitingTop)).toEqual(tree);
    expect(shape(stopped, "inflight", waitingTop)).toEqual([]);
  });

  it("returns to In flight when unread output clears while conflicts and work remain", () => {
    const unread = rows({ leaf: { isUnread: true }, top: { status: "active" } });
    expect(shape(unread, "attention")).toEqual(tree);
    expect(shape(unread, "inflight")).toEqual([]);
    const read = rows({ top: { status: "active" } });
    expect(shape(read, "attention")).toEqual([]);
    expect(shape(read, "inflight")).toEqual(tree);
  });

  it("keeps an idle parent with running rowStatus in flight, sorts it above idle rows, keeps hidden children out, and returns to Needs attention when cleared", () => {
    const runningStatus: PluginSidebarThreadRowStatus = {
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    };
    const rowStatuses = new Map<string, PluginSidebarThreadRowStatus>([
      ["top", runningStatus],
      ["hiddenChild", runningStatus],
    ]);
    const withHidden = [
      ...rows(),
      thread({
        displayTitle: "Hidden worker",
        id: "hiddenChild",
        isHidden: true,
        parentThreadId: "top",
        status: "active",
      }),
    ];

    expect(
      visibleItems(
        withHidden,
        [project],
        [],
        { ...options, tab: "attention" },
        prs,
        new Map(),
        undefined,
        rowStatuses,
      ),
    ).toEqual([]);
    expect(
      visibleItems(
        withHidden,
        [project],
        [],
        { ...options, tab: "inflight" },
        prs,
        new Map(),
        undefined,
        rowStatuses,
      )
        .filter((item) => item.kind === "thread")
        .map((item) => [item.id, item.depth, item.context]),
    ).toEqual(tree);
    expect(naturalTreePlacements(withHidden, prs, new Map(), rowStatuses).get("top")).toEqual({
      rootId: "top",
      tab: "inflight",
    });

    const cleared = visibleItems(
      withHidden,
      [project],
      [],
      { ...options, tab: "attention" },
      prs,
      new Map(),
      undefined,
      new Map(),
    );
    expect(
      cleared
        .filter((item) => item.kind === "thread")
        .map((item) => [item.id, item.depth, item.context]),
    ).toEqual(tree);

    const noPrParent = thread({ displayTitle: "Parent", id: "parent", updatedAt: 100 });
    const newerIdle = thread({ displayTitle: "Newer idle", id: "newer", updatedAt: 500 });
    const hiddenOnly = thread({
      displayTitle: "Hidden child",
      id: "hidden",
      isHidden: true,
      parentThreadId: "parent",
      status: "active",
      updatedAt: 600,
    });
    const parentRunning = new Map<string, PluginSidebarThreadRowStatus>([
      ["parent", runningStatus],
    ]);
    const updatedOrder = visibleItems(
      [noPrParent, newerIdle, hiddenOnly],
      [project],
      [],
      { ...options, direction: "desc", sort: "updated", tab: "all" },
      new Map(),
      new Map(),
      undefined,
      parentRunning,
    )
      .filter((item) => item.kind === "thread")
      .map((item) => item.id);
    expect(updatedOrder).toEqual(["parent", "newer"]);
    expect(
      visibleItems(
        [noPrParent, hiddenOnly],
        [project],
        [],
        { ...options, tab: "inflight" },
        new Map(),
        new Map(),
        undefined,
        parentRunning,
      )
        .filter((item) => item.kind === "thread")
        .map((item) => item.id),
    ).toEqual(["parent"]);
    expect(
      visibleItems(
        [noPrParent, hiddenOnly],
        [project],
        [],
        { ...options, tab: "attention" },
        new Map(),
        new Map(),
        undefined,
        new Map(),
      )
        .filter((item) => item.kind === "thread")
        .map((item) => item.id),
    ).toEqual(["parent"]);
  });
});

describe("held tree placement", () => {
  it.each(["attention", "inflight"] as const)(
    "retains nesting only in the held %s tab without changing All",
    (tab) => {
      const threads = rows(tab === "attention" ? { top: { status: "active" } } : {});
      const hold: TreePlacement = { rootId: "top", tab };
      const other = tab === "attention" ? "inflight" : "attention";
      const list = (selectedTab: ListOptions["tab"], heldTree?: TreePlacement) =>
        visibleItems(
          threads,
          [project],
          [],
          { ...options, tab: selectedTab },
          prs,
          new Map(),
          heldTree,
        );
      expect(
        list(tab, hold)
          .filter((item) => item.kind === "thread")
          .map((item) => [item.id, item.depth, item.context]),
      ).toEqual(tree);
      expect(list(other, hold)).toEqual([]);
      expect(list("all", hold)).toEqual(list("all"));
      expect(list(tab)).toEqual([]);
      expect(list(other).filter((item) => item.kind === "thread")).toHaveLength(4);
    },
  );

  it("ignores a hold for another root and keeps All's real Needs you grouping", () => {
    const threads = rows({ leaf: { hasPendingInteraction: true } });
    const hold: TreePlacement = { rootId: "top", tab: "inflight" };
    const list = (heldTree?: TreePlacement) =>
      visibleItems(threads, [project], [], { ...options, tab: "all" }, prs, new Map(), heldTree);
    expect(list(hold)).toEqual(list());
    expect(list(hold)[0]).toMatchObject({ kind: "group", label: "Needs you" });
    expect(
      visibleItems(threads, [project], [], options, prs, new Map(), {
        rootId: "missing",
        tab: "inflight",
      }),
    ).toHaveLength(5);
  });

  it("resolves eligible selections through hidden parents and loaded context ancestors", () => {
    const threads = rows({ mid: { status: "active" }, top: { isArchived: true } });
    const placements = naturalTreePlacements(threads, prs, new Map([["leaf", 9000]]));
    expect([...placements.keys()]).toEqual(["mid", "problem"]);
    expect(placements.get("mid")).toEqual({ rootId: "top", tab: "inflight" });
    const hidden = naturalTreePlacements(rows({ top: { isHidden: true } }), prs, new Map());
    expect(hidden.has("top")).toBe(false);
    expect(hidden.get("leaf")).toEqual({ rootId: "mid", tab: "attention" });
  });
});
