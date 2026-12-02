import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
  type RenderedSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { HIDDEN_SUBTHREADS_TAG, type HiddenSubthreadsSnapshot } from "./contract";
import { resolveHiddenSubthreadsByParent } from "./model";
import { makeProvider, makeThreadRecord } from "./test-fixtures";

const activeSlots: RenderedSlot[] = [];

afterEach(() => {
  for (const slot of activeSlots.splice(0)) {
    slot.lifecycle.unmount();
  }
  cleanup();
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
  it("renders active and error hidden children with full thread IDs and click-through navigation", async () => {
    const { banner, customization } = await getBannerRegistration();
    expect(customization.scopes).toEqual(["thread"]);
    expect(banner.chrome).toBe("bare");

    const parent = makeThreadRecord({ id: "thr_parent01", isHidden: false, status: "idle" });
    const activeWorkerA = makeThreadRecord({
      createdAt: 10,
      id: "thr_work000111",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "claude-code",
      status: "active",
      title: "Check module",
    });
    const startingWorkerB = makeThreadRecord({
      createdAt: 20,
      id: "thr_work000222",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "codex",
      runtimeStatus: "provisioning",
      status: "idle",
      title: "Check module",
    });
    const errorChild = makeThreadRecord({
      createdAt: 30,
      id: "thr_fail000333",
      isHidden: true,
      parentThreadId: parent.id,
      providerId: "claude-code",
      status: "error",
      title: "Verify build",
    });
    const idleHidden = makeThreadRecord({
      id: "thr_done000444",
      isHidden: true,
      parentThreadId: parent.id,
      status: "idle",
      title: "Done helper",
    });
    const archivedHidden = makeThreadRecord({
      id: "thr_arch000555",
      isArchived: true,
      isHidden: true,
      parentThreadId: parent.id,
      status: "active",
      title: "Archived helper",
    });
    const visibleChild = makeThreadRecord({
      id: "thr_vis0000666",
      isHidden: false,
      parentThreadId: parent.id,
      status: "active",
      title: "Visible child",
    });

    const snapshot: HiddenSubthreadsSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([
        parent,
        activeWorkerA,
        startingWorkerB,
        errorChild,
        idleHidden,
        archivedHidden,
        visibleChild,
      ]),
    };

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
        rpc: {
          listHiddenSubthreads: () => snapshot,
        },
      },
    );
    activeSlots.push(slot);

    const card = await slot.findByTestId("bb-collapsible-stack-card");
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

    expect(links[1]?.textContent).toContain("Check module");
    expect(links[1]?.textContent).toContain("thr_work000222");
    expect(links[1]?.textContent).toContain("Codex");
    expect(links[1]?.textContent).toContain("Starting");

    expect(links[2]?.textContent).toContain("Verify build");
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
      { method: "toThread", threadId: "thr_work000111" },
    ]);
  });

  it("renders inactive card when only error hidden children remain and hides once all settle to idle", async () => {
    const { banner } = await getBannerRegistration();
    const parent = makeThreadRecord({ id: "thr_parent01" });
    const errorChild = makeThreadRecord({
      id: "thr_fail0001",
      isHidden: true,
      parentThreadId: parent.id,
      status: "error",
      title: "Broken task",
    });

    let currentSnapshot: HiddenSubthreadsSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, errorChild]),
    };

    const slot = renderSlot(
      banner,
      {},
      {
        composer: { scope: { kind: "thread", threadId: parent.id } },
        rpc: {
          listHiddenSubthreads: () => currentSnapshot,
        },
      },
    );
    activeSlots.push(slot);

    const card = await slot.findByTestId("bb-collapsible-stack-card");
    expect(card.getAttribute("data-active")).toBe("false");
    expect(within(card).getByRole("heading", { level: 3 }).textContent).toBe(
      "1 hidden subthread failed",
    );

    currentSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, { ...errorChild, status: "idle" }]),
    };
    await slot.behavior.experimental_invalidateRpc([HIDDEN_SUBTHREADS_TAG]);

    await waitFor(() => {
      expect(slot.queryByTestId("bb-collapsible-stack-card")).toBeNull();
    });
  });

  it("renders nothing in non-thread composer scopes", async () => {
    const { banner } = await getBannerRegistration();
    const parent = makeThreadRecord({ id: "thr_parent01" });
    const activeChild = makeThreadRecord({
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
        rpc: {
          listHiddenSubthreads: () => ({
            byParent: resolveHiddenSubthreadsByParent([parent, activeChild]),
          }),
        },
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

    const parent = makeThreadRecord({ id: "thr_parent01", status: "idle" });
    const child = makeThreadRecord({
      id: "thr_child001",
      isHidden: true,
      parentThreadId: parent.id,
      status: "active",
    });

    let currentSnapshot: HiddenSubthreadsSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, child]),
    };

    const slot = renderSlot(
      overlay,
      {},
      {
        pluginId: "bb-plugin-hidden-subthreads",
        rpc: {
          listHiddenSubthreads: () => currentSnapshot,
        },
      },
    );
    activeSlots.push(slot);

    await waitFor(() => {
      expect(mounted.inspection.getThreadRowStatus(parent.id)).toEqual({
        icon: "Bot",
        label: "1 hidden subthread running",
        tone: "running",
      });
    });

    currentSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, { ...child, status: "idle" }]),
    };
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );

    await waitFor(() => {
      expect(mounted.inspection.getThreadRowStatus(parent.id)).toBeNull();
    });
    expect(mounted.inspection.threadRowStatusCalls.at(-1)).toEqual({
      status: null,
      threadId: parent.id,
    });

    currentSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, { ...child, status: "starting" }]),
    };
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );

    await waitFor(() => {
      expect(mounted.inspection.getThreadRowStatus(parent.id)).toEqual({
        icon: "Bot",
        label: "1 hidden subthread running",
        tone: "running",
      });
    });

    const callsBeforeDispose = mounted.inspection.threadRowStatusCalls.length;
    await mounted.lifecycle.dispose();
    expect(mounted.inspection.disposed).toBe(true);
    expect(mounted.inspection.getThreadRowStatus(parent.id)).toBeNull();

    currentSnapshot = {
      byParent: resolveHiddenSubthreadsByParent([parent, { ...child, status: "active" }]),
    };
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );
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
