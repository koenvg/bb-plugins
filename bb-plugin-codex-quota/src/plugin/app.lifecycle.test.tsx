// @vitest-environment jsdom
import { act, cleanup, configure, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSyncFixture } from "../machines/machines.test-support.js";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { metadataFixture } from "../machines/app.test-support.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const installed = await loadPluginApp(() => import("./app.js"));
const NavigationBadge = () => {
  const badge = installed.navPanels[0].experimental_useBadge?.();
  return badge ? <span title={badge.label}>{badge.text}</span> : null;
};
afterEach(() => {
  cleanup();
  configure({ reactStrictMode: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const options = function options() {
  const read = vi.fn(() =>
    resolveSyncFixture(() => ({
      reason: "ok" as const,
      snapshot: {
        additional: [],
        bankedResets: null,
        bindingRemainingPercent: 42,
        bindingWindowId: "primary_window",
        general: [{ id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null }],
        observedAt: new Date(Date.now()).toISOString(),
        plan: null,
      },
      state: "fresh" as const,
    })),
  );
  return {
    read,
    rpc: {
      machineAccountsV2: async () => metadataFixture(["host_a"], await read()),
      read,
      selection: () => Promise.resolve({ generation: 1, hostId: "host_a" }),
    },
  };
};

describe("app-wide quota ownership", () => {
  it("releases timers and exact focus/visibility callbacks during effect replay and reload", async () => {
    vi.useFakeTimers();
    configure({ reactStrictMode: true });
    const focusAdds = vi.spyOn(window, "addEventListener");
    const focusRemoves = vi.spyOn(window, "removeEventListener");
    const visibilityAdds = vi.spyOn(document, "addEventListener");
    const visibilityRemoves = vi.spyOn(document, "removeEventListener");
    const input = options();
    const slot = requireFixtureValue(
      installed.appOverlays.find((item) => item.id === "quota-refresh"),
    );
    const first = renderSlot(slot, {}, input);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(input.read).toHaveBeenCalledTimes(1);
    expect(focusAdds.mock.calls.filter(([name]) => name === "focus")).toHaveLength(2);
    first.lifecycle.unmount();
    // SDK 0.5.29's composer-owner guard skips helper unmount after StrictMode replay.
    // RTL cleanup performs the actual React unmount; do not patch SDK internals.
    cleanup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(vi.getTimerCount()).toBe(0);
    const reloaded = renderSlot(slot, {}, input);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    reloaded.lifecycle.unmount();
    cleanup();
    for (const [name, handler] of focusAdds.mock.calls.filter(
      ([eventName]) => eventName === "focus",
    )) {
      expect(focusRemoves).toHaveBeenCalledWith(name, handler);
    }
    for (const [name, handler] of visibilityAdds.mock.calls.filter(
      ([eventName]) => eventName === "visibilitychange",
    )) {
      expect(visibilityRemoves).toHaveBeenCalledWith(name, handler);
    }
    await act(() =>
      resolveSyncFixture(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      }),
    );
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps fresh footer text and battery fill during an automatic update, then ages both while the read hangs", async () => {
    vi.useFakeTimers();
    const input = options();
    const config = { ...input, sdk: { hosts: { list: () => Promise.resolve([]) } } };
    const owner = renderSlot(
      requireFixtureValue(installed.appOverlays.find((item) => item.id === "quota-refresh")),
      {},
      config,
    );
    const [panel] = installed.navPanels;
    const page = renderSlot(panel, { subPath: "" }, config);
    const badge = renderSlot({ component: NavigationBadge }, {}, config);
    const Battery = installed.icons[0].component;
    const battery = render(<Battery />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(badge.container.textContent).toBe("42%");
    const [, observation] = requireFixtureValue(
      requireFixtureValue(badge.container.querySelector("[title]")).getAttribute("title"),
    ).split("; observed ");
    let finish!: () => void;
    input.read.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof input.read>>>();
      finish = () =>
        resolve({
          reason: "ok",
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: 42,
            bindingWindowId: "primary_window",
            general: [
              { id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null },
            ],
            observedAt: new Date(Date.now()).toISOString(),
            plan: null,
          },
          state: "fresh",
        });
      return promise;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(badge.container.textContent).toBe("42%");
    expect(
      battery.container.querySelector<HTMLElement>("[data-battery-fill]")?.dataset.batteryFill,
    ).toBe("42");
    expect(
      within(page.getByRole("region", { name: "Account allowance" })).getByRole("status")
        .textContent,
    ).toMatch(/^Observed .*Refreshing…/u);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(badge.container.textContent).toBe("42%");
    expect(
      requireFixtureValue(badge.container.querySelector("[title]")).getAttribute("title"),
    ).toContain(`observed ${observation}`);
    expect(battery.container.querySelector<HTMLElement>("[data-battery-fill]")).toBeNull();
    expect(
      within(page.getByRole("region", { name: "Account allowance" })).getByRole("status")
        .textContent,
    ).toMatch(/^Stale · Observed .*Refreshing…/u);
    await act(() =>
      resolveSyncFixture(() => {
        finish();
      }),
    );
    expect(badge.container.textContent).toBe("42%");
    page.lifecycle.unmount();
    badge.lifecycle.unmount();
    battery.unmount();
    owner.lifecycle.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("refreshes with neither dashboard nor accessory mounted and releases its timers on unmount", async () => {
    vi.useFakeTimers();
    const input = options();
    expect(installed.appOverlays.some((slot) => slot.id === "quota-refresh")).toBe(true);
    const owner = renderSlot(
      requireFixtureValue(installed.appOverlays.find((slot) => slot.id === "quota-refresh")),
      {},
      input,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(owner.container.textContent).toBe("");
    expect(input.read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    owner.lifecycle.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("checks focus and visibility deadlines without bypassing backoff or replaying missed intervals", async () => {
    vi.useFakeTimers();
    const input = options();
    input.read.mockRejectedValue(new Error("transport failure"));
    const owner = renderSlot(
      requireFixtureValue(installed.appOverlays.find((slot) => slot.id === "quota-refresh")),
      {},
      input,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(input.read).toHaveBeenCalledTimes(2);
    await act(() =>
      resolveSyncFixture(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      }),
    );
    expect(input.read).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 600_000);
    await act(() =>
      resolveSyncFixture(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      }),
    );
    expect(input.read).toHaveBeenCalledTimes(3);
    owner.lifecycle.unmount();
    await act(() =>
      resolveSyncFixture(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      }),
    );
    expect(input.read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});
