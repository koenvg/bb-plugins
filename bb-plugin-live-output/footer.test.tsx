// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "./app";
import type { OutputSnapshot } from "./contract";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

let slot: RenderedSlot | undefined;
let fixture: HTMLElement | undefined;
afterEach(() => {
  slot?.lifecycle.unmount();
  slot = undefined;
  fixture?.remove();
  fixture = undefined;
  vi.useRealTimers();
});
const snapshot = (): OutputSnapshot => ({
  at: Date.now(),
  backlog: 0,
  capacityLimited: false,
  contributors: [],
  coverage: "live",
  deltas: 100,
  failures: 0,
  rawBytesPerSecond: 800,
  recentFailures: [],
  samples: Array.from({ length: 600 }, (_, second) => ({
    rawBytesPerSecond: 0,
    second,
    smoothBytesPerSecond: 0,
  })),
  smoothBytesPerSecond: 60,
  startedAt: Date.now() - 1000,
  streamingThreads: 2,
  threadsDiscovered: 850,
  totalBytes: 2400,
});
const flush = async () => {
  await act(async () => {});
};
it("adds the gauge footer beside Codex, displays the thirty-second estimate, opens the page and cleans up", async () => {
  vi.useFakeTimers();
  const captured = await loadPluginApp(app);
  expect(captured.navPanels[0].icon).toBe("live-output/gauge");
  expect(captured.experimentalSidebarFooterItems).toHaveLength(1);
  const [registration] = captured.experimentalSidebarFooterItems;
  expect(registration).toMatchObject({ icon: "live-output/gauge", id: "rate", kind: "action" });
  fixture = document.createElement("div");
  fixture.innerHTML =
    '<div data-sidebar="footer"><div data-footer-item="plugin:codex-quota/quota"><button data-sidebar="menu-button">Codex</button></div><div data-footer-item="plugin:live-output/rate"><button data-sidebar="menu-button" aria-describedby="host-description">Gauge</button></div></div>';
  document.body.append(fixture);
  let next = snapshot();
  slot = renderSlot(
    captured.appOverlays[0],
    {},
    {
      realtimeConnectionState: "connected",
      rpc: { snapshot: () => ({ ...next, at: Date.now() }) },
    },
  );
  await flush();
  const button = requireFixtureValue(
    fixture.querySelector<HTMLButtonElement>('[data-footer-item="plugin:live-output/rate"] button'),
  );
  expect(button.textContent).toContain("15 tok/s");
  expect(
    window.getComputedStyle(requireFixtureValue(button.querySelector("[data-live-output-rate]")))
      .pointerEvents,
  ).toBe("none");
  expect(button.textContent).not.toContain("200 tok/s");
  expect(button.getAttribute("aria-describedby")).toContain("host-description");
  expect(
    requireFixtureValue(
      fixture.querySelector('[data-footer-item="plugin:codex-quota/quota"] button'),
    ).textContent,
  ).toBe("Codex");
  if (registration.kind !== "action") {
    throw new Error("Expected an action");
  }
  await act(async () => {
    await registration.onActivate({ ...experimental_makeActionContext(), openPluginDetails() {} });
  });
  expect(slot.inspection.navigateCalls).toEqual([{ method: "toPluginPanel", path: "live-output" }]);
  next = { ...snapshot(), smoothBytesPerSecond: 120 };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(button.textContent).toContain("30 tok/s");
  next = { ...snapshot(), coverage: "starting" };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(button.textContent).toContain("— tok/s");
  next = { ...snapshot(), coverage: "degraded", smoothBytesPerSecond: 0 };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(button.textContent).toContain("0 tok/s");
  expect(button.textContent).toContain("incomplete coverage");
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(button.textContent).toContain("— tok/s");
  slot.lifecycle.unmount();
  slot = undefined;
  expect(button.textContent).toBe("Gauge");
  expect(button.getAttribute("aria-describedby")).toBe("host-description");
  expect(vi.getTimerCount()).toBe(0);
});

it("starts polling only when its footer exists and follows host button replacement", async () => {
  vi.useFakeTimers();
  const captured = await loadPluginApp(app);
  let calls = 0;
  slot = renderSlot(
    captured.appOverlays[0],
    {},
    {
      realtimeConnectionState: "connected",
      rpc: {
        snapshot: () => {
          calls += 1;
          return snapshot();
        },
      },
    },
  );
  await flush();
  expect(calls).toBe(0);
  fixture = document.createElement("div");
  fixture.innerHTML =
    '<div data-sidebar="footer"><div data-footer-item="plugin:live-output/rate"><button data-sidebar="menu-button">Gauge</button></div></div>';
  await act(() =>
    Promise.try(() => {
      document.body.append(requireFixtureValue(fixture));
    }),
  );
  expect(fixture.textContent).toContain("15 tok/s");
  expect(calls).toBe(1);
  const old = requireFixtureValue(fixture.querySelector("button"));
  await act(() =>
    Promise.try(() => {
      old.replaceWith(
        Object.assign(document.createElement("button"), { textContent: "Replacement" }),
      );
      requireFixtureValue(requireFixtureValue(fixture).querySelector("button")).dataset.sidebar =
        "menu-button";
    }),
  );
  expect(old.textContent).toBe("Gauge");
  expect(fixture.textContent).toContain("15 tok/s");
  await act(() =>
    Promise.try(() => {
      requireFixtureValue(fixture).remove();
    }),
  );
  expect(vi.getTimerCount()).toBe(0);
});
