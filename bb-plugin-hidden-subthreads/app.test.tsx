import type { PluginProvidersState } from "@get-bb/plugin-sdk/app";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { HIDDEN_SUBTHREADS_TAG } from "./contract";
import type { HiddenSubthreadsSnapshot } from "./contract";

type ProviderInfo = PluginProvidersState["providers"][number];

const makeProvider = (overrides: Partial<ProviderInfo> = {}): ProviderInfo => ({
  available: true,
  capabilities: {
    modelCatalogScope: "host",
    permissionModes: ["auto", "full", "accept-edits"],
    supportsFork: true,
    supportsNativeUserQuestion: true,
    supportsServiceTier: false,
    supportsSessionRewind: false,
    supportsThreadArchive: true,
    supportsThreadRename: true,
  },
  completedTurnDisplay: "collapse",
  composerActions: [],
  displayName: "Claude Code",
  family: "claude-code",
  id: "claude-code",
  logoUrl: null,
  maintenance: { health: false, installation: false, usage: false },
  pluginId: "provider-claude-code",
  reasoningLevels: [],
  serviceTiers: [],
  ...overrides,
});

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

    const snapshot: HiddenSubthreadsSnapshot = {
      byParent: {
        thr_parent01: {
          cardTitle: "2 hidden subthreads running · 1 failed",
          entries: [
            {
              displayTitle: "Check module",
              href: "/projects/proj_1/threads/thr_work000111",
              id: "thr_work000111",
              providerId: "claude-code",
              status: "active",
            },
            {
              displayTitle: "Check module",
              href: "/projects/proj_1/threads/thr_work000222",
              id: "thr_work000222",
              providerId: "codex",
              status: "starting",
            },
            {
              displayTitle: "Verify build",
              href: "/projects/proj_1/threads/thr_fail000333",
              id: "thr_fail000333",
              providerId: "claude-code",
              status: "error",
            },
          ],
          sidebarRowStatus: {
            icon: "Bot",
            label: "2 hidden subthreads running",
            tone: "running",
          },
        },
      },
    };

    const slot = renderSlot(
      banner,
      {},
      {
        composer: {
          scope: {
            environmentId: null,
            kind: "thread",
            projectId: "proj_1",
            threadId: "thr_parent01",
          },
        },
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
    expect(card.dataset.icon).toBe("Bot");
    expect(card.dataset.active).toBe("true");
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

    const [firstLink] = links;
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

  it("renders inactive card when only error hidden children remain and hides once all settle", async () => {
    const { banner } = await getBannerRegistration();

    let currentSnapshot: HiddenSubthreadsSnapshot = {
      byParent: {
        thr_parent01: {
          cardTitle: "1 hidden subthread failed",
          entries: [
            {
              displayTitle: "Broken task",
              href: "/projects/proj_1/threads/thr_fail0001",
              id: "thr_fail0001",
              providerId: "claude-code",
              status: "error",
            },
          ],
          sidebarRowStatus: null,
        },
      },
    };

    const slot = renderSlot(
      banner,
      {},
      {
        composer: {
          scope: {
            environmentId: null,
            kind: "thread",
            projectId: "proj_1",
            threadId: "thr_parent01",
          },
        },
        rpc: {
          listHiddenSubthreads: () => currentSnapshot,
        },
      },
    );
    activeSlots.push(slot);

    const card = await slot.findByTestId("bb-collapsible-stack-card");
    expect(card.dataset.active).toBe("false");
    expect(within(card).getByRole("heading", { level: 3 }).textContent).toBe(
      "1 hidden subthread failed",
    );

    currentSnapshot = { byParent: {} };
    await slot.behavior.experimental_invalidateRpc([HIDDEN_SUBTHREADS_TAG]);

    await waitFor(() => {
      expect(slot.queryByTestId("bb-collapsible-stack-card")).toBeNull();
    });
  });

  it("renders nothing in non-thread composer scopes", async () => {
    const { banner } = await getBannerRegistration();

    const slot = renderSlot(
      banner,
      {},
      {
        composer: { scope: { kind: "new-thread", projectId: "proj_1" } },
        rpc: {
          listHiddenSubthreads: () => ({
            byParent: {
              thr_parent01: {
                cardTitle: "1 hidden subthread running · Worker",
                entries: [
                  {
                    displayTitle: "Worker",
                    href: "/projects/proj_1/threads/thr_child001",
                    id: "thr_child001",
                    providerId: "claude-code",
                    status: "active",
                  },
                ],
                sidebarRowStatus: {
                  icon: "Bot",
                  label: "1 hidden subthread running",
                  tone: "running",
                },
              },
            },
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

    const runningSnapshot: HiddenSubthreadsSnapshot = {
      byParent: {
        thr_parent01: {
          cardTitle: "1 hidden subthread running · Worker",
          entries: [
            {
              displayTitle: "Worker",
              href: "/projects/proj_1/threads/thr_child001",
              id: "thr_child001",
              providerId: "claude-code",
              status: "active",
            },
          ],
          sidebarRowStatus: {
            icon: "Bot",
            label: "1 hidden subthread running",
            tone: "running",
          },
        },
      },
    };

    let currentSnapshot: HiddenSubthreadsSnapshot = runningSnapshot;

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
      expect(mounted.inspection.getThreadRowStatus("thr_parent01")).toEqual({
        icon: "Bot",
        label: "1 hidden subthread running",
        tone: "running",
      });
    });

    currentSnapshot = { byParent: {} };
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );

    await waitFor(() => {
      expect(mounted.inspection.getThreadRowStatus("thr_parent01")).toBeNull();
    });
    expect(mounted.inspection.threadRowStatusCalls.at(-1)).toEqual({
      status: null,
      threadId: "thr_parent01",
    });

    currentSnapshot = runningSnapshot;
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );

    await waitFor(() => {
      expect(mounted.inspection.getThreadRowStatus("thr_parent01")).toEqual({
        icon: "Bot",
        label: "1 hidden subthread running",
        tone: "running",
      });
    });

    const callsBeforeDispose = mounted.inspection.threadRowStatusCalls.length;
    await mounted.lifecycle.dispose();
    expect(mounted.inspection.disposed).toBe(true);
    expect(mounted.inspection.getThreadRowStatus("thr_parent01")).toBeNull();

    currentSnapshot = runningSnapshot;
    await slot.behavior.experimental_invalidateRpc(
      [HIDDEN_SUBTHREADS_TAG],
      "bb-plugin-hidden-subthreads",
    );
    expect(mounted.inspection.threadRowStatusCalls.length).toBe(callsBeforeDispose);
    expect(mounted.inspection.getThreadRowStatus("thr_parent01")).toBeNull();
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
