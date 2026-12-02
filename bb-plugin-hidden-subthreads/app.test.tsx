import type * as AppSdk from "@get-bb/plugin-sdk/app";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
  type RenderedSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeProvider, makeThread } from "./test-fixtures";

const liveSidebar = vi.hoisted(() => ({
  threads: undefined as readonly AppSdk.PluginSidebarThread[] | undefined,
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof AppSdk>();
  return {
    ...sdk,
    experimental_useSidebarThreads(
      options?: Parameters<typeof sdk.experimental_useSidebarThreads>[0],
    ) {
      const state = sdk.experimental_useSidebarThreads(options);
      return liveSidebar.threads === undefined ? state : { ...state, threads: liveSidebar.threads };
    },
  };
});

const activeSlots: RenderedSlot[] = [];

afterEach(() => {
  for (const slot of activeSlots.splice(0)) {
    slot.lifecycle.unmount();
  }
  cleanup();
  liveSidebar.threads = undefined;
});

const getBannerRegistration = async () => {
  const captured = await loadPluginApp(() => import("./app"));
  const customization = captured.composerCustomizations.find(
    (entry) => entry.id === "hidden-subthreads",
  );
  const banner = customization?.banners?.find((entry) => entry.id === "hidden-subthreads-card");
  if (!customization || !banner) {
    throw new Error("Expected hidden-subthreads composer banner registration");
  }
  return { banner, captured, customization };
};

describe("hidden-subthreads composer banner", () => {
  it("renders active and error hidden children with duplicate-title disambiguation and click-through navigation", async () => {
    const { banner, customization } = await getBannerRegistration();
    expect(customization.scopes).toEqual(["thread"]);
    expect(banner.chrome).toBe("bare");

    const parent = makeThread({ id: "thr_parent01", isHidden: false, status: "idle" });
    const activeWorkerA = makeThread({
      createdAt: 10,
      displayTitle: "Check module",
      id: "thr_work000111",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "claude-code",
      status: "active",
    });
    const startingWorkerB = makeThread({
      createdAt: 20,
      displayTitle: "Check module",
      id: "thr_work000222",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "codex",
      runtimeStatus: "provisioning",
      status: "idle",
    });
    const errorChild = makeThread({
      createdAt: 30,
      displayTitle: "Verify build",
      id: "thr_fail000333",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "claude-code",
      status: "error",
    });
    const idleHidden = makeThread({
      displayTitle: "Done helper",
      id: "thr_done000444",
      isHidden: true,
      parentThreadId: parent.id,
      status: "idle",
    });
    const archivedHidden = makeThread({
      displayTitle: "Archived helper",
      id: "thr_arch000555",
      isArchived: true,
      isHidden: true,
      parentThreadId: parent.id,
      status: "active",
    });
    const visibleChild = makeThread({
      displayTitle: "Visible child",
      id: "thr_vis0000666",
      isHidden: false,
      parentThreadId: parent.id,
      status: "active",
    });

    const slot = renderSlot(
      banner,
      {},
      {
        composer: { scope: { kind: "thread", threadId: parent.id } },
        providers: {
          providers: [
            makeProvider({ displayName: "Claude Code", id: "claude-code" }),
            makeProvider({ displayName: "Codex", id: "codex" }),
          ],
          status: "ready",
        },
        sidebarThreads: {
          status: "ready",
          threads: [
            parent,
            activeWorkerA,
            startingWorkerB,
            errorChild,
            idleHidden,
            archivedHidden,
            visibleChild,
          ],
        },
      },
    );
    activeSlots.push(slot);

    const card = slot.getByTestId("bb-collapsible-stack-card");
    expect(card.getAttribute("aria-label")).toBe("Hidden subthreads");
    expect(card.getAttribute("data-icon")).toBe("Bot");
    expect(card.getAttribute("data-active")).toBe("true");
    expect(within(card).getByRole("heading", { level: 3 }).textContent).toBe(
      "2 hidden subthreads running · 1 failed",
    );

    const links = within(card).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/projects/proj_1/threads/thr_work000111",
      "/projects/proj_1/threads/thr_work000222",
      "/projects/proj_1/threads/thr_fail000333",
    ]);

    expect(links[0]?.textContent).toContain("Check module");
    expect(links[0]?.textContent).toContain("thr_work000111");
    expect(links[0]?.textContent).toContain("Claude Code");
    expect(links[0]?.textContent).toContain("Active");
    expect(links[0]?.textContent).not.toContain("· 000111");

    expect(links[1]?.textContent).toContain("Check module");
    expect(links[1]?.textContent).toContain("thr_work000222");
    expect(links[1]?.textContent).toContain("Codex");
    expect(links[1]?.textContent).toContain("Starting");
    expect(links[1]?.textContent).not.toContain("· 000222");

    expect(links[2]?.textContent).toContain("Verify build");
    expect(links[2]?.textContent).not.toContain("· 000333");
    expect(links[2]?.textContent).toContain("thr_fail000333");
    expect(links[2]?.textContent).toContain("Error");

    expect(card.textContent).not.toContain("Done helper");
    expect(card.textContent).not.toContain("Archived helper");
    expect(card.textContent).not.toContain("Visible child");

    const firstLink = links[0];
    if (!firstLink) {
      throw new Error("Expected first hidden subthread link");
    }

    const modifiedClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    fireEvent(firstLink, modifiedClick);
    expect(modifiedClick.defaultPrevented).toBe(false);
    expect(slot.inspection.navigateCalls).toEqual([]);

    const primaryClick = new MouseEvent("click", { bubbles: true, button: 0, cancelable: true });
    fireEvent(firstLink, primaryClick);
    expect(primaryClick.defaultPrevented).toBe(true);
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toThread", options: undefined, threadId: "thr_work000111" },
    ]);
  });

  it("renders inactive card when only error hidden children remain and hides once all settle to idle", async () => {
    const { banner } = await getBannerRegistration();
    const parent = makeThread({ id: "thr_parent01" });
    const errorChild = makeThread({
      displayTitle: "Failed lint",
      id: "thr_err00001",
      isHidden: true,
      parentThreadId: parent.id,
      status: "error",
    });

    liveSidebar.threads = [parent, errorChild];
    const slot = renderSlot(
      banner,
      {},
      {
        composer: { scope: { kind: "thread", threadId: parent.id } },
        sidebarThreads: { status: "ready", threads: liveSidebar.threads },
      },
    );
    activeSlots.push(slot);

    const card = slot.getByTestId("bb-collapsible-stack-card");
    expect(card.getAttribute("data-active")).toBe("false");
    expect(within(card).getByRole("heading", { level: 3 }).textContent).toBe(
      "1 hidden subthread failed",
    );

    liveSidebar.threads = [parent, { ...errorChild, status: "idle" }];
    slot.lifecycle.rerender(<banner.component />);
    expect(slot.queryByTestId("bb-collapsible-stack-card")).toBeNull();
  });

  it("renders nothing in non-thread composer scopes", async () => {
    const { banner } = await getBannerRegistration();
    const parent = makeThread({ id: "thr_parent01" });
    const activeChild = makeThread({
      id: "thr_child001",
      isHidden: true,
      parentThreadId: parent.id,
      status: "active",
    });

    const slot = renderSlot(
      banner,
      {},
      {
        composer: { scope: { kind: "new-thread", projectId: "proj_1" } },
        sidebarThreads: { status: "ready", threads: [parent, activeChild] },
      },
    );
    activeSlots.push(slot);

    expect(slot.queryByTestId("bb-collapsible-stack-card")).toBeNull();
  });
});

