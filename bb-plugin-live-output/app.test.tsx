// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "./app";
import type { OutputSnapshot } from "./contract";
import { readout, queryReadout, move, leave } from "./chart-test-support";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

let slot: RenderedSlot | undefined;
afterEach(() => {
  slot?.lifecycle.unmount();
  slot = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const snapshot = function snapshot(overrides: Partial<OutputSnapshot> = {}): OutputSnapshot {
  return {
    at: Date.now(),
    backlog: 0,
    capacityLimited: false,
    contributors: [
      {
        archived: false,
        hidden: false,
        id: "thr_main",
        lastAt: Date.now(),
        parentThreadId: null,
        providerId: "pi-subagents",
        rawBytesPerSecond: 60,
        smoothBytesPerSecond: 30,
        title: "Main work",
      },
      {
        archived: true,
        hidden: true,
        id: "thr_child",
        lastAt: Date.now(),
        parentThreadId: "thr_main",
        providerId: "codex",
        rawBytesPerSecond: 20,
        smoothBytesPerSecond: 10,
        title: "Child work",
      },
    ],
    coverage: "live",
    deltas: 2,
    failures: 0,
    rawBytesPerSecond: 80,
    recentFailures: [],
    samples: Array.from({ length: 600 }, (_, i) => ({
      rawBytesPerSecond: 80,
      second: i,
      smoothBytesPerSecond: 40,
    })),
    smoothBytesPerSecond: 40,
    startedAt: Date.now() - 1000,
    streamingThreads: 1,
    threadsDiscovered: 42,
    totalBytes: 800,
    ...overrides,
  };
};
const mount = async function mount(handler: () => OutputSnapshot | Promise<OutputSnapshot>) {
  const captured = await loadPluginApp(app);
  expect(captured.navPanels).toHaveLength(1);
  expect(captured.contentScripts).toEqual([]);
  expect(captured.appOverlays).toHaveLength(1);
  slot = renderSlot(
    captured.navPanels[0],
    { subPath: "" },
    { realtimeConnectionState: "connected", rpc: { snapshot: handler } },
  );
  await act(async () => {});
  return slot;
};
const tick = async function tick(ms = 1000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe("native Live Output page", () => {
  it("defaults to smoothing and estimates, supports controls and public thread navigation", async () => {
    const view = await mount(() => snapshot());
    expect(
      view.getByRole("button", { name: "Smooth · 30 seconds" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(view.getByRole("status").textContent).toBe("Live");
    expect(view.getByLabelText("Current rate").textContent).toBe("10est. tokens/s");
    expect(view.getByText("42")).toBeDefined();
    expect(view.getByText("Main BB thread")).toBeDefined();
    expect(view.getByText("Child BB thread · parent thr_main · hidden · archived")).toBeDefined();
    expect(view.getByText("pi-subagents")).toBeDefined();
    const smoothPath = view.getByRole("img").querySelectorAll("path")[1].getAttribute("d");
    expect(view.getByRole("img").getAttribute("aria-label")).toBe(
      "Observed output over the last ten minutes in est. tokens/s",
    );
    expect(view.getByText("10 minutes ago")).toBeDefined();
    expect(view.getByText("Peak est. tokens/s · last 10m")).toBeDefined();
    expect(smoothPath?.match(/[ML]/gu)).toHaveLength(600);
    expect(smoothPath).toContain("L960,");
    fireEvent.click(view.getByRole("button", { name: "Raw · 1 second" }));
    expect(view.getByLabelText("Current rate").textContent).toBe("20est. tokens/s");
    expect(view.getByRole("img").querySelectorAll("path")[1].getAttribute("d")).not.toBe(
      smoothPath,
    );
    fireEvent.click(view.getByRole("button", { name: "Bytes/s" }));
    expect(view.getByLabelText("Current rate").textContent).toBe("80bytes/s");
    fireEvent.click(view.getByRole("button", { name: "Child work" }));
    expect(view.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_child" }]);
    expect(view.getByText(/not billing data/u)).toBeDefined();
    expect(view.getByText(/tool-call generation are excluded/u)).toBeDefined();
  });

  it("shows the hovered sample's time and rate in the selected mode and unit", async () => {
    const data = snapshot({ startedAt: 0 });
    data.samples[300] = { rawBytesPerSecond: 120, second: 300, smoothBytesPerSecond: 60 };
    const view = await mount(() => data);
    const chart = view.getByRole("img");
    vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
      bottom: 280,
      height: 230,
      left: 100,
      right: 2020,
      toJSON() {},
      top: 50,
      width: 1920,
      x: 100,
      y: 50,
    });
    move(chart, { clientX: 100 + (1920 * 300) / 599 });
    const tooltip = readout();
    expect(tooltip.getAttribute("role")).toBe("status");
    expect(tooltip.style.pointerEvents).toBe("none");
    expect(tooltip.querySelector('[data-bb-plugin="live-output"]')).not.toBeNull();
    expect(view.queryByText(/Hover or focus chart/u)).toBeNull();
    expect(readout().textContent).toContain("15 est. tokens/s");
    expect(readout().textContent).toContain("30-second average");
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:05:00.000Z");
    fireEvent.click(view.getByRole("button", { name: "Raw · 1 second" }));
    expect(readout().textContent).toContain("30 est. tokens/s");
    fireEvent.click(view.getByRole("button", { name: "Bytes/s" }));
    expect(readout().textContent).toContain("120 bytes/s");
    expect(readout().textContent).toContain("Raw 1-second bucket");
    leave(chart);
    expect(queryReadout()).toBeNull();
  });

  it("supports keyboard inspection at the edges and keeps the readout while the chart has focus", async () => {
    const view = await mount(() => snapshot({ startedAt: 0 }));
    const chart = view.getByRole("img");
    expect(chart.getAttribute("tabindex")).toBe("0");
    act(() => chart.focus());
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:58.000Z");
    fireEvent.keyDown(chart, { key: "Home" });
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:00:00.000Z");
    fireEvent.keyDown(chart, { key: "End" });
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    leave(chart);
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    fireEvent.keyDown(chart, { key: "Escape" });
    expect(queryReadout()).toBeNull();
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout()).toBeDefined();
    fireEvent.blur(chart);
    expect(queryReadout()).toBeNull();
  });

  it("keeps the selected time as snapshots roll, hides stale readings, and expires old points", async () => {
    vi.useFakeTimers();
    let next = snapshot({ startedAt: 0 });
    next.samples[300] = { rawBytesPerSecond: 120, second: 300, smoothBytesPerSecond: 60 };
    const view = await mount(() => ({ ...next, at: Date.now() }));
    const chart = view.getByRole("img");
    vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
      bottom: 230,
      height: 230,
      left: 0,
      right: 600,
      toJSON() {},
      top: 0,
      width: 600,
      x: 0,
      y: 0,
    });
    move(chart, { clientX: (600 * 300) / 599 });
    next = snapshot({
      samples: next.samples.map((sample) => ({ ...sample, second: sample.second + 1 })),
      startedAt: 0,
    });
    next.samples[299] = { rawBytesPerSecond: 160, second: 300, smoothBytesPerSecond: 80 };
    await tick();
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:05:00.000Z");
    expect(readout().textContent).toContain("20 est. tokens/s");
    await view.behavior.setRealtimeConnectionState("reconnecting");
    expect(queryReadout()).toBeNull();
    move(chart, { clientX: 0 });
    expect(queryReadout()).toBeNull();
    await view.behavior.setRealtimeConnectionState("connected");
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:05:00.000Z");
    next = snapshot({
      samples: next.samples.map((sample) => ({ ...sample, second: sample.second + 600 })),
      startedAt: 0,
    });
    await tick();
    expect(queryReadout()).toBeNull();
  });

  it("does not report startup padding as measured zero and clamps hover to chart endpoints", async () => {
    const data = snapshot({ startedAt: 1500 });
    const view = await mount(() => data);
    const chart = view.getByRole("img");
    vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
      bottom: 230,
      height: 230,
      left: 0,
      right: 300,
      toJSON() {},
      top: 0,
      width: 300,
      x: 0,
      y: 0,
    });
    move(chart, { clientX: -100 });
    expect(readout().textContent).toContain("Before collection started");
    expect(readout().textContent).not.toContain("est. tokens/s");
    move(chart, { clientX: 300 / 599 });
    expect(readout().textContent).toContain("10 est. tokens/s");
    move(chart, { clientX: 400 });
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
  });

  it("opens keyboard inspection when data arrives after the chart receives focus", async () => {
    vi.useFakeTimers();
    let release!: (value: OutputSnapshot) => void;
    let pending = true;
    const view = await mount(() =>
      pending
        ? (() => {
            const { promise: pendingPromise, resolve } = Promise.withResolvers<OutputSnapshot>();
            release = resolve;
            return pendingPromise;
          })()
        : snapshot({ startedAt: 0 }),
    );
    const chart = view.getByRole("img");
    act(() => chart.focus());
    expect(queryReadout()).toBeNull();
    await act(() =>
      Promise.try(() => {
        pending = false;
        release(snapshot({ startedAt: 0 }));
      }),
    );
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    fireEvent.keyDown(chart, { key: "Escape" });
    await tick();
    expect(queryReadout()).toBeNull();
  });

  it("opens keyboard inspection after reconnect without changing an existing selected time", async () => {
    const view = await mount(() => snapshot({ startedAt: 0 }));
    const chart = view.getByRole("img");
    await view.behavior.setRealtimeConnectionState("reconnecting");
    act(() => chart.focus());
    expect(queryReadout()).toBeNull();
    await view.behavior.setRealtimeConnectionState("connected");
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    await view.behavior.setRealtimeConnectionState("reconnecting");
    await view.behavior.setRealtimeConnectionState("connected");
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:58.000Z");
  });

  it("keeps controls mounted through starting, degraded, idle, disconnect and reconnect", async () => {
    vi.useFakeTimers();
    let next = snapshot({ contributors: [], coverage: "starting" });
    const view = await mount(() => ({ ...next, at: Date.now() }));
    const raw = view.getByRole("button", { name: "Raw · 1 second" });
    expect(view.getByRole("status").textContent).toBe("Starting");
    fireEvent.click(raw);
    next = snapshot({ backlog: 2, coverage: "degraded" });
    await tick();
    expect(view.getByRole("status").textContent).toBe("Degraded");
    expect(view.getByText(/Coverage is incomplete/u)).toBeDefined();
    next = snapshot({
      contributors: [],
      rawBytesPerSecond: 0,
      smoothBytesPerSecond: 0,
      streamingThreads: 0,
    });
    await tick();
    expect(view.getByRole("status").textContent).toBe("Idle");
    expect(view.getByLabelText("Current rate").textContent).toBe("0est. tokens/s");
    await view.behavior.setRealtimeConnectionState("reconnecting");
    expect(view.getByRole("status").textContent).toBe("Disconnected");
    expect(view.getByLabelText("Current rate").textContent).toBe("—est. tokens/s");
    await view.behavior.setRealtimeConnectionState("connected");
    next = snapshot();
    await tick();
    expect(view.getByRole("status").textContent).toBe("Live");
    expect(view.getByRole("button", { name: "Raw · 1 second" })).toBe(raw);
    expect(raw.getAttribute("aria-pressed")).toBe("true");
  });

  it("reports RPC failure and stale snapshots, prevents overlapping polls, and cleans up on unmount", async () => {
    vi.useFakeTimers();
    let fail = false;
    let hang = false;
    let release!: (value: OutputSnapshot) => void;
    const view = await mount(() => {
      if (fail) {
        throw new Error("offline");
      }
      if (hang) {
        return (() => {
          const { promise: pendingPromise2, resolve } =
            Promise.withResolvers<Parameters<NonNullable<typeof release>>[0]>();
          release = resolve;
          return pendingPromise2;
        })();
      }
      return snapshot();
    });
    fail = true;
    await tick();
    expect(view.getByRole("status").textContent).toBe("Disconnected");
    fail = false;
    await tick();
    expect(view.getByRole("status").textContent).toBe("Live");
    hang = true;
    await tick(6000);
    expect(view.getByRole("status").textContent).toBe("Disconnected");
    expect(view.inspection.rpcCalls).toHaveLength(4);
    view.lifecycle.unmount();
    slot = undefined;
    await act(() =>
      Promise.try(() => {
        release(snapshot());
      }),
    );
    await tick(20_000);
    expect(view.inspection.rpcCalls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets users select controls while the first snapshot is pending", async () => {
    let release!: (value: OutputSnapshot) => void;
    const view = await mount(() => {
      const { promise: pendingPromise3, resolve } =
        Promise.withResolvers<Parameters<NonNullable<typeof release>>[0]>();
      release = resolve;
      return pendingPromise3;
    });
    fireEvent.click(view.getByRole("button", { name: "Bytes/s" }));
    fireEvent.click(view.getByRole("button", { name: "Raw · 1 second" }));
    expect(view.getByRole("status").textContent).toBe("Starting");
    await act(() =>
      Promise.try(() => {
        release(snapshot());
      }),
    );
    expect(view.getByLabelText("Current rate").textContent).toBe("80bytes/s");
  });

  it("reports a hung first snapshot as disconnected after five seconds", async () => {
    vi.useFakeTimers();
    const view = await mount(() => Promise.withResolvers<OutputSnapshot>().promise);
    await tick(6000);
    expect(view.getByRole("status").textContent).toBe("Disconnected");
    expect(view.inspection.rpcCalls).toHaveLength(1);
  });
  it("keeps native resize ownership and the keyboard readout across a narrow resize, then cleans observers", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observers: ResizeObserver[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect = vi.fn();
        observe = vi.fn();
        unobserve = vi.fn();
        constructor(onResize: ResizeObserverCallback) {
          callbacks.push(onResize);
          observers.push(this);
        }
      },
    );
    const view = await mount(() => snapshot({ startedAt: 0 }));
    const chart = view.getByRole("img");
    act(() => chart.focus());
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    act(() =>
      callbacks[0](
        [
          {
            borderBoxSize: [{ blockSize: 240, inlineSize: 200 }],
            contentBoxSize: [{ blockSize: 240, inlineSize: 200 }],
            contentRect: new DOMRect(0, 0, 200, 240),
            devicePixelContentBoxSize: [{ blockSize: 240, inlineSize: 200 }],
            target: requireFixtureValue(chart.parentElement),
          },
        ],
        observers[0],
      ),
    );
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:09:59.000Z");
    fireEvent.keyDown(chart, { key: "Home" });
    expect(readout().querySelector("time")?.dateTime).toBe("1970-01-01T00:00:00.000Z");
    requireFixtureValue(slot).lifecycle.unmount();
    slot = undefined;
    expect(observers.length).toBeGreaterThanOrEqual(2);
    for (const observer of observers) {
      expect(observer.disconnect).toHaveBeenCalledOnce();
    }
  });
});
