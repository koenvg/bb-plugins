import { fail as missingValue } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { PluginSidebarThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { project, thread } from "./fixtures";
import { visibleItems } from "./list-model";
import type { ListOptions } from "./list-model";
import type { PrSummary } from "./pr-insight";
import { tabFor, threadsWithActiveDescendant } from "./tabs";

const defaults: ListOptions = {
  collapsedGroups: [],
  collapsedThreads: [],
  direction: "desc",
  lifecycles: ["active"],
  mode: "project",
  sort: "updated",
  tab: "all",
};
const childStatus = (tone: PluginSidebarThreadRowStatus["tone"]) =>
  new Map<string, PluginSidebarThreadRowStatus>([["child", { icon: "Hand", label: "Run", tone }]]);
const titles = (items: ReturnType<typeof visibleItems>) =>
  items.filter((item) => item.kind === "thread").map((item) => item.thread.displayTitle);

const rows = [
  thread({ displayTitle: "Parent", id: "parent", updatedAt: 300 }),
  thread({ displayTitle: "Child", id: "child", parentThreadId: "parent", updatedAt: 400 }),
  thread({ displayTitle: "Pin", id: "pin", isPinned: true, pinSortKey: "a", pinnedAt: 10 }),
  thread({ displayTitle: "Hidden", id: "hidden", isHidden: true }),
  thread({ archivedAt: 400, displayTitle: "Archived", id: "arch", isArchived: true }),
];

const shape = (items: ReturnType<typeof visibleItems>) =>
  items.map((item) =>
    item.kind === "group"
      ? `#${item.id}`
      : `${"-".repeat(item.depth)}${item.id}${item.context ? "?" : ""}`,
  );

const tree = (leaf: Partial<Parameters<typeof thread>[0]>) => [
  thread({ displayTitle: "Top", id: "top", status: "active" }),
  thread({ displayTitle: "Mid", id: "mid", parentThreadId: "top", status: "active" }),
  thread({ displayTitle: "Leaf", id: "leaf", parentThreadId: "mid", ...leaf }),
];

describe("visibleItems", () => {
  it("places pinned rows once and nests children beneath the parent", () => {
    const items = visibleItems(rows, [project], [], defaults);
    expect(titles(items)).toEqual(["Pin", "Parent", "Child"]);
    expect(
      items.find((item) => item.kind === "thread" && item.thread.id === "child"),
    ).toMatchObject({ depth: 1 });
    expect(items.filter((item) => item.kind === "thread" && item.thread.id === "pin")).toHaveLength(
      1,
    );
  });

  it("hides descendants or groups when collapsed, and keeps hidden threads out", () => {
    expect(
      titles(visibleItems(rows, [project], [], { ...defaults, collapsedThreads: ["parent"] })),
    ).toEqual(["Pin", "Parent"]);
    expect(
      titles(visibleItems(rows, [project], [], { ...defaults, collapsedGroups: ["project:p1"] })),
    ).toEqual(["Pin"]);
  });

  it("groups by machine, projects, and custom sections with stable fallback", () => {
    const scoped = [
      thread({
        host: { experimental_icon: "Laptop", id: "m1", name: "Mac" },
        id: "machine",
        sectionId: "s1",
      }),
      thread({ displayTitle: "Loose", id: "loose", projectId: "missing", updatedAt: 1 }),
    ];
    expect(
      visibleItems(scoped, [project], [], defaults).map((x) =>
        x.kind === "group" ? x.label : x.thread.id,
      ),
    ).toEqual(["Sample project", "machine", "Threads", "loose"]);
    expect(
      visibleItems(scoped, [project], [], { ...defaults, mode: "machine" }).some(
        (x) => x.kind === "group" && x.label === "Mac",
      ),
    ).toBe(true);
    expect(
      visibleItems(scoped, [project], [{ createdAt: 1, id: "s1", name: "Later", updatedAt: 1 }], {
        ...defaults,
        mode: "section",
      }).map((x) => (x.kind === "group" ? x.label : x.thread.id)),
    ).toEqual(["Later", "machine", "Threads", "loose"]);
  });

  it("supports sorting and archive lifecycle without duplicating pinned children", () => {
    const items = visibleItems(rows, [project], [], {
      ...defaults,
      direction: "asc",
      lifecycles: ["active", "archived"],
      sort: "title",
    });
    expect(titles(items)).toContain("Archived");
    expect(titles(items)).not.toContain("Hidden");
    const pinnedChild = thread({
      displayTitle: "Pinned child",
      id: "pinnedChild",
      isPinned: true,
      parentThreadId: "parent",
      pinnedAt: 11,
    });
    expect(
      titles(visibleItems([...rows, pinnedChild], [project], [], defaults)).filter(
        (t) => t === "Pinned child",
      ),
    ).toHaveLength(1);
  });
  it("retains empty sections for scoped creation and collapse", () => {
    const sections = [
      { createdAt: 1, id: "s1", name: "Empty", updatedAt: 1 },
      { createdAt: 2, id: "s2", name: "Populated", updatedAt: 2 },
    ];
    const items = visibleItems([thread({ sectionId: "s2" })], [project], sections, {
      ...defaults,
      mode: "section",
    });
    expect(items.filter((item) => item.kind === "group")).toMatchObject([
      { count: 0, id: "section:s1", label: "Empty" },
      { count: 1, id: "section:s2", label: "Populated" },
    ]);
    expect(
      visibleItems([], [project], sections, {
        ...defaults,
        collapsedGroups: ["section:s1"],
        mode: "section",
      }),
    ).toMatchObject([
      { collapsed: true, count: 0, id: "section:s1", kind: "group" },
      { collapsed: false, count: 0, id: "section:s2", kind: "group" },
    ]);
  });
  it("derives thousands of rows without losing entries or mutating host arrays", () => {
    const many = Array.from({ length: 3000 }, (_, index) =>
      thread({ displayTitle: `Thread ${index}`, id: `t${index}`, updatedAt: index }),
    );
    const items = visibleItems(many, [project], [], defaults);
    expect(items[0]).toMatchObject({ count: 3000, kind: "group" });
    expect(items).toHaveLength(3001);
    expect(items[1]).toMatchObject({ id: "t2999", kind: "thread" });
    expect(many[0]?.id).toBe("t0");
  });
  it("lifts whole trees with a thread that needs the user into a first Needs you group", () => {
    const other = { ...project, id: "p2", name: "Other project" };
    const items = visibleItems(
      [
        thread({ displayTitle: "Parent", id: "parent", isUnread: true }),
        thread({
          displayTitle: "Asks",
          id: "asks",
          indicator: "waiting-for-input",
          parentThreadId: "parent",
        }),
        thread({ displayTitle: "Failed", id: "failed", projectId: "p2", queuedWork: "failed" }),
        thread({
          displayTitle: "Approval",
          hasPendingInteraction: true,
          id: "approval",
          isPinned: true,
          pinnedAt: 1,
        }),
      ],
      [project, other],
      [],
      defaults,
    );
    expect(items[0]).toMatchObject({
      count: 4,
      id: "attention",
      kind: "group",
      label: "Needs you",
    });
    expect(
      items.slice(1).map((item) => (item.kind === "thread" ? [item.thread.id, item.depth] : null)),
    ).toEqual([
      ["approval", 0],
      ["failed", 0],
      ["parent", 0],
      ["asks", 1],
    ]);
    expect(items.filter((item) => item.kind === "group").map((item) => item.id)).toEqual([
      "attention",
    ]);
  });

  it("lifts a tree with an error rowStatus into the Needs you group", () => {
    const parent = thread({ displayTitle: "Parent", id: "parent" });
    const child = thread({ displayTitle: "Child", id: "child", parentThreadId: "parent" });
    const groupsOf = (rowStatuses: ReadonlyMap<string, PluginSidebarThreadRowStatus>) =>
      visibleItems(
        [parent, child],
        [project],
        [],
        defaults,
        new Map(),
        new Map(),
        undefined,
        rowStatuses,
      )
        .filter((item) => item.kind === "group")
        .map((item) => [item.id, item.count]);
    expect(groupsOf(childStatus("error"))).toEqual([["attention", 2]]);
    expect(groupsOf(childStatus("running"))).toEqual([["project:p1", 2]]);
    expect(groupsOf(new Map())).toEqual([["project:p1", 2]]);
  });

  describe("thread trees", () => {
    it("nests children at every depth", () => {
      expect(
        shape(
          visibleItems(
            [
              thread({ id: "top" }),
              thread({ id: "mid", parentThreadId: "top" }),
              thread({ id: "leaf", parentThreadId: "mid" }),
            ],
            [project],
            [],
            defaults,
          ),
        ),
      ).toEqual(["#project:p1", "top", "-mid", "--leaf"]);
    });

    it("shows a child of a hidden parent as a top-level row", () => {
      expect(
        shape(
          visibleItems(
            [
              thread({ id: "secret", isHidden: true }),
              thread({ id: "orphan", parentThreadId: "secret" }),
            ],
            [project],
            [],
            defaults,
          ),
        ),
      ).toEqual(["#project:p1", "orphan"]);
    });

    it("cuts one link of a parent cycle and keeps every thread once", () => {
      expect(
        shape(
          visibleItems(
            [
              thread({ id: "tail", parentThreadId: "a" }),
              thread({ id: "a", parentThreadId: "b" }),
              thread({ id: "b", parentThreadId: "c" }),
              thread({ id: "c", parentThreadId: "a" }),
              thread({ id: "self", parentThreadId: "self" }),
            ],
            [project],
            [],
            defaults,
          ),
        ),
      ).toEqual(["#project:p1", "a", "-c", "--b", "-tail", "self"]);
    });

    it("shows a loaded ancestor that the lifecycle selection leaves out as an uncounted context row", () => {
      const visibleRows = [
        thread({ id: "live" }),
        thread({ archivedAt: 1, id: "done", isArchived: true, parentThreadId: "live" }),
      ];
      const items = visibleItems(visibleRows, [project], [], {
        ...defaults,
        lifecycles: ["archived"],
      });
      expect(shape(items)).toEqual(["#project:p1", "live?", "-done"]);
      expect(items[0]).toMatchObject({ count: 1 });
      expect(
        shape(
          visibleItems(visibleRows, [project], [], {
            ...defaults,
            lifecycles: ["active", "archived"],
          }),
        ),
      ).toEqual(["#project:p1", "live", "-done"]);
    });

    it("drops a tree with no thread that the selection shows", () => {
      const visibleRows = [
        thread({ archivedAt: 1, id: "gone", isArchived: true }),
        thread({ archivedAt: 1, id: "goneChild", isArchived: true, parentThreadId: "gone" }),
      ];
      expect(shape(visibleItems(visibleRows, [project], [], defaults))).toEqual([]);
    });

    it("lets the top thread decide the pinned and organization group", () => {
      const other = { ...project, id: "p2", name: "Other project" };
      const sections = [
        { createdAt: 1, id: "s1", name: "One", updatedAt: 1 },
        { createdAt: 2, id: "s2", name: "Two", updatedAt: 2 },
      ];
      const visibleRows = [
        thread({ id: "root", sectionId: "s1" }),
        thread({ id: "pinnedChild", isPinned: true, parentThreadId: "root", pinnedAt: 1 }),
        thread({ id: "elsewhere", parentThreadId: "root", projectId: "p2", sectionId: "s2" }),
        thread({ id: "pinnedRoot", isPinned: true, pinnedAt: 2, projectId: "p2" }),
        thread({ id: "pinnedRootChild", parentThreadId: "pinnedRoot" }),
      ];
      expect(shape(visibleItems(visibleRows, [project, other], [], defaults))).toEqual([
        "#pinned",
        "pinnedRoot",
        "-pinnedRootChild",
        "#project:p1",
        "root",
        "-elsewhere",
        "-pinnedChild",
      ]);
      expect(
        shape(
          visibleItems(visibleRows, [project, other], sections, { ...defaults, mode: "section" }),
        ),
      ).toEqual([
        "#pinned",
        "pinnedRoot",
        "-pinnedRootChild",
        "#section:s1",
        "root",
        "-elsewhere",
        "-pinnedChild",
        "#section:s2",
      ]);
      const hosted = visibleRows.map((row) =>
        row.id === "elsewhere"
          ? { ...row, host: { experimental_icon: "Laptop", id: "m2", name: "Other Mac" } }
          : { ...row, host: { experimental_icon: "Laptop", id: "m1", name: "Mac" } },
      );
      expect(
        shape(visibleItems(hosted, [project, other], [], { ...defaults, mode: "machine" })),
      ).toEqual([
        "#pinned",
        "pinnedRoot",
        "-pinnedRootChild",
        "#machine:m1",
        "root",
        "-elsewhere",
        "-pinnedChild",
      ]);
    });
  });

  describe("attention tabs", () => {
    const running: PrSummary = {
      blockers: ["checks_running"],
      failedChecks: 0,
      failedNames: [],
      mergeQueue: null,
      number: 1,
      passedChecks: 0,
      pendingNames: [],
      pendingReviews: 0,
      runningChecks: 1,
      skippedChecks: 0,
      state: "open",
      url: "https://example.com/pull/1",
      waitingChecks: 0,
    };
    const other = { ...project, id: "p2", name: "Other project" };
    const tabRows = [
      thread({ displayTitle: "Idle", id: "idle" }),
      thread({ displayTitle: "Busy", id: "busy", status: "active" }),
      thread({ displayTitle: "Waits on CI", id: "waits", projectId: "p2" }),
      thread({
        displayTitle: "Child asks",
        id: "child",
        indicator: "waiting-for-input",
        parentThreadId: "busy",
      }),
      thread({ displayTitle: "Pin", id: "pin", isPinned: true, isUnread: true, pinnedAt: 1 }),
      thread({ archivedAt: 1, displayTitle: "Archived", id: "arch", isArchived: true }),
      thread({ displayTitle: "Hidden", id: "hidden", isHidden: true }),
    ];
    const prs = new Map([["waits", running]]);
    const tab = (name: "attention" | "inflight", extra: Partial<ListOptions> = {}) =>
      visibleItems(tabRows, [project, other], [], { ...defaults, tab: name, ...extra }, prs);

    it("puts each active thread in one tab and keeps archived and hidden threads out", () => {
      expect(titles(tab("attention"))).toEqual(["Pin", "Busy", "Child asks", "Idle"]);
      expect(titles(tab("inflight"))).toEqual(["Waits on CI"]);
      expect(titles(tab("attention", { lifecycles: ["archived"] }))).not.toContain("Archived");
    });
    it("keeps pinned first, nests a child under a parent whose own tab differs, and shows no Needs you group", () => {
      const items = tab("attention");
      expect(items.filter((item) => item.kind === "group").map((item) => item.id)).toEqual([
        "pinned",
        "project:p1",
      ]);
      expect(items.find((item) => item.kind === "thread" && item.id === "child")).toMatchObject({
        depth: 1,
      });
    });

    it("moves a whole tree to the tab of its most urgent member", () => {
      const view = (visibleRows: ReturnType<typeof tree>, name: "attention" | "inflight") =>
        titles(
          visibleItems(
            visibleRows,
            [project],
            [],
            { ...defaults, tab: name },
            new Map([["leaf", running]]),
          ),
        );
      expect(view(tree({ isUnread: true }), "attention")).toEqual(["Top", "Mid", "Leaf"]);
      expect(view(tree({ isUnread: true }), "inflight")).toEqual([]);
      expect(view(tree({ isUnread: false }), "attention")).toEqual([]);
      expect(view(tree({ isUnread: false }), "inflight")).toEqual(["Top", "Mid", "Leaf"]);
    });
    const settled = (pr: Partial<PrSummary>): PrSummary => ({
      ...running,
      blockers: [],
      runningChecks: 0,
      ...pr,
    });

    describe("a running parent with finished children", () => {
      const visibleRows = [
        thread({
          activity: {
            backgroundAgents: 0,
            backgroundCommands: 1,
            planMode: 0,
            workflows: 0,
          },
          displayTitle: "Parent",
          id: "parent",
        }),
        thread({
          displayTitle: "Working",
          id: "working",
          parentThreadId: "parent",
          status: "active",
        }),
        thread({ displayTitle: "No PR", id: "noPr", parentThreadId: "parent" }),
        thread({ displayTitle: "Done", id: "done", parentThreadId: "parent" }),
      ];
      const expectedTree = ["Parent", "Working", "Done", "No PR"];
      const view = (name: "attention" | "inflight", donePr: PrSummary) =>
        titles(
          visibleItems(
            visibleRows,
            [project],
            [],
            { ...defaults, tab: name },
            new Map([["done", donePr]]),
          ),
        );

      it.each([
        ["merged", settled({ state: "merged" })],
        ["ready to merge", settled({})],
        [
          "queued with stale problem blockers",
          settled({ blockers: ["checks_failed"], mergeQueue: { position: 1, state: "queued" } }),
        ],
      ])("stays in flight when a child has no PR and another has a %s PR", (_, donePr) => {
        expect(view("attention", donePr)).toEqual([]);
        expect(view("inflight", donePr)).toEqual(expectedTree);
      });
      it.each([
        ["conflicts", settled({ blockers: ["conflicts"] })],
        ["failed checks", settled({ blockers: ["checks_failed"], failedChecks: 1 })],
        ["requested changes", settled({ blockers: ["changes_requested"] })],
        ["unresolved comments", settled({ blockers: ["unresolved_threads"] })],
        ["a failed merge queue entry", settled({ mergeQueue: { position: 1, state: "failed" } })],
      ])("stays in flight when an idle child has %s", (_, problem) => {
        expect(view("attention", problem)).toEqual([]);
        expect(view("inflight", problem)).toEqual(expectedTree);
      });
    });
    it("lets an idle top thread without a PR decide Needs attention", () => {
      const visibleRows = [
        thread({ displayTitle: "Top", id: "top" }),
        thread({ displayTitle: "Kid", id: "kid", parentThreadId: "top" }),
      ];
      expect(
        titles(visibleItems(visibleRows, [project], [], { ...defaults, tab: "attention" })),
      ).toEqual(["Top", "Kid"]);
      expect(
        titles(visibleItems(visibleRows, [project], [], { ...defaults, tab: "inflight" })),
      ).toEqual([]);
    });
    it("shows a parent whose own tab is In flight in Needs attention with its child that needs the user", () => {
      const visibleRows = [
        thread({ displayTitle: "Parent", id: "parent" }),
        thread({
          displayTitle: "Asks",
          hasPendingInteraction: true,
          id: "asks",
          parentThreadId: "parent",
        }),
      ];
      expect(
        tabFor(
          visibleRows[0] ?? missingValue("Expected rows[0]"),
          null,
          threadsWithActiveDescendant(visibleRows).has("parent"),
        ),
      ).toBe("inflight");
      expect(
        titles(visibleItems(visibleRows, [project], [], { ...defaults, tab: "attention" })),
      ).toEqual(["Parent", "Asks"]);
      expect(
        titles(visibleItems(visibleRows, [project], [], { ...defaults, tab: "inflight" })),
      ).toEqual([]);
    });
    it("puts a parent in flight while a descendant is active, and ignores archived descendants", () => {
      const visibleRows = [
        thread({ displayTitle: "Parent", id: "parent" }),
        thread({ displayTitle: "Mid", id: "mid", parentThreadId: "parent" }),
        thread({ displayTitle: "Leaf", id: "leaf", parentThreadId: "mid", status: "active" }),
        thread({ displayTitle: "Lonely", id: "lonely" }),
        thread({
          archivedAt: 1,
          displayTitle: "Gone",
          id: "gone",
          isArchived: true,
          parentThreadId: "lonely",
          status: "active",
        }),
      ];
      const view = (name: "attention" | "inflight") =>
        visibleItems(visibleRows, [project], [], { ...defaults, tab: name });
      expect(titles(view("attention"))).toEqual(["Lonely"]);
      expect(titles(view("inflight"))).toEqual(["Parent", "Mid", "Leaf"]);
    });
    it("groups the threads of a tab by project", () => {
      const visibleRows = [
        thread({ id: "waits", projectId: "p2" }),
        thread({ id: "busy", status: "active" }),
      ];
      expect(
        visibleItems(visibleRows, [project, other], [], { ...defaults, tab: "inflight" }, prs).map(
          (item) => (item.kind === "group" ? item.label : item.id),
        ),
      ).toEqual(["Other project", "waits", "Sample project", "busy"]);
    });
  });
});

const labels = (items: ReturnType<typeof visibleItems>) =>
  items.map((item) => (item.kind === "group" ? `[${item.label}]` : item.thread.displayTitle));

describe("snoozed threads", () => {
  const snoozed = new Map([["snoozed", 9000]]);

  it("show only in a Snoozed group at the bottom of All", () => {
    const threads = [
      thread({ displayTitle: "Plain", id: "plain" }),
      thread({ displayTitle: "Snoozed one", id: "snoozed" }),
      thread({ displayTitle: "Loose", id: "loose", projectId: "missing" }),
    ];

    expect(labels(visibleItems(threads, [project], [], defaults, new Map(), snoozed))).toEqual([
      "[Sample project]",
      "Plain",
      "[Threads]",
      "Loose",
      "[Snoozed]",
      "Snoozed one",
    ]);
  });

  it("leave the Pinned group when pinned", () => {
    const threads = [
      thread({ displayTitle: "Snoozed pin", id: "snoozed", isPinned: true, pinnedAt: 1 }),
    ];

    expect(labels(visibleItems(threads, [project], [], defaults, new Map(), snoozed))).toEqual([
      "[Snoozed]",
      "Snoozed pin",
    ]);
  });

  it("collapse with the Snoozed group", () => {
    const threads = [thread({ displayTitle: "Snoozed one", id: "snoozed" })];

    expect(
      labels(
        visibleItems(
          threads,
          [project],
          [],
          { ...defaults, collapsedGroups: ["snoozed"] },
          new Map(),
          snoozed,
        ),
      ),
    ).toEqual(["[Snoozed]"]);
  });

  it.each(["attention", "inflight"] as const)("do not show in the %s tab", (tab) => {
    const threads = [
      thread({ displayTitle: "Snoozed one", id: "snoozed" }),
      thread({ displayTitle: "Busy", id: "busy", status: "active" }),
      thread({ displayTitle: "Snoozed busy", id: "snoozedBusy", status: "active" }),
    ];
    const both = new Map([
      ["snoozed", 9000],
      ["snoozedBusy", 9000],
    ]);

    expect(
      titles(visibleItems(threads, [project], [], { ...defaults, tab }, new Map(), both)),
    ).toEqual(tab === "inflight" ? ["Busy"] : []);
  });

  it("leave the tree of an awake parent, which shows as a dimmed row in Snoozed", () => {
    const threads = [
      thread({ displayTitle: "Parent", id: "parent" }),
      thread({ displayTitle: "Snoozed child", id: "snoozed", parentThreadId: "parent" }),
    ];
    const items = visibleItems(threads, [project], [], defaults, new Map(), snoozed);

    expect(labels(items)).toEqual([
      "[Sample project]",
      "Parent",
      "[Snoozed]",
      "Parent",
      "Snoozed child",
    ]);
    expect(items.filter((item) => item.kind === "thread").map((item) => item.context)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("show as a dimmed parent above an awake child in its tab", () => {
    const threads = [
      thread({ displayTitle: "Snoozed parent", id: "snoozed" }),
      thread({ displayTitle: "Child", id: "child", isUnread: true, parentThreadId: "snoozed" }),
    ];
    const items = visibleItems(
      threads,
      [project],
      [],
      { ...defaults, tab: "attention" },
      new Map(),
      snoozed,
    );

    expect(
      items
        .filter((item) => item.kind === "thread")
        .map((item) => [item.thread.displayTitle, item.context]),
    ).toEqual([
      ["Snoozed parent", true],
      ["Child", false],
    ]);
  });

  it("add no Snoozed group when nothing is snoozed", () => {
    expect(labels(visibleItems([thread()], [project], [], defaults))).not.toContain("[Snoozed]");
  });
  it("keeps an entire captured subtree nested only in Snoozed, then restores normal tab classification", () => {
    const threads = [
      thread({ displayTitle: "Parent", id: "parent", isPinned: true, status: "active" }),
      thread({ displayTitle: "Child", id: "child", parentThreadId: "parent", projectId: "other" }),
      thread({ displayTitle: "Grandchild", id: "grandchild", parentThreadId: "child" }),
    ];
    const group = new Map(threads.map(({ id }) => [id, 9000]));
    const view = (
      tab: ListOptions["tab"],
      snoozedGroup = group,
      extra: Partial<ListOptions> = {},
    ) =>
      visibleItems(threads, [project], [], { ...defaults, tab, ...extra }, new Map(), snoozedGroup);
    expect(view("attention")).toEqual([]);
    expect(view("inflight")).toEqual([]);
    expect(labels(view("all"))).toEqual(["[Snoozed]", "Parent", "Child", "Grandchild"]);
    expect(
      view("all")
        .filter((row) => row.kind === "thread")
        .map((row) => [row.id, row.depth, row.context]),
    ).toEqual([
      ["parent", 0, false],
      ["child", 1, false],
      ["grandchild", 2, false],
    ]);
    expect(labels(view("all", group, { collapsedThreads: ["parent"] }))).toEqual([
      "[Snoozed]",
      "Parent",
    ]);
    expect(titles(view("attention", new Map()))).toEqual([]);
    expect(titles(view("inflight", new Map()))).toEqual(["Parent", "Child", "Grandchild"]);
  });

  it("keeps ancestor context for an awake child outside the captured group", () => {
    const threads = [
      thread({ displayTitle: "Parent", id: "parent" }),
      thread({ displayTitle: "Child", id: "child", parentThreadId: "parent" }),
      thread({ displayTitle: "New child", id: "new", isUnread: true, parentThreadId: "child" }),
    ];
    const group = new Map([
      ["parent", 9000],
      ["child", 9000],
    ]);
    const items = visibleItems(
      threads,
      [project],
      [],
      { ...defaults, tab: "attention" },
      new Map(),
      group,
    );
    expect(
      items.filter((row) => row.kind === "thread").map((row) => [row.id, row.context]),
    ).toEqual([
      ["parent", true],
      ["child", true],
      ["new", false],
    ]);
  });
});
