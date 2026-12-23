// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { InsightResult, rpcContract } from "../contract";
import { cancelPrPanelRequest, requestPrPanel } from "../pr-panel-navigation";
import { useCommandIntent } from "./command-intents";
import { forgetInsights } from "./pr-availability";
import { prSummarySlot } from "../test/pr-summary.test-support";

const app = await loadPluginApp(() => import("../app"));
const banner = prSummarySlot(app);
afterEach(() => {
  cleanup();
  forgetInsights();
  cancelPrPanelRequest();
});

it("opens the matching destination even when its blocker banner is hidden", async () => {
  requestPrPanel("thread-b", () => {});
  const slot = renderSlot<object, Pick<typeof rpcContract, "getInsight">>(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId: "thread-b" },
      },
      context: { threadId: "thread-b" },
      experimental_panel: { openTab: () => true },
      rpc: { getInsight: () => ({ kind: "no_pr" }) },
    },
  );
  await waitFor(() =>
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]),
  );
  expect(slot.queryByRole("button")).toBeNull();
});

const readyInsight: InsightResult = {
  error: null,
  insight: {
    autoMergeAction: { kind: "none" },
    blockers: [],
    canUpdateBranch: false,
    checks: [],
    mergeAction: { kind: "none" },
    mergeQueue: null,
    pr: {
      additions: 1,
      author: "koenvg",
      baseRefName: "main",
      changedFiles: 1,
      deletions: 0,
      headOid: "head-42",
      headOwner: null,
      headRefName: "feature",
      isCrossRepository: false,
      number: 42,
      state: "open",
      title: "Ready PR",
      url: "https://github.com/o/r/pull/42",
    },
    reviewers: [],
  },
  kind: "ok",
  refreshedAt: Date.now(),
};

const mount = function mount(
  threadId = "thread-b",
  getInsight: () => InsightResult | Promise<InsightResult> = () => readyInsight,
  openThreadPanel = () => true,
) {
  return renderSlot<object, Pick<typeof rpcContract, "getInsight">>(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId },
      },
      context: { threadId },
      experimental_panel: { openTab: openThreadPanel },
      rpc: { getInsight },
    },
  );
};

it("opens from an already-mounted receiver without waiting for insight", async () => {
  let resolve!: (result: InsightResult) => void;
  const slot = mount("thread-b", () => {
    const { promise: pendingPromise, resolve: done } =
      Promise.withResolvers<Parameters<NonNullable<typeof resolve>>[0]>();
    resolve = done;
    return pendingPromise;
  });
  act(() => requestPrPanel("thread-b", () => {}));
  await waitFor(() =>
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]),
  );
  await act(() => Promise.try(() => resolve(readyInsight)));
  expect(slot.getByRole("button", { name: "Open" })).toBeTruthy();
  expect(slot.inspection.experimental_panelCalls).toHaveLength(1);
});

it("keeps receiving PR navigation after hiding the no-PR segment", async () => {
  const getInsight = vi.fn(() => ({ kind: "no_pr" as const }));
  const slot = mount("thread-b", getInsight);
  await act(async () => {});
  expect(slot.queryByRole("button")).toBeNull();
  expect(getInsight).toHaveBeenCalledTimes(1);

  act(() => requestPrPanel("thread-b", () => {}));
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
    },
  ]);
});

it("uses the new thread scope and removes the old thread's receiver", async () => {
  const slot = mount("thread-a");
  act(() => requestPrPanel("thread-b", () => {}));
  expect(slot.inspection.experimental_panelCalls).toHaveLength(0);
  await slot.behavior.setComposerScope({
    environmentId: null,
    kind: "thread",
    projectId: "proj_1",
    threadId: "thread-b",
  });
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
    },
  ]);
  act(() => requestPrPanel("thread-a", () => {}));
  expect(slot.inspection.experimental_panelCalls).toHaveLength(1);
});

