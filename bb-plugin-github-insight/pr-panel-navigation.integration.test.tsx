// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within, waitFor } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { renderSidebarSlot as renderSlot } from "../bb-plugin-pr-thread-list/sidebar-actions.test-support";
import { project, thread } from "../bb-plugin-pr-thread-list/fixtures";
import { cancelPrPanelRequest } from "./pr-panel-navigation";
import { forgetInsights } from "./ui/pr-availability";
import { prSummarySlot } from "./test/pr-summary.test-support";

const insightApp = await loadPluginApp(() => import("./app"));
const sidebarApp = await loadPluginApp(() => import("../bb-plugin-pr-thread-list/app"));
const banner = prSummarySlot(insightApp);
afterEach(() => {
  cleanup();
  forgetInsights();
  cancelPrPanelRequest();
  localStorage.clear();
});

const mountDestination = function mountDestination(threadId: string) {
  return renderSlot(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId },
      },
      context: { threadId },
      experimental_panel: { openTab: () => true },
      pluginId: "github-insight",
      rpc: { getInsight: () => ({ kind: "no_pr" }) },
    },
  );
};

const mountSidebar = function mountSidebar(activeThreadId: string) {
  const onNavigate = vi.fn();
  const summary = {
    blockers: ["checks_failed"],
    checks: { cancelled: 0, failed: 1, failedNames: ["test"], passed: 0, running: 0, skipped: 0 },
    error: null,
    pr: { number: 42, state: "open", url: "https://github.com/o/r/pull/42" },
    reviewers: { approved: 0, changesRequested: 0, pending: 0, pendingNames: [] },
    updatedAt: new Date().toISOString(),
    version: 1,
  };
  const slot = renderSlot(
    sidebarApp.threadLists[0],
    {
      activeProjectId: "p1",
      activeThreadId,
      experimental_scrollElement: document.body,
      isCompactViewport: true,
      onNavigate,
    },
    {
      pluginId: "pr-thread-list",
      rpc: {
        listSummaries: () => ({ insightAvailable: true, summaries: { "thread-b": summary } }),
      },
      sidebarThreads: {
        projects: [project],
        sections: [],
        threads: [
          thread({ id: "thread-a" }),
          thread({ displayTitle: "Destination", id: "thread-b" }),
        ],
      },
    },
  );
  return { onNavigate, slot };
};

it("navigates from the sidebar to the correct destination and opens its owner-plugin PR action", async () => {
  const previous = mountDestination("thread-a");
  const { slot: sidebar, onNavigate } = mountSidebar("thread-a");
  fireEvent.click(
    await sidebar.findByRole("button", { name: "Open PR tab, PR #42: 1 failed check" }),
  );
  expect(sidebar.inspection.threadActionCalls).toEqual([{ method: "open", threadId: "thread-b" }]);
  expect(onNavigate).toHaveBeenCalledOnce();
  expect(previous.inspection.experimental_panelCalls).toHaveLength(0);
  previous.lifecycle.unmount();

  const destination = mountDestination("thread-b");
  await waitFor(() =>
    expect(destination.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]),
  );
  expect(destination.inspection.rpcCalls).toContainEqual(
    expect.objectContaining({
      input: { threadId: "thread-b" },
      method: "getInsight",
    }),
  );
  expect(within(destination.container).queryByRole("button")).toBeNull();
  destination.lifecycle.unmount();
  const revisit = mountDestination("thread-b");
  expect(revisit.inspection.experimental_panelCalls).toHaveLength(0);
  expect(previous.inspection.experimental_panelCalls).toHaveLength(0);
});

it("also opens the PR action when the clicked thread is already mounted", async () => {
  const destination = mountDestination("thread-b");
  const { slot: sidebar } = mountSidebar("thread-b");
  const badge = await sidebar.findByRole("button", { name: "Open PR tab, PR #42: 1 failed check" });
  act(() => fireEvent.click(badge));
  expect(destination.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
    },
  ]);
});