describe("hidden-subthreads sidebar row status integration", () => {
  it("sets running status on parent row while a hidden child is active and clears on settle or teardown", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const overlay = captured.appOverlays.find((entry) => entry.id === "hidden-subthreads-observer");
    if (!overlay) {
      throw new Error("Expected hidden-subthreads-observer overlay registration");
    }

    const mounted = await mountPluginContentScripts(captured, {
      pluginId: "bb-plugin-hidden-subthreads",
    });

    const parent = makeThread({ id: "thr_parent01", status: "idle" });
    const child = makeThread({
      id: "thr_child001",
      isHidden: true,
      parentThreadId: parent.id,
      status: "active",
    });

    liveSidebar.threads = [parent, child];
    const slot = renderSlot(overlay, {}, { sidebarThreads: { status: "ready", threads: [] } });
    activeSlots.push(slot);

    expect(mounted.inspection.getThreadRowStatus(parent.id)).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    liveSidebar.threads = [parent, { ...child, status: "idle" }];
    slot.lifecycle.rerender(<overlay.component />);
    expect(mounted.inspection.getThreadRowStatus(parent.id)).toBeNull();
    expect(mounted.inspection.threadRowStatusCalls.at(-1)).toEqual({
      status: null,
      threadId: parent.id,
    });

    liveSidebar.threads = [parent, { ...child, status: "starting" }];
    slot.lifecycle.rerender(<overlay.component />);
    expect(mounted.inspection.getThreadRowStatus(parent.id)).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    const callsBeforeDispose = mounted.inspection.threadRowStatusCalls.length;
    await mounted.lifecycle.dispose();
    expect(mounted.inspection.disposed).toBe(true);
    expect(mounted.inspection.getThreadRowStatus(parent.id)).toBeNull();

    liveSidebar.threads = [parent, { ...child, status: "active" }];
    slot.lifecycle.rerender(<overlay.component />);
    expect(mounted.inspection.threadRowStatusCalls.length).toBe(callsBeforeDispose);
    expect(mounted.inspection.getThreadRowStatus(parent.id)).toBeNull();
  });

  it("mounts cleanly on hosts without experimental_setThreadRowStatus", async () => {
    const captured = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(captured, {
      omitExperimentalThreadRowStatus: true,
      pluginId: "bb-plugin-hidden-subthreads",
    });

    expect(mounted.inspection.mountedIds).toEqual(["parent-row-status"]);
    await mounted.lifecycle.dispose();
    expect(mounted.inspection.disposed).toBe(true);
  });
});