it("does not reopen a consumed request after remount and cleans up on unmount", async () => {
  requestPrPanel("thread-b", () => {});
  const first = mount();
  await waitFor(() => expect(first.inspection.experimental_panelCalls).toHaveLength(1));
  first.lifecycle.unmount();
  const second = mount();
  expect(second.inspection.experimental_panelCalls).toHaveLength(0);
  second.lifecycle.unmount();
  requestPrPanel("thread-b", () => {});
  expect(first.inspection.experimental_panelCalls).toHaveLength(1);
  expect(second.inspection.experimental_panelCalls).toHaveLength(0);
});

it("keeps a declined embedded-surface request for the destination side panel", async () => {
  const declined = vi.fn(() => false);
  const embedded = mount("thread-b", () => readyInsight, declined);
  act(() => requestPrPanel("thread-b", () => {}));
  await waitFor(() => expect(declined).toHaveBeenCalledOnce());
  embedded.lifecycle.unmount();
  const main = mount();
  await waitFor(() =>
    expect(main.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]),
  );
});

const initialOpenDrawer = () => false;

it("opens a visible compact PR panel when the destination mounts", async () => {
  let openDrawer = initialOpenDrawer;
  const Banner = banner.component;
  const CompactHost = () => {
    const { scope } = useComposer();
    const threadId = scope.kind === "thread" ? scope.threadId : null;
    const drawerRef = useRef<HTMLElement>(null);
    const scopeKey = threadId ?? "";
    // BB resets its transient drawer on thread changes in a parent effect.
    useEffect(() => {
      const drawer = drawerRef.current;
      if (drawer !== null && drawer.dataset.threadId === scopeKey) {
        drawer.hidden = true;
      }
    }, [scopeKey]);
    useLayoutEffect(() => {
      const drawer = drawerRef.current;
      openDrawer = () => {
        if (drawer === null) {
          return false;
        }
        drawer.hidden = false;
        return true;
      };
      return () => {
        openDrawer = () => false;
      };
    }, []);
    return (
      <>
        <Banner />
        <aside ref={drawerRef} aria-label="PR panel" data-thread-id={scopeKey} hidden>
          PR
        </aside>
      </>
    );
  };
  requestPrPanel("thread-b", () => {});
  const slot = renderSlot(
    { component: CompactHost },
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId: "thread-b" },
      },
      context: { threadId: "thread-b" },
      experimental_panel: { openTab: () => openDrawer() },
      rpc: { getInsight: () => readyInsight },
    },
  );
  expect(await slot.findByRole("complementary", { name: "PR panel" })).toBeTruthy();
});

it("does not open an unmounted destination while registration is pending", async () => {
  requestPrPanel("thread-b", () => {});
  const abandoned = mount();
  abandoned.lifecycle.unmount();
  await act(async () => {});
  expect(abandoned.inspection.experimental_panelCalls).toHaveLength(0);
  const destination = mount();
  await waitFor(() => expect(destination.inspection.experimental_panelCalls).toHaveLength(1));
});

const listenForSubTab = function listenForSubTab(threadId: string) {
  const received: string[] = [];
  renderHook(() => useCommandIntent(threadId, "pr", (intent) => received.push(intent)));
  return received;
};

it("selects Overview in the PR tab that the badge opens", async () => {
  const subTab = listenForSubTab("thread-sub-tab");
  const slot = mount("thread-sub-tab");
  act(() => requestPrPanel("thread-sub-tab", () => {}));
  await waitFor(() => expect(slot.inspection.experimental_panelCalls).toHaveLength(1));
  expect(subTab).toEqual(["show-overview"]);
});

it("selects no sub-tab when the host declines the open", async () => {
  const subTab = listenForSubTab("thread-declined");
  const declined = vi.fn(() => false);
  mount("thread-declined", () => readyInsight, declined);
  act(() => requestPrPanel("thread-declined", () => {}));
  await waitFor(() => expect(declined).toHaveBeenCalled());
  expect(subTab).toEqual([]);
});
