// @vitest-environment jsdom
import type * as AppSdk from "@get-bb/plugin-sdk/app";
import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSidebarSlot as renderSlot } from "./sidebar-actions.test-support";
import type { RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { experimental_useSidebarThreads } from "@get-bb/plugin-sdk/app";
import { project, thread, snoozeSnapshot, archivedReady } from "./fixtures";
import { snoozePresets, wakeLabel } from "./snooze-model";
import {
  cancelPrPanelRequest,
  receivePrPanel,
  requestPrPanel,
} from "../bb-plugin-github-insight/pr-panel-navigation";
import "../bb-plugin-code-cleanup/dialog-test-support";

// The SDK harness ignores query options. Supply host-shaped snapshots for lifecycle regressions.
const lifecycleViews = vi.hoisted(() => ({
  copyThreadsOnRead: false,
  rowStatuses: undefined as ReadonlyMap<string, AppSdk.PluginSidebarThreadRowStatus> | undefined,
  snapshots: undefined as Record<string, AppSdk.PluginSidebarThread[]> | undefined,
  splitStarts: [] as string[],
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof AppSdk>();
  return {
    ...sdk,
    experimental_useSidebarThreadSplit(threadId: string) {
      const split = sdk.experimental_useSidebarThreadSplit(threadId);
      return {
        ...split,
        splitProps: {
          ...split.splitProps,
          onPointerDown: (
            ...args: Parameters<NonNullable<typeof split.splitProps.onPointerDown>>
          ) => {
            lifecycleViews.splitStarts.push(threadId);
            split.splitProps.onPointerDown?.(...args);
          },
        },
      };
    },
    experimental_useSidebarThreads(
      options: Parameters<typeof sdk.experimental_useSidebarThreads>[0],
    ) {
      const state = sdk.experimental_useSidebarThreads(options);
      const key = (options?.experimental_lifecycles ?? ["active"]).join(",");
      const threads = lifecycleViews.snapshots?.[key];
      if (lifecycleViews.copyThreadsOnRead) {
        return { ...state, threads: [...(threads ?? state.threads)] };
      }
      return threads ? { ...state, threads } : state;
    },
    useSidebarThreadRowStatus(threadId: string) {
      const current = sdk.useSidebarThreadRowStatus(threadId);
      return lifecycleViews.rowStatuses
        ? (lifecycleViews.rowStatuses.get(threadId) ?? null)
        : current;
    },
    useSidebarThreadRowStatuses() {
      const current = sdk.useSidebarThreadRowStatuses();
      return lifecycleViews.rowStatuses ?? current;
    },
  };
});

const app = await loadPluginApp(() => import("./app"));
let mounted: ReturnType<typeof renderSlot> | undefined;
const receivers: (() => void)[] = [];
afterEach(() => {
  mounted?.lifecycle.unmount();
  mounted = undefined;
  lifecycleViews.rowStatuses = undefined;
  lifecycleViews.snapshots = undefined;
  lifecycleViews.copyThreadsOnRead = false;
  lifecycleViews.splitStarts.length = 0;
  localStorage.clear();
  for (const dispose of receivers.splice(0)) {
    dispose();
  }
  cancelPrPanelRequest();
});

const showTab = function showTab(slot: ReturnType<typeof renderSlot>, name: string) {
  fireEvent.click(slot.getByRole("tab", { name }));
};
const chooseOption = function chooseOption(slot: ReturnType<typeof renderSlot>, name: string) {
  fireEvent.click(slot.getByRole("button", { name: "List options" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
};
const showLifecycle = function showLifecycle(slot: ReturnType<typeof renderSlot>, name: string) {
  showTab(slot, "All");
  chooseOption(slot, name);
};
const optionChecked = function optionChecked(slot: ReturnType<typeof renderSlot>, name: string) {
  fireEvent.click(slot.getByRole("button", { name: "List options" }));
  const checked =
    screen.getByRole("menuitemradio", { name }).getAttribute("aria-checked") === "true";
  fireEvent.keyDown(document, { key: "Escape" });
  return checked;
};

const prSummary = function prSummary(overrides: Record<string, unknown> = {}) {
  return {
    blockers: [],
    checks: { cancelled: 0, failed: 0, failedNames: [], passed: 1, running: 0, skipped: 0 },
    error: null,
    pr: { number: 42, state: "open", url: "https://example.com/pull/42" },
    reviewers: { approved: 0, changesRequested: 0, pending: 0, pendingNames: [] },
    updatedAt: new Date().toISOString(),
    version: 1,
    ...overrides,
  };
};
const withSummaries = function withSummaries(
  summaries: Record<string, unknown>,
): Partial<RenderSlotOptions> {
  return { rpc: { listSummaries: () => ({ insightAvailable: true, summaries }) } };
};

const summaryLoads = (slot: ReturnType<typeof renderSlot>) =>
  slot.inspection.rpcCalls.filter((call) => call.method === "listSummaries");

const tip = function tip(slot: ReturnType<typeof renderSlot>, text: string) {
  return [...slot.container.querySelectorAll("[data-tip]")].find(
    (node) => node.textContent === text,
  );
};

const mount = function mount(
  threads = [thread()],
  state: Partial<AppSdk.PluginSidebarThreadsState> = {},
  extras: Partial<RenderSlotOptions> = {},
  props: Partial<AppSdk.PluginThreadListProps> = {},
) {
  const List = (app.threadLists[0] ?? missingValue("Expected app.threadLists[0]")).component;
  const Owner = (app.appOverlays[0] ?? missingValue("Expected app.appOverlays[0]")).component;
  let observed: AppSdk.PluginSidebarThreadsState;
  let currentProps: AppSdk.PluginThreadListProps = {
    activeProjectId: null,
    activeThreadId: null,
    isCompactViewport: false,
    onNavigate: () => {},
    experimental_scrollElement: document.body,
    ...props,
  };
  const slot = {
    component: (slotProps: AppSdk.PluginThreadListProps) => {
      observed = experimental_useSidebarThreads();
      return (
        <>
          <Owner />
          <List {...slotProps} />
        </>
      );
    },
  };
  mounted = renderSlot(slot, currentProps, {
    sidebarThreads: {
      experimental_archived: archivedReady,
      projects: [project],
      sections: [],
      threads,
      ...state,
    },
    ...extras,
  });
  const result = mounted;
  return Object.assign(result, {
    update(changes: {
      threads?: AppSdk.PluginSidebarThread[];
      activeThreadId?: string | null;
      rowStatuses?: ReadonlyMap<string, AppSdk.PluginSidebarThreadRowStatus>;
    }) {
      if (changes.threads) {
        observed.threads = changes.threads;
      }
      if (changes.rowStatuses !== undefined) {
        lifecycleViews.rowStatuses = changes.rowStatuses;
      }
      if (changes.activeThreadId !== undefined) {
        currentProps = {
          ...currentProps,
          activeThreadId: changes.activeThreadId,
        };
      }
      result.lifecycle.rerender(<slot.component {...currentProps} />);
    },
  });
};

const heldTabs = [
  ["attention", "Needs attention", "In flight"],
  ["inflight", "In flight", "Needs attention"],
] as const;

const family = function family(
  tab: "attention" | "inflight",
  changed = false,
): AppSdk.PluginSidebarThread[] {
  return [
    thread({
      displayTitle: "Parent",
      id: "parent",
      status: tab === "inflight" && changed ? "idle" : "active",
    }),
    thread({
      displayTitle: "Child",
      id: "child",
      isUnread: tab === "attention" && !changed,
      parentThreadId: "parent",
    }),
    thread({ displayTitle: "Grandchild", id: "grandchild", parentThreadId: "child" }),
    thread({ displayTitle: "Sibling", id: "sibling", parentThreadId: "parent" }),
    thread({ displayTitle: "Outside", id: "outside" }),
  ];
};

const expectFamily = function expectFamily(slot: ReturnType<typeof mount>, shown: boolean) {
  for (const name of ["Parent", "Child", "Grandchild", "Sibling"]) {
    expect(Boolean(slot.queryByRole("link", { name }))).toBe(shown);
  }
};

it("shows sidebar rows when the SDK supplies a fresh array on each read", () => {
  lifecycleViews.copyThreadsOnRead = true;
  const slot = mount([thread({ displayTitle: "Fresh snapshot", id: "fresh" })]);
  showTab(slot, "All");
  expect(slot.getByRole("link", { name: "Fresh snapshot" })).toBeTruthy();
});

// Host data and selection updates use the same mounted SDK slot, including combined updates.
const withAncestor = (threads: AppSdk.PluginSidebarThread[]) =>
  threads.map((row) => (row.id === "parent" ? { ...row, parentThreadId: "old-parent" } : row));

describe.each(heldTabs)("selected tree in %s", (tab, heldTab, naturalTab) => {
  it.each(["parent", "child"])(
    "captures %s selection with separate and combined signal updates",
    (selected) => {
      for (const combined of [false, true]) {
        const slot = mount(family(tab));
        showTab(slot, heldTab);
        if (!combined) {
          slot.update({ activeThreadId: selected });
        }
        slot.update({ activeThreadId: selected, threads: family(tab, true) });
        expectFamily(slot, true);
        expect(
          slot
            .getByRole("link", { name: selected === "parent" ? "Parent" : "Child" })
            .getAttribute("aria-current"),
        ).toBe("page");
        const child =
          slot.getByRole("link", { name: "Child" }).closest(".group\\/row") ??
          missingValue("Expected a non-null value");
        expect(child.querySelector(".bg-primary")).toBeNull();
        expect(Boolean(slot.container.querySelector("[data-running-glyph]"))).toBe(
          tab === "attention",
        );
        slot.lifecycle.unmount();
        mounted = undefined;
      }
    },
  );

  it("keeps navigation, nesting, and collapse current, then releases on leaving and does not restore an old hold", () => {
    const slot = mount(family(tab));
    showTab(slot, heldTab);
    slot.update({ activeThreadId: "child", threads: family(tab, true) });
    for (const activeThreadId of ["parent", "sibling", "grandchild"]) {
      slot.update({ activeThreadId });
      expectFamily(slot, true);
    }
    expect(
      (
        slot.getByRole("link", { name: "Grandchild" }).closest<HTMLElement>(".group\\/row") ??
        missingValue("Expected a non-null value")
      ).style.paddingLeft,
    ).toBe("48px");
    fireEvent.click(slot.getByRole("button", { name: "Collapse Child" }));
    expect(slot.queryByRole("link", { name: "Grandchild" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Expand Child" }));
    expectFamily(slot, true);
    showTab(slot, naturalTab);
    expectFamily(slot, false);
    showTab(slot, "All");
    expectFamily(slot, true);
    showTab(slot, heldTab);
    expectFamily(slot, true);
    slot.update({ activeThreadId: "outside" });
    expectFamily(slot, false);
    showTab(slot, naturalTab);
    expectFamily(slot, true);
    slot.update({ activeThreadId: "child" });
    expectFamily(slot, true);
    showTab(slot, heldTab);
    expectFamily(slot, false);
  });

  it("releases when selection clears and uses current placement on remount", () => {
    const slot = mount(family(tab));
    showTab(slot, heldTab);
    slot.update({ activeThreadId: "child", threads: family(tab, true) });
    slot.update({ activeThreadId: null });
    expectFamily(slot, false);
    slot.lifecycle.unmount();
    mounted = undefined;
    const fresh = mount(family(tab, true), {}, {}, { activeThreadId: "child" });
    showTab(fresh, heldTab);
    expectFamily(fresh, false);
    showTab(fresh, naturalTab);
    expectFamily(fresh, true);
  });

  it.each(["Archived", "Both"])(
    "keeps the hold through All's %s lifecycle snapshot",
    (lifecycle) => {
      const oldParent = thread({
        displayTitle: "Archived ancestor",
        id: "old-parent",
        isArchived: true,
      });
      lifecycleViews.snapshots = { active: withAncestor(family(tab)) };
      const slot = mount();
      showTab(slot, heldTab);
      slot.update({ activeThreadId: "child" });
      lifecycleViews.snapshots = {
        active: withAncestor(family(tab, true)),
        "active,archived": [oldParent, ...withAncestor(family(tab, true))],
        archived: [oldParent],
      };
      slot.update({ activeThreadId: "child" });
      expectFamily(slot, true);
      showLifecycle(slot, lifecycle);
      expect(slot.getByRole("link", { name: "Archived ancestor" })).toBeTruthy();
      expectFamily(slot, lifecycle === "Both");
      showTab(slot, heldTab);
      expectFamily(slot, true);
      showTab(slot, naturalTab);
      expectFamily(slot, false);
      slot.update({ activeThreadId: "outside" });
      expectFamily(slot, true);
    },
  );

  it("discards an active hold on remount even when the selection stays", () => {
    const slot = mount(family(tab));
    showTab(slot, heldTab);
    slot.update({ activeThreadId: "child", threads: family(tab, true) });
    expectFamily(slot, true);
    slot.lifecycle.unmount();
    mounted = undefined;
    const fresh = mount(family(tab, true), {}, {}, { activeThreadId: "child" });
    expectFamily(fresh, false);
    showTab(fresh, naturalTab);
    expectFamily(fresh, true);
  });

  it.each(["archived", "hidden", "removed"] as const)(
    "releases when the selected member becomes %s",
    (excluded) => {
      const slot = mount(family(tab));
      showTab(slot, heldTab);
      slot.update({ activeThreadId: "child", threads: family(tab, true) });
      const threads = family(tab, true).flatMap((row) => {
        if (row.id !== "child") {
          return [row];
        }
        if (excluded === "removed") {
          return [];
        }
        return [{ ...row, isArchived: excluded === "archived", isHidden: excluded === "hidden" }];
      });
      slot.update({ threads });
      expect(slot.queryByRole("link", { name: "Parent" })).toBeNull();
      showTab(slot, naturalTab);
      expect(slot.getByRole("link", { name: "Parent" })).toBeTruthy();
      if (excluded === "archived") {
        const context =
          slot.getByRole("link", { name: "Child" }).closest(".group\\/row") ??
          missingValue("Expected a non-null value");
        expect(context.classList.contains("opacity-60")).toBe(true);
      } else {
        expect(slot.queryByRole("link", { name: "Child" })).toBeNull();
      }
    },
  );

  it("releases after successfully snoozing the selected child without holding its awake siblings", async () => {
    let snoozes: Record<string, number> = {};
    const slot = mount(
      family(tab),
      {},
      {
        rpc: {
          listSnoozes: () => snoozeSnapshot(snoozes),
          snooze: (input) => {
            const { wakeAt } = input as { wakeAt: number };
            snoozes = { child: wakeAt, grandchild: wakeAt };
            return {};
          },
        },
      },
    );
    showTab(slot, heldTab);
    slot.update({ activeThreadId: "child", threads: family(tab, true) });
    await slot.findByRole("button", { name: "Actions for Child" });
    fireEvent.click(slot.getByRole("button", { name: "Actions for Child" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Tomorrow" }));
    await vi.waitFor(() => expect(slot.queryByRole("link", { name: "Parent" })).toBeNull());
    showTab(slot, naturalTab);
    expect(slot.getByRole("link", { name: "Parent" })).toBeTruthy();
    expect(slot.queryByRole("link", { name: "Child" })).toBeNull();
    showTab(slot, "All");
    expect(slot.getByRole("button", { name: "Collapse Snoozed" })).toBeTruthy();
    expect(slot.getByRole("link", { name: "Child" })).toBeTruthy();
  });
});

describe("new attention in a selected In flight tree", () => {
  it.each([
    ["unread output", { isUnread: true }, "unread"],
    ["approval", { hasPendingInteraction: true }, "Needs you"],
    ["input", { indicator: "waiting-for-input" }, "Needs you"],
    ["error", { indicator: "unread-error" }, "Failed"],
    ["failed queue", { queuedWork: "failed" }, "Not sent"],
  ] satisfies [string, Partial<AppSdk.PluginSidebarThread>, string][])(
    "shows current %s indicators without changing tabs",
    (_, signal, label) => {
      const slot = mount(family("inflight"));
      showTab(slot, "In flight");
      slot.update({ activeThreadId: "parent" });
      const threads = family("inflight").map((row) =>
        row.id === "grandchild" ? { ...row, ...signal } : row,
      );
      slot.update({ threads });
      expectFamily(slot, true);
      const row =
        slot.getByRole("link", { name: "Grandchild" }).closest(".group\\/row") ??
        missingValue("Expected a non-null value");
      if (label === "unread") {
        expect(row.querySelector(".bg-primary")).toBeTruthy();
      } else {
        expect(row.textContent).toContain(label);
      }
      showTab(slot, "Needs attention");
      expectFamily(slot, false);
      showTab(slot, "All");
      expectFamily(slot, true);
      if (label !== "unread") {
        expect(slot.getByRole("button", { name: "Collapse Needs you" })).toBeTruthy();
      }
      slot.update({ activeThreadId: "outside" });
      showTab(slot, "Needs attention");
      expectFamily(slot, true);
    },
  );

  it("shows changed PR badges while held and releases to current PR placement", async () => {
    let summary = prSummary({
      blockers: ["checks_running"],
      checks: { cancelled: 0, failed: 0, failedNames: [], passed: 0, running: 1, skipped: 0 },
    });
    const slot = mount(
      family("inflight"),
      {},
      {
        rpc: {
          listSummaries: () => ({ insightAvailable: true, summaries: { parent: summary } }),
        },
      },
    );
    showTab(slot, "In flight");
    await slot.findByRole("button", { name: /Open PR tab, PR #42: 1 check running/u });
    slot.update({ activeThreadId: "child" });
    summary = prSummary({ blockers: ["conflicts"] });
    await slot.behavior.emitRealtime("summaries.changed", {});
    await slot.findByRole("button", { name: /Open PR tab, PR #42: merge conflicts/u });
    slot.update({ threads: family("inflight", true) });
    expectFamily(slot, true);
    slot.update({ activeThreadId: "outside" });
    expectFamily(slot, false);
    showTab(slot, "Needs attention");
    expectFamily(slot, true);
  });
});

const preventModifiedNavigation = (event: MouseEvent) => {
  if (event.metaKey) {
    event.preventDefault();
  }
};

const rows = (status: "active" | "idle") => [
  thread({ displayTitle: "Parent", id: "t1" }),
  thread({ displayTitle: "Child", id: "t2", parentThreadId: "t1", status }),
];

const pending = (count: number) =>
  prSummary({
    blockers: ["review_required"],
    reviewers: { approved: 0, changesRequested: 0, pending: count, pendingNames: [] },
  });

const announce = () => {
  const channel = new BroadcastChannel("github-insight.summary-written");
  channel.postMessage({ threadId: "t1" });
  channel.close();
};

const quietly = () =>
  (() => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    try {
      setTimeout(resolve, 20);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();

const answers = (...results: (unknown | Promise<unknown>)[]) => {
  let call = 0;
  return {
    rpc: {
      listSummaries: () => {
        const index = call;
        call += 1;
        return results[Math.min(index, results.length - 1)];
      },
    },
  } as Partial<RenderSlotOptions>;
};

const summariesOf = (summary: unknown) => ({
  insightAvailable: true,
  summaries: { t1: summary },
});

const withSnoozes = (snoozes: Record<string, number>, handlers: Record<string, unknown> = {}) =>
  ({
    rpc: {
      listSnoozes: () => snoozeSnapshot(snoozes),
      listSummaries: () => ({ insightAvailable: true, summaries: {} }),
      snooze: () => ({}),
      wake: () => ({}),
      ...handlers,
    },
  }) as Partial<RenderSlotOptions>;

const calls = (slot: ReturnType<typeof renderSlot>, method: string) =>
  slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);

const openMenu = (slot: ReturnType<typeof renderSlot>, title = "Prepare release") =>
  fireEvent.click(slot.getByRole("button", { name: `Actions for ${title}` }));

describe("thread list slot", () => {
  it("keeps a parent aligned with its siblings and indents its child under the parent title", () => {
    const slot = mount([
      thread({ displayTitle: "Parent", id: "parent" }),
      thread({ displayTitle: "Child", id: "child", parentThreadId: "parent" }),
      thread({ displayTitle: "Sibling", id: "sibling" }),
    ]);
    const row = (title: string) =>
      slot.getByRole("link", { name: title }).closest<HTMLElement>(".group\\/row") ??
      missingValue("Expected a non-null value");
    expect(row("Parent").style.paddingLeft).toBe(row("Sibling").style.paddingLeft);
    expect(row("Child").style.paddingLeft).toBe("24px");
    expect(
      slot
        .getByRole("button", { name: "Collapse Parent" })
        .parentElement?.querySelector("[data-provider-glyph]"),
    ).toBeTruthy();
  });

  it("dims an ancestor that the archived selection leaves out and still opens it", () => {
    const slot = mount([
      thread({ displayTitle: "Live parent", id: "live" }),
      thread({
        archivedAt: 1,
        displayTitle: "Done child",
        id: "done",
        isArchived: true,
        parentThreadId: "live",
      }),
    ]);
    showLifecycle(slot, "Archived");
    const row = (title: string) =>
      slot.getByRole("link", { name: title }).closest<HTMLElement>(".group\\/row") ??
      missingValue("Expected a non-null value");
    expect(row("Live parent").className).toContain("opacity-60");
    expect(row("Done child").className).not.toContain("opacity-60");
    expect(slot.getByRole("button", { name: "Collapse Live parent" })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Actions for Live parent" })).toBeTruthy();
    fireEvent.click(slot.getByRole("link", { name: "Live parent" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({ method: "open", threadId: "live" });
  });

  it("registers one selectable list and renders a seeded thread", () => {
    expect(app.threadLists).toHaveLength(1);
    expect(app.threadLists[0]?.title).toBe("Threads with PRs");
    expect(
      mount()
        .getByRole("link", { name: /Prepare release/u })
        .getAttribute("href"),
    ).toBe("/projects/p1/threads/t1");
  });
  it("registers the multicolor Antigravity agent icon with unique SVG IDs per instance", () => {
    const registration = app.providerIcons.find(
      (entry) => entry.providerKind === "agent" && entry.providerId === "acp-antigravity-acp",
    );
    expect(registration).toBeDefined();
    const Icon = (registration ?? missingValue("Expected Antigravity provider icon")).icon;
    const view = render(
      <>
        <Icon className="size-4" />
        <Icon />
      </>,
    );
    try {
      const svgs = [...view.container.querySelectorAll("svg")];
      expect(svgs).toHaveLength(2);
      expect(svgs[0]?.getAttribute("class")).toBe("size-4");
      expect(svgs[1]?.getAttribute("class")).toBeNull();

      const allIds = new Set<string>();
      for (const svg of svgs) {
        const clipPath = svg.querySelector("clipPath") ?? missingValue("Expected clipPath element");
        const clipId = clipPath.getAttribute("id") ?? missingValue("Expected clipPath id");
        expect(clipPath.querySelector("path")?.getAttribute("d")).toBe(
          "M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z",
        );
        expect(svg.querySelector("g")?.getAttribute("clip-path")).toBe(`url(#${clipId})`);
        expect(allIds.has(clipId)).toBe(false);
        allIds.add(clipId);

        const gradientIds = Array.from(svg.querySelectorAll("radialGradient"), (gradient) => {
          const id = gradient.getAttribute("id") ?? missingValue("Expected radialGradient id");
          expect(allIds.has(id)).toBe(false);
          allIds.add(id);
          return id;
        });
        expect(gradientIds).toHaveLength(4);

        const rectFills = Array.from(svg.querySelectorAll("g > rect"), (rect) =>
          rect.getAttribute("fill"),
        );
        expect(rectFills).toEqual(["#3186FF", ...gradientIds.map((id) => `url(#${id})`)]);
      }
      expect(allIds.size).toBe(10);
    } finally {
      view.unmount();
    }
  });
  it("stores options and collapsed groups across remounts", () => {
    const first = mount();
    chooseOption(first, "Machine");
    showLifecycle(first, "Both");
    chooseOption(first, "Title");
    first.lifecycle.unmount();
    mounted = undefined;
    const second = mount();
    expect(optionChecked(second, "Machine")).toBe(true);
    expect(second.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    expect(optionChecked(second, "Both")).toBe(true);
    expect(optionChecked(second, "Title")).toBe(true);
    fireEvent.click(second.getByRole("button", { name: "Collapse Threads" }));
    expect(second.queryByRole("link", { name: /Prepare release/u })).toBeNull();
    second.lifecycle.unmount();
    mounted = undefined;
    const third = mount();
    expect(third.queryByRole("link", { name: /Prepare release/u })).toBeNull();
    fireEvent.click(third.getByRole("button", { name: "List options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reset list preferences" }));
    expect(optionChecked(third, "Project")).toBe(true);
    expect(third.getByRole("tab", { name: "Needs attention" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });
  it("pages archived threads and handles loading, errors, emptiness and exhaustion", () => {
    const fetchNextPage = vi.fn().mockResolvedValue(undefined);
    const page = {
      fetchNextPage,
      hasNextPage: true,
      isFetchNextPageError: false,
      isFetchingNextPage: false,
      status: "ready" as const,
    };
    const first = mount([thread({ isArchived: true })], { experimental_archived: page });
    showLifecycle(first, "Archived");
    expect(first.getByRole("link", { name: /Prepare release/u })).toBeTruthy();
    // The snooze owner starts loading the complete relationship graph.
    expect(fetchNextPage).toHaveBeenCalledOnce();
    fireEvent.click(first.getByRole("button", { name: "Show more" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(2);
    first.lifecycle.unmount();
    const loading = mount([], {
      experimental_archived: { ...page, isFetchingNextPage: true, status: "loading" },
    });
    showLifecycle(loading, "Archived");
    expect(loading.getByRole("status").textContent).toContain("Loading archived");
    expect(loading.queryByRole("button", { name: "Show more" })).toBeNull();
    loading.lifecycle.unmount();
    const error = mount([], {
      experimental_archived: { ...page, isFetchNextPageError: true, status: "error" },
    });
    showLifecycle(error, "Archived");
    expect(error.getByRole("alert").textContent).toContain("Archived threads");
    fireEvent.click(error.getByRole("button", { name: "Retry archive" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(3);
    error.lifecycle.unmount();
    const initialError = mount([], {
      experimental_archived: { ...page, hasNextPage: false, status: "error" },
      status: "error",
    });
    showLifecycle(initialError, "Archived");
    fireEvent.click(initialError.getByRole("button", { name: "Retry archive" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(4);
    initialError.lifecycle.unmount();
    const empty = mount([], { experimental_archived: { ...page, hasNextPage: false } });
    showLifecycle(empty, "Archived");
    expect(empty.getByText("No threads")).toBeTruthy();
    expect(empty.queryByRole("button", { name: "Show more" })).toBeNull();
  });
  it("windows large lists and excludes offscreen and collapsed PR consumers", () => {
    const largeList = Array.from({ length: 240 }, (_, index) =>
      thread({
        displayTitle: `Thread ${index}`,
        id: `t${index}`,
        isUnread: true,
        updatedAt: 240 - index,
      }),
    );
    const slot = mount(largeList);
    expect(slot.queryAllByTestId("pr-hook-consumer").length).toBeLessThan(40);
    expect(slot.queryByRole("link", { name: /Thread 180$/u })).toBeNull();
    const scroller = slot.getByTestId("thread-scroll");
    scroller.scrollTop = 36 + 48 * 180;
    fireEvent.scroll(scroller);
    expect(slot.getByRole("link", { name: /Thread 180$/u })).toBeTruthy();
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    fireEvent.click(slot.getByRole("button", { name: "Collapse Sample project" }));
    expect(slot.queryAllByTestId("pr-hook-consumer")).toHaveLength(0);
  });
  it("shows activity, selected/unread, draft or plugin status, and shortcut cues", () => {
    const busy = thread({
      activity: { backgroundAgents: 1, backgroundCommands: 0, planMode: 0, workflows: 2 },
      indicator: "waiting-for-input",
      indicatorLabel: "Thread needs user input",
      isUnread: true,
      queuedWork: "waiting",
      runtimeStatus: "active",
      status: "active",
    });
    const slot = mount(
      [busy],
      {},
      {
        sidebarDraftThreadIds: ["t1"],
        sidebarRowStatuses: { t1: { icon: "Clock", label: "Scheduled", tone: "running" } },
        sidebarShortcuts: { t1: { ariaKeyshortcuts: "Meta+1", label: "⌘1" } },
      },
      { activeThreadId: "t1" },
    );
    showTab(slot, "All");
    const link = slot.getByRole("link", { name: /Prepare release/u });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.getAttribute("aria-keyshortcuts")).toBe("Meta+1");
    expect(link.className).toContain("font-semibold");
    expect(slot.getByTitle("Thread needs user input").textContent).toBe("Needs you");
    expect(tip(slot, "Scheduled")).toBeTruthy();
    expect(slot.queryByTitle("Unsent draft")).toBeNull();
    expect(slot.getByText("⌘1")).toBeTruthy();
    expect(tip(slot, "2 workflows")).toBeTruthy();
    expect(slot.getByText("1 background agent", { selector: ".sr-only" })).toBeTruthy();
    expect(tip(slot, "Queued message waiting")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Collapse Needs you" })).toBeTruthy();
  });
  it("marks a running thread and shows its branch when nothing else needs saying", () => {
    const environment = {
      branchName: "feature/sidebar",
      id: "e1",
      isWorktree: true,
      name: "Worktree",
      path: "/tmp/feature",
      providerId: null,
      workspaceDisplayKind: null,
    };
    const slot = mount([thread({ environment, runtimeStatus: "active", status: "active" })]);
    showTab(slot, "All");
    const working = slot.getByTitle("Thread active");
    expect(working.querySelector(".sr-only")?.textContent).toBe("Working");
    expect(working.textContent).toBe("Working");
    expect(slot.container.querySelector("time")).toBeNull();
    expect(slot.getByText("feature/sidebar")).toBeTruthy();
  });
  it("groups list options into labelled radio sets and names the order for the sort field", () => {
    const slot = mount();
    fireEvent.click(slot.getByRole("button", { name: "List options" }));
    const order = screen.getByRole("group", { name: "Order" });
    expect(
      Array.from(order.querySelectorAll("[role=menuitemradio]"), (item) => item.textContent),
    ).toEqual(["Newest first", "Oldest first"]);
    expect(
      screen.getByRole("group", { name: "Group by" }).querySelectorAll("[role=menuitemradio]"),
    ).toHaveLength(3);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Oldest first" }));
    expect(optionChecked(slot, "Oldest first")).toBe(true);
    chooseOption(slot, "Title");
    fireEvent.click(slot.getByRole("button", { name: "List options" }));
    expect(
      Array.from(
        screen.getByRole("group", { name: "Order" }).querySelectorAll("[role=menuitemradio]"),
        (item) => item.textContent,
      ),
    ).toEqual(["A to Z", "Z to A"]);
    expect(screen.getByRole("menuitemradio", { name: "A to Z" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });
  it("moves through every option with the arrow keys across sections", () => {
    const slot = mount();
    fireEvent.click(slot.getByRole("button", { name: "List options" }));
    const menu = screen.getByRole("menu", { name: "List options" });
    expect(document.activeElement?.textContent).toBe("Project");
    for (let step = 0; step < 3; step += 1) {
      fireEvent.keyDown(menu, { key: "ArrowDown" });
    }
    expect(document.activeElement?.textContent).toBe("Last updated");
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Reset list preferences");
  });
  it("badges project headers and scopes new threads to projects only", () => {
    const onNavigate = vi.fn();
    const slot = mount(
      [thread(), thread({ displayTitle: "Asks", id: "t2", indicator: "waiting-for-input" })],
      {},
      {},
      { onNavigate },
    );
    expect(slot.container.querySelector("[data-project-badge]")?.textContent).toBe("S");
    fireEvent.click(slot.getByRole("button", { name: "New thread in Sample project" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "openNewThread",
      options: { focusPrompt: true, projectId: "p1" },
    });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(slot.queryByRole("button", { name: "New thread in Needs you" })).toBeNull();
    expect(slot.queryByRole("button", { name: "More for Sample project" })).toBeNull();
    expect(slot.queryByRole("button", { name: "More for Needs you" })).toBeNull();
  });
  it("lists quiet threads with the others and counts only the Needs you group", () => {
    const slot = mount([
      thread(),
      thread({ displayTitle: "Asks", hasPendingInteraction: true, id: "t2" }),
    ]);
    showTab(slot, "All");
    expect(slot.getByRole("link", { name: /Prepare release/u })).toBeTruthy();
    expect(slot.queryByRole("button", { name: /settled/u })).toBeNull();
    expect(
      slot.getByRole("button", { name: "Collapse Needs you" }).parentElement?.textContent,
    ).toContain("1");
    expect(
      slot.getByRole("button", { name: "Collapse Sample project" }).parentElement?.textContent,
    ).not.toMatch(/\d/u);
  });
  it("shows a draft when no plugin row status replaces it", () => {
    const slot = mount([thread()], {}, { sidebarDraftThreadIds: ["t1"] });
    expect(slot.getByTitle("Unsent draft").textContent).toBe("Draft");
  });
  it("routes row menu actions through BB and reorders pinned threads", () => {
    const sdk = {
      threads: {
        reorderPinned: vi.fn(() => Promise.resolve({} as never)),
        unarchive: vi.fn(() => Promise.resolve({} as never)),
        update: vi.fn(() => Promise.resolve({} as never)),
      },
    };
    const pinned = [
      thread({ id: "t1", isPinned: true, pinSortKey: "a", pinnedAt: 10 }),
      thread({ displayTitle: "Second", id: "t2", isPinned: true, pinSortKey: "b", pinnedAt: 9 }),
    ];
    const slot = mount(pinned, {}, { sdk });
    const open = () =>
      fireEvent.click(slot.getByRole("button", { name: "Actions for Prepare release" }));
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    expect(sdk.threads.reorderPinned).toHaveBeenCalledWith({
      nextThreadId: null,
      previousThreadId: "t2",
      threadId: "t1",
    });
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const dialog = within(screen.getByRole("dialog", { name: "Rename thread" }));
    const name = dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(name.value).toBe("Prepare release");
    fireEvent.change(name, { target: { value: "  Renamed  " } });
    fireEvent.click(dialog.getByRole("button", { name: "Rename" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "rename",
      threadId: "t1",
      title: "Renamed",
    });
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark unread" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "setRead",
      read: false,
      threadId: "t1",
    });
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "archive",
      threadId: "t1",
    });
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "requestDelete",
      threadId: "t1",
    });
  });
  it("offers pin reordering only between pinned top threads", () => {
    const sdk = { threads: { reorderPinned: vi.fn(() => Promise.resolve({} as never)) } };
    const slot = mount(
      [
        thread({
          displayTitle: "First",
          id: "first",
          isPinned: true,
          pinSortKey: "a",
          pinnedAt: 3,
        }),
        thread({ displayTitle: "Parent", id: "parent" }),
        thread({
          displayTitle: "Pinned child",
          id: "child",
          isPinned: true,
          parentThreadId: "parent",
          pinSortKey: "b",
          pinnedAt: 2,
        }),
        thread({ displayTitle: "Last", id: "last", isPinned: true, pinSortKey: "c", pinnedAt: 1 }),
      ],
      {},
      { sdk },
    );
    fireEvent.click(slot.getByRole("button", { name: "Actions for First" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    expect(sdk.threads.reorderPinned).toHaveBeenCalledWith({
      nextThreadId: null,
      previousThreadId: "last",
      threadId: "first",
    });
    fireEvent.click(slot.getByRole("button", { name: "Actions for Pinned child" }));
    expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull();
  });
  it("closes a canceled section prompt without creating a section", () => {
    const create = vi.fn(() => Promise.resolve({} as never));
    const slot = mount([], {}, { sdk: { threadSections: { create } } });
    chooseOption(slot, "Section");
    fireEvent.click(slot.getByRole("button", { name: "Create section" }));
    const prompt = screen.getByRole("dialog", { name: "Create section" });
    const dialog = within(prompt);
    const name = dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    const submit = dialog.getByRole<HTMLButtonElement>("button", { name: "Create" });
    expect(name.value).toBe("");
    fireEvent.change(name, { target: { value: "   " } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "Unsaved" } });
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Create section" })).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
  it("uses public SDK operations for section changes and unarchiving", () => {
    const sdk = {
      threadSections: {
        create: vi.fn(() => Promise.resolve({} as never)),
        update: vi.fn(() => Promise.resolve({} as never)),
      },
      threads: {
        unarchive: vi.fn(() => Promise.resolve({} as never)),
        update: vi.fn(() => Promise.resolve({} as never)),
      },
    };
    const slot = mount(
      [thread({ isArchived: true })],
      {
        sections: [{ createdAt: 1, id: "s1", name: "Later", updatedAt: 1 }],
      },
      { sdk },
    );
    showLifecycle(slot, "Both");
    chooseOption(slot, "Section");
    fireEvent.click(slot.getByRole("button", { name: "Actions for Prepare release" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to Later" }));
    expect(sdk.threads.update).toHaveBeenCalledWith({ sectionId: "s1", threadId: "t1" });
    fireEvent.click(slot.getByRole("button", { name: "Actions for Prepare release" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unarchive" }));
    expect(sdk.threads.unarchive).toHaveBeenCalledWith({ threadId: "t1" });
    fireEvent.click(slot.getByRole("button", { name: "Create section" }));
    const dialog = within(screen.getByRole("dialog", { name: "Create section" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
      target: { value: "Later renamed" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    expect(sdk.threadSections.create).toHaveBeenCalledWith({ name: "Later renamed" });
  });
  it("offers section group creation, rename and a scoped new-thread action", () => {
    const sdk = { threadSections: { update: vi.fn(() => Promise.resolve({} as never)) } };
    const slot = mount(
      [],
      { sections: [{ createdAt: 1, id: "s1", name: "Later", updatedAt: 1 }] },
      { sdk },
    );
    chooseOption(slot, "Section");
    fireEvent.click(slot.getByRole("button", { name: "More for Later" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename section" }));
    const dialog = within(screen.getByRole("dialog", { name: "Rename section" }));
    const name = dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(name.value).toBe("Later");
    fireEvent.change(name, { target: { value: "Renamed section" } });
    fireEvent.click(dialog.getByRole("button", { name: "Rename" }));
    expect(sdk.threadSections.update).toHaveBeenCalledWith({ id: "s1", name: "Renamed section" });
    fireEvent.click(slot.getByRole("button", { name: "New thread in Later" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "openNewThread",
      options: { focusPrompt: true, sectionId: "s1" },
    });
  });

  it("keeps native link semantics, keyboard targets, split drag and compact navigation", () => {
    const onNavigate = vi.fn();
    const slot = mount([thread()], {}, {}, { isCompactViewport: true, onNavigate });
    const link = slot.getByRole("link", { name: /Prepare release/u });
    expect(link.getAttribute("href")).toBe("/projects/p1/threads/t1");
    expect(Object.hasOwn(link.dataset, "sidebarThreadShortcutTarget")).toBe(true);
    expect(link.dataset.sidebarThreadId).toBe("t1");
    fireEvent.click(link);
    expect(slot.inspection.threadActionCalls).toContainEqual({ method: "open", threadId: "t1" });
    expect(onNavigate).toHaveBeenCalledOnce();
    document.addEventListener("click", preventModifiedNavigation);
    fireEvent.click(link, { metaKey: true });
    document.removeEventListener("click", preventModifiedNavigation);
    expect(onNavigate).toHaveBeenCalledOnce();
    fireEvent.pointerDown(link);
    expect(lifecycleViews.splitStarts).toEqual(["t1"]);
    fireEvent.click(slot.getByRole("button", { name: "Actions for Prepare release" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in split" }));
    expect(slot.inspection.threadActionCalls).toContainEqual({
      method: "open",
      options: { split: true },
      threadId: "t1",
    });
  });
  it("opens the badge's thread and requests its PR tab without an external link", async () => {
    const onNavigate = vi.fn();
    const open = vi.fn(() => true);
    receivers.push(receivePrPanel("t1", open));
    const slot = mount(
      [thread()],
      {},
      withSummaries({ t1: prSummary({ blockers: ["checks_failed"] }) }),
      { activeThreadId: "another-thread", isCompactViewport: true, onNavigate },
    );
    const pr = await slot.findByRole("button", { name: "Open PR tab, PR #42: checks failed" });
    expect(pr.hasAttribute("href")).toBe(false);
    expect(slot.queryByText("#42")).toBeNull();
    expect(pr.textContent).toContain("Checks failed");
    fireEvent.click(pr);
    expect(slot.inspection.threadActionCalls).toEqual([{ method: "open", threadId: "t1" }]);
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
  });
  it("makes every icon, count, label, and the badge background activate the same thread", async () => {
    const onNavigate = vi.fn();
    const open = vi.fn(() => true);
    receivers.push(receivePrPanel("t1", open));
    const slot = mount(
      [thread()],
      {},
      withSummaries({
        t1: prSummary({
          blockers: ["conflicts", "checks_running", "review_required"],
          checks: { cancelled: 0, failed: 0, failedNames: [], passed: 0, running: 1, skipped: 0 },
          reviewers: { approved: 0, changesRequested: 0, pending: 2, pendingNames: ["ana", "bob"] },
        }),
      }),
      { onNavigate },
    );
    showTab(slot, "All");
    const badge = await slot.findByRole("button", {
      name: "Open PR tab, PR #42: merge conflicts, 1 check running, 2 reviews pending",
    });
    const tips = [...badge.querySelectorAll("[data-tip]")];
    expect(tips).toHaveLength(4);
    const count =
      tips.find((node) => node.textContent?.includes("2")) ??
      missingValue("Expected a non-null value");
    expect(count).toBeTruthy();
    const label =
      [...badge.querySelectorAll("span")].find((node) => node.textContent === "Conflicts") ??
      missingValue("Expected a non-null value");
    expect(label).toBeTruthy();
    const targets = [badge, ...tips, count, label];
    for (const target of targets) {
      fireEvent.click(target);
    }
    expect(open).toHaveBeenCalledTimes(targets.length);
    expect(onNavigate).toHaveBeenCalledTimes(targets.length);
    expect(slot.inspection.threadActionCalls).toEqual(
      targets.map(() => ({ method: "open", threadId: "t1" })),
    );
  });
  it.each(["draft", "merged", "closed"])(
    "keeps the whole %s badge actionable with its accessible status",
    async (state) => {
      const slot = mount(
        [thread()],
        {},
        withSummaries({
          t1: prSummary({
            pr: { number: 42, state, url: "https://example.com/pull/42" },
          }),
        }),
      );
      const badge = await slot.findByRole("button", { name: `Open PR tab, PR #42: ${state}` });
      expect(badge.getAttribute("type")).toBe("button");
      fireEvent.click(badge);
      expect(slot.inspection.threadActionCalls).toEqual([{ method: "open", threadId: "t1" }]);
    },
  );
  it("targets the clicked row when several threads share a PR", async () => {
    const shared = prSummary({ blockers: ["checks_failed"] });
    const slot = mount(
      [thread({ id: "t1" }), thread({ displayTitle: "Second", id: "t2" })],
      {},
      withSummaries({ t1: shared, t2: shared }),
    );
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    receivers.push(receivePrPanel("t1", first), receivePrPanel("t2", second));
    await vi.waitFor(() =>
      expect(slot.getAllByRole("button", { name: /^Open PR tab/u })).toHaveLength(2),
    );
    fireEvent.click(
      slot.getAllByRole("button", { name: /^Open PR tab/u })[1] ??
        missingValue("Expected a non-null value"),
    );
    expect(slot.inspection.threadActionCalls).toEqual([{ method: "open", threadId: "t2" }]);
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });
  it.each(["title", "split"])("cancels a pending badge request on ordinary %s navigation", (kind) =>
    Promise.try(() => {
      const slot = mount();
      requestPrPanel("t1", () => {});
      if (kind === "title") {
        fireEvent.click(slot.getByRole("link", { name: /Prepare release/u }));
      } else {
        fireEvent.click(slot.getByRole("button", { name: "Actions for Prepare release" }));
        fireEvent.click(screen.getByRole("menuitem", { name: "Open in split" }));
      }
      const open = vi.fn(() => true);
      receivers.push(receivePrPanel("t1", open));
      expect(open).not.toHaveBeenCalled();
    }),
  );
  it("shows a badge only on rows with a summary", async () => {
    const shared = prSummary({ blockers: ["review_required"] });
    const slot = mount(
      [
        thread({ id: "t1" }),
        thread({ displayTitle: "Second", id: "t2" }),
        thread({ displayTitle: "No PR", id: "t3" }),
      ],
      {},
      withSummaries({ t1: shared, t2: shared }),
    );
    showTab(slot, "All");
    await vi.waitFor(() =>
      expect(
        slot.getAllByRole("button", { name: "Open PR tab, PR #42: awaiting review" }),
      ).toHaveLength(2),
    );
    expect(slot.getByRole("link", { name: "No PR" })).toBeTruthy();
    expect(slot.getAllByRole("button", { name: /^Open PR tab, PR #/u })).toHaveLength(2);
  });
  it("names pending reviewers and the checks state from github-insight", async () => {
    const slot = mount(
      [thread()],
      {},
      withSummaries({
        t1: prSummary({
          blockers: ["review_required"],
          checks: { cancelled: 0, failed: 0, failedNames: [], passed: 4, running: 0, skipped: 0 },
          reviewers: { approved: 0, changesRequested: 0, pending: 1, pendingNames: ["ana"] },
        }),
      }),
    );
    showTab(slot, "All");
    await slot.findByRole("button", { name: "Open PR tab, PR #42: 1 review pending" });
    expect(tip(slot, "1 review pending\nWaiting on: ana")).toBeTruthy();
    expect(tip(slot, "PR #42\nAll checks passed")).toBeTruthy();
  });
  it("shows neutral No checks when zero checks ran, and green Ready when checks passed or were skipped", async () => {
    const slot = mount(
      [
        thread({ displayTitle: "Zero checks", id: "t1" }),
        thread({ displayTitle: "Skipped checks", id: "t2" }),
        thread({ displayTitle: "Passed checks", id: "t3" }),
      ],
      {},
      withSummaries({
        t1: prSummary({
          blockers: [],
          checks: { cancelled: 0, failed: 0, failedNames: [], passed: 0, running: 0, skipped: 0 },
          pr: { number: 507, state: "open", url: "https://example.com/pull/507" },
        }),
        t2: prSummary({
          blockers: [],
          checks: { cancelled: 0, failed: 0, failedNames: [], passed: 0, running: 0, skipped: 2 },
          pr: { number: 508, state: "open", url: "https://example.com/pull/508" },
        }),
        t3: prSummary({
          blockers: [],
          checks: { cancelled: 0, failed: 0, failedNames: [], passed: 3, running: 0, skipped: 0 },
          pr: { number: 509, state: "open", url: "https://example.com/pull/509" },
        }),
      }),
    );
    showTab(slot, "All");
    const zeroBadge = await slot.findByRole("button", { name: "Open PR tab, PR #507: no checks" });
    const skippedBadge = await slot.findByRole("button", {
      name: "Open PR tab, PR #508: ready to merge",
    });
    const passedBadge = await slot.findByRole("button", {
      name: "Open PR tab, PR #509: ready to merge",
    });
    expect(zeroBadge.querySelector('[data-icon="GitPullRequest"]')?.className).toBe(
      "size-3 shrink-0 text-muted-foreground",
    );
    expect(within(zeroBadge).getByText("No checks").className).toContain("text-muted-foreground");
    expect(tip(slot, "PR #507\nNo checks")).toBeTruthy();

    expect(skippedBadge.querySelector('[data-icon="GitPullRequest"]')?.className).toBe(
      "size-3 shrink-0 text-success",
    );
    expect(within(skippedBadge).getByText("Ready").className).toContain("text-primary");
    expect(tip(slot, "PR #508\nChecks skipped")).toBeTruthy();

    expect(passedBadge.querySelector('[data-icon="GitPullRequest"]')?.className).toBe(
      "size-3 shrink-0 text-success",
    );
    expect(tip(slot, "PR #509\nAll checks passed")).toBeTruthy();
  });
  it("updates the badge after the next poll", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let summary = prSummary({ blockers: ["checks_running"] });
      const slot = mount(
        [thread()],
        {},
        { rpc: { listSummaries: () => ({ insightAvailable: true, summaries: { t1: summary } }) } },
      );
      showTab(slot, "All");
      await slot.findByRole("button", { name: "Open PR tab, PR #42: checks running" });
      summary = prSummary({ blockers: [] });
      await act(() =>
        Promise.try(() => {
          vi.advanceTimersByTime(60_000);
        }),
      );
      await slot.findByRole("button", { name: "Open PR tab, PR #42: ready to merge" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("reloads summaries when the realtime connection comes back", async () => {
    const slot = mount([thread()], {}, withSummaries({}));
    await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(1));
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(2));
  });
  it("tells the user when github-insight is not available", async () => {
    const slot = mount(
      [thread()],
      {},
      { rpc: { listSummaries: () => ({ insightAvailable: false, summaries: {} }) } },
    );
    const byRole = await slot.findByRole("note");
    expect(byRole.textContent).toContain("GitHub Insight");
    slot.lifecycle.unmount();
    const available = mount([thread()], {}, withSummaries({ t1: prSummary() }));
    await available.findByRole("button", { name: "Open PR tab, PR #42: ready to merge" });
    expect(available.queryByRole("note")).toBeNull();
  });
  it("shows three tabs without counts and only the threads of the selected tab", async () => {
    const slot = mount(
      [
        thread({ displayTitle: "Idle", id: "t1" }),
        thread({ displayTitle: "Busy", id: "t2", status: "active" }),
        thread({ displayTitle: "Waits on CI", id: "t3" }),
      ],
      {},
      withSummaries({ t3: prSummary({ blockers: ["checks_running"] }) }),
    );
    expect(slot.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Needs attention",
      "In flight",
      "All",
    ]);
    expect(slot.getByRole("tab", { name: "Needs attention" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await vi.waitFor(() => expect(slot.queryByRole("link", { name: "Waits on CI" })).toBeNull());
    expect(slot.getByRole("link", { name: "Idle" })).toBeTruthy();
    expect(slot.queryByRole("link", { name: "Busy" })).toBeNull();
    showTab(slot, "In flight");
    expect(slot.getByRole("tab", { name: "In flight" }).getAttribute("aria-selected")).toBe("true");
    expect(
      slot
        .getAllByRole("link", { name: /^(?:Idle|Busy|Waits on CI)$/u })
        .map((link) => link.textContent),
    ).toEqual(["Busy", "Waits on CI"]);
    expect(slot.getByRole("tabpanel", { name: "In flight" })).toBeTruthy();
  });
  it("moves between tabs with the arrow keys", () => {
    const slot = mount();
    const tablist = slot.getByRole("tablist", { name: "Threads" });
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(document.activeElement).toBe(slot.getByRole("tab", { name: "In flight" }));
    expect(slot.getByRole("tab", { name: "In flight" }).getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(tablist, { key: "End" });
    expect(slot.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(slot.getByRole("tab", { name: "Needs attention" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    fireEvent.keyDown(tablist, { key: "ArrowLeft" });
    expect(slot.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
  });
  it("names the tab state when a tab is empty", () => {
    const slot = mount([thread({ status: "active" })]);
    expect(slot.getByText("Nothing needs you.")).toBeTruthy();
    showTab(slot, "In flight");
    expect(slot.queryByText("Nothing in flight.")).toBeNull();
    slot.lifecycle.unmount();
    const idle = mount();
    showTab(idle, "In flight");
    expect(idle.getByText("Nothing in flight.")).toBeTruthy();
  });
  it("moves a thread to In flight when its summary arrives", async () => {
    const slot = mount(
      [thread({ displayTitle: "Waits on CI" })],
      {},
      withSummaries({ t1: prSummary({ blockers: ["checks_running"] }) }),
    );
    expect(slot.getByRole("link", { name: "Waits on CI" })).toBeTruthy();
    await vi.waitFor(() => expect(slot.queryByRole("link", { name: "Waits on CI" })).toBeNull());
    showTab(slot, "In flight");
    expect(slot.getByRole("link", { name: "Waits on CI" })).toBeTruthy();
  });

  it("keeps a parent in flight only while its child runs", () => {
    const running = mount(rows("active"));
    expect(running.queryByRole("link", { name: "Parent" })).toBeNull();
    showTab(running, "In flight");
    expect(running.getByRole("link", { name: "Parent" })).toBeTruthy();
    running.lifecycle.unmount();
    const done = mount(rows("idle"));
    showTab(done, "Needs attention");
    expect(done.getByRole("link", { name: "Parent" })).toBeTruthy();
  });
  it("offers the archived selection only in All, and ignores it in the other tabs", () => {
    const archiveRows = [
      thread({ displayTitle: "Active work", id: "t1" }),
      thread({ displayTitle: "Old work", id: "t2", isArchived: true }),
    ];
    const slot = mount(archiveRows);
    fireEvent.click(slot.getByRole("button", { name: "List options" }));
    expect(screen.queryByRole("menuitemradio", { name: "Archived" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    showLifecycle(slot, "Archived");
    expect(slot.getByRole("link", { name: "Old work" })).toBeTruthy();
    expect(slot.queryByRole("link", { name: "Active work" })).toBeNull();
    slot.lifecycle.unmount();
    const again = mount(archiveRows);
    expect(optionChecked(again, "Archived")).toBe(true);
    showTab(again, "Needs attention");
    expect(again.getByRole("link", { name: "Active work" })).toBeTruthy();
    expect(again.queryByRole("link", { name: "Old work" })).toBeNull();
  });

  describe("when github-insight announces a new summary", () => {
    it("loads the summaries again and shows the new badge", async () => {
      const slot = mount([thread()], {}, answers(summariesOf(pending(1)), summariesOf(pending(2))));
      showTab(slot, "All");
      await slot.findByRole("button", { name: "Open PR tab, PR #42: 1 review pending" });

      announce();

      expect(
        await slot.findByRole("button", { name: "Open PR tab, PR #42: 2 reviews pending" }),
      ).toBeTruthy();
      expect(summaryLoads(slot)).toHaveLength(2);
    });

    it("keeps the newest summaries when an older load finishes after them", async () => {
      const { promise: older, resolve: finishOlder } = Promise.withResolvers<unknown>();
      const slot = mount(
        [thread()],
        {},
        answers(summariesOf(pending(1)), older, summariesOf(pending(2))),
      );
      showTab(slot, "All");
      await slot.findByRole("button", { name: "Open PR tab, PR #42: 1 review pending" });
      announce();
      await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(2));

      announce();
      await slot.findByRole("button", { name: "Open PR tab, PR #42: 2 reviews pending" });
      finishOlder(summariesOf(pending(1)));
      await quietly();

      expect(
        slot.getByRole("button", { name: "Open PR tab, PR #42: 2 reviews pending" }),
      ).toBeTruthy();
    });

    it("stops listening once the list unmounts", async () => {
      const slot = mount([thread()], {}, withSummaries({}));
      await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(1));
      slot.lifecycle.unmount();
      mounted = undefined;

      announce();
      await quietly();

      expect(summaryLoads(slot)).toHaveLength(1);
    });
  });

  describe("when the server reports changed summaries", () => {
    const none = { insightAvailable: true, summaries: {} };
    const running = {
      insightAvailable: true,
      summaries: { t1: prSummary({ blockers: ["checks_running"] }) },
    };

    it("loads the summaries again and moves the row to its new tab", async () => {
      const slot = mount([thread({ displayTitle: "Opened a PR" })], {}, answers(none, running));
      await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(1));
      expect(slot.getByRole("link", { name: "Opened a PR" })).toBeTruthy();

      await slot.behavior.emitRealtime("summaries.changed", {});

      await vi.waitFor(() => expect(slot.queryByRole("link", { name: "Opened a PR" })).toBeNull());
      showTab(slot, "In flight");
      expect(slot.getByRole("link", { name: "Opened a PR" })).toBeTruthy();
      expect(slot.getByRole("button", { name: /^Open PR tab, PR #42/u })).toBeTruthy();
    });

    it("keeps the newest summaries when a load from before the signal finishes last", async () => {
      const { promise: older, resolve: finishOlder } = Promise.withResolvers<unknown>();
      const slot = mount([thread({ displayTitle: "Opened a PR" })], {}, answers(older, running));
      await vi.waitFor(() => expect(summaryLoads(slot)).toHaveLength(1));

      await slot.behavior.emitRealtime("summaries.changed", {});
      await vi.waitFor(() => expect(slot.queryByRole("link", { name: "Opened a PR" })).toBeNull());
      finishOlder(none);
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        try {
          setTimeout(resolve, 20);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();

      expect(slot.queryByRole("link", { name: "Opened a PR" })).toBeNull();
    });
  });

  it("keeps the provider logo and puts the lattice in the previous right-hand spinner slot", () => {
    const slot = mount([
      thread(),
      thread({
        displayTitle: "Busy",
        id: "t2",
        isUnread: true,
        runtimeStatus: "active",
        status: "active",
      }),
    ]);
    showTab(slot, "All");
    const busy =
      slot.getByRole("link", { name: "Busy" }).closest<HTMLElement>(".group\\/row") ??
      missingValue("Missing fixture value");
    expect(slot.container.querySelectorAll("[data-provider-glyph]")).toHaveLength(2);
    const lattice =
      busy.querySelector("[data-running-glyph]") ?? missingValue("Missing fixture value");
    expect(lattice.getAttribute("aria-hidden")).toBe("true");
    expect(lattice.querySelector("svg")?.getAttribute("width")).toBe("12");
    expect(slot.getByTitle("Thread active").contains(lattice)).toBe(true);
    expect(busy.querySelector("[data-provider-glyph] [data-running-glyph]")).toBeNull();
    expect(busy.querySelector(".bg-primary")).toBeTruthy();
    expect(busy.querySelector("[data-icon=Spinner]")).toBeNull();
    expect(busy.textContent).toContain("Working");
  });

  it("keeps the right-hand lattice when a running parent's children collapse", () => {
    const slot = mount([
      thread({ runtimeStatus: "active", status: "active" }),
      thread({ displayTitle: "Child", id: "child", parentThreadId: "t1" }),
    ]);
    showTab(slot, "All");
    fireEvent.click(slot.getByRole("button", { name: "Collapse Prepare release" }));
    expect(slot.queryByRole("link", { name: "Child" })).toBeNull();
    const expand = slot.getByRole("button", { name: "Expand Prepare release" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.classList.contains("opacity-0")).toBe(false);
    expect(expand.parentElement?.querySelector("[data-running-glyph]")).toBeNull();
    expect(slot.getByTitle("Thread active").querySelector("[data-running-glyph]")).toBeTruthy();
  });

  it.each(["starting", "active", "stopping"] as const)(
    "animates the %s lifecycle state",
    (status) => {
      const slot = mount([thread({ runtimeStatus: status, status })]);
      showTab(slot, "All");
      expect(slot.container.querySelector("[data-running-glyph]")).toBeTruthy();
    },
  );

  it("keeps attention cues ahead of the running animation", () => {
    const slot = mount([
      thread({ indicator: "waiting-for-input", runtimeStatus: "active", status: "active" }),
    ]);
    expect(slot.container.querySelector("[data-running-glyph]")).toBeNull();
    expect(slot.container.querySelector("[data-provider-glyph]")).toBeTruthy();
    expect(slot.container.querySelector(".bg-destructive")).toBeTruthy();
    expect(slot.getByTitle("Thread needs user input").textContent).toBe("Needs you");
  });

  it("uses the same right-hand lattice for background-only work", () => {
    const slot = mount([
      thread({
        activity: {
          backgroundAgents: 1,
          backgroundCommands: 0,
          planMode: 0,
          workflows: 0,
        },
      }),
    ]);
    showTab(slot, "All");
    expect(slot.container.querySelector("[data-provider-glyph]")).toBeTruthy();
    expect(
      slot.getByTitle("Background work running").querySelector("[data-running-glyph]"),
    ).toBeTruthy();
    expect(slot.container.querySelector("[data-icon=Spinner]")).toBeNull();
  });

  it("places an idle parent with a running rowStatus in flight with its tooltip, then clears back to Needs attention and relative age", () => {
    const slot = mount(
      [
        thread({ displayTitle: "Parent", id: "parent", updatedAt: Date.now() - 5 * 60_000 }),
        thread({
          displayTitle: "Hidden worker",
          id: "hidden",
          isHidden: true,
          parentThreadId: "parent",
          status: "active",
        }),
      ],
      {},
      {
        sidebarRowStatuses: {
          parent: { icon: "Bot", label: "1 hidden subthread running", tone: "running" },
        },
      },
    );

    expect(slot.queryByRole("link", { name: "Parent" })).toBeNull();
    expect(slot.queryByRole("link", { name: "Hidden worker" })).toBeNull();

    showTab(slot, "In flight");
    const link = slot.getByRole("link", { name: "Parent" });
    expect(link.className).toContain("text-foreground");
    expect(link.className).not.toContain("text-muted-foreground");
    const status = slot.getByTitle("1 hidden subthread running");
    expect(status.querySelector("[data-running-glyph]")).toBeTruthy();
    expect(slot.container.querySelector("time")).toBeNull();

    slot.update({ rowStatuses: new Map() });
    expect(slot.queryByRole("link", { name: "Parent" })).toBeNull();

    showTab(slot, "Needs attention");
    const settled = slot.getByRole("link", { name: "Parent" });
    expect(settled.className).toContain("text-muted-foreground");
    expect(slot.container.querySelector("[data-running-glyph]")).toBeNull();
    expect(slot.container.querySelector("time")?.textContent).toBe("5m");
  });

  describe("snooze", () => {
    it("does not load snoozes when only the sidebar is mounted", () => {
      mounted = renderSlot(
        app.threadLists[0] ?? missingValue("Missing fixture value"),
        {
          activeProjectId: null,
          activeThreadId: null,
          isCompactViewport: false,
          onNavigate: () => {},
          experimental_scrollElement: document.body,
        },
        { sidebarThreads: { projects: [project], threads: [thread()] } },
      );
      expect(
        mounted.inspection.rpcCalls.filter(({ method }) => method === "listSnoozes"),
      ).toHaveLength(0);
    });
    const DAY = 86_400_000;

    it("snoozes a thread until a preset time from the menu", async () => {
      const slot = mount([thread()], {}, withSnoozes({}));
      await act(async () => {});
      const [tomorrow] = snoozePresets(new Date());
      openMenu(slot);
      const snoozeItems = screen.getByRole("group", { name: "Snooze" });

      expect(snoozeItems.textContent).toContain("Tomorrow");
      fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));

      await vi.waitFor(() =>
        expect(calls(slot, "snooze")).toEqual([
          { threadId: "t1", wakeAt: (tomorrow ?? missingValue("Missing fixture value")).wakeAt },
        ]),
      );
    });

    it("offers no snooze for a thread that needs the user or is archived", () => {
      const slot = mount([
        thread({ hasPendingInteraction: true }),
        thread({ displayTitle: "Old", id: "t2", isArchived: true }),
      ]);
      openMenu(slot);
      expect(screen.queryByRole("group", { name: "Snooze" })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });

      showLifecycle(slot, "Both");
      openMenu(slot, "Old");
      expect(screen.queryByRole("group", { name: "Snooze" })).toBeNull();
    });

    it("moves a snoozed thread to the Snoozed group in All and shows its wake time", async () => {
      const wakeAt = Date.now() + DAY;
      const slot = mount([thread()], {}, withSnoozes({ t1: wakeAt }));

      await vi.waitFor(() =>
        expect(slot.queryByRole("link", { name: "Prepare release" })).toBeNull(),
      );
      showTab(slot, "All");

      expect(slot.getByRole("button", { name: "Collapse Snoozed" })).toBeTruthy();
      expect(slot.getByText(wakeLabel(wakeAt)).getAttribute("title")).toMatch(/^Snoozed until /u);
    });

    it("wakes a snoozed thread from the menu", async () => {
      const slot = mount([thread()], {}, withSnoozes({ t1: Date.now() + DAY }));
      showTab(slot, "All");
      await slot.findByRole("button", { name: "Collapse Snoozed" });

      openMenu(slot);
      fireEvent.click(screen.getByRole("menuitem", { name: "Wake now" }));

      await vi.waitFor(() => expect(calls(slot, "wake")).toEqual([{ threadId: "t1" }]));
    });

    it("ends the snooze of a thread that needs the user and shows it in Needs attention", async () => {
      const slot = mount(
        [thread({ hasPendingInteraction: true })],
        {},
        withSnoozes({ t1: Date.now() + DAY }),
      );

      await vi.waitFor(() => expect(calls(slot, "wake")).toEqual([{ threadId: "t1" }]));
      expect(slot.getByRole("link", { name: "Prepare release" })).toBeTruthy();
      expect(calls(slot, "listSnoozes")).toHaveLength(2);
      await slot.behavior.emitRealtime("snoozes.changed", {});
      expect(calls(slot, "wake")).toHaveLength(1);
    });

    it("loads snoozes again when the server reports a change", async () => {
      let snoozes: Record<string, number> = {};
      const slot = mount(
        [thread()],
        {},
        withSnoozes({}, { listSnoozes: () => snoozeSnapshot(snoozes) }),
      );
      await vi.waitFor(() => expect(calls(slot, "listSnoozes")).toHaveLength(1));
      expect(slot.getByRole("link", { name: "Prepare release" })).toBeTruthy();

      snoozes = { t1: Date.now() + DAY };
      await slot.behavior.emitRealtime("snoozes.changed", {});

      await vi.waitFor(() =>
        expect(slot.queryByRole("link", { name: "Prepare release" })).toBeNull(),
      );
    });
  });
});
