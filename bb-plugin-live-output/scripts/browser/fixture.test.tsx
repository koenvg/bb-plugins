import { act } from "react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "../../app";
import type { OutputSnapshot } from "../../contract";

interface Config {
  offset: number;
  revision: boolean;
  zero: boolean;
  startedAt: number;
}
let config: Config = { offset: 0, revision: false, startedAt: 1500, zero: false };
let release: ((value: OutputSnapshot) => void) | undefined;
let calls = 0;
const data = (): OutputSnapshot => ({
  at: Date.now(),
  backlog: 0,
  capacityLimited: false,
  contributors: [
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
  rawBytesPerSecond: config.zero ? 0 : 80,
  recentFailures: [],
  samples: Array.from({ length: 600 }, (_, index) => {
    const second = config.offset + index;
    const noOutput = config.zero || second === 1;
    const spikeRaw = config.revision ? 160 : 120;
    const spikeSmooth = config.revision ? 80 : 60;
    const rawRate = second === 300 ? spikeRaw : 80;
    const smoothRate = second === 300 ? spikeSmooth : 40;
    return {
      rawBytesPerSecond: noOutput ? 0 : rawRate,
      second,
      smoothBytesPerSecond: noOutput ? 0 : smoothRate,
    };
  }),
  smoothBytesPerSecond: config.zero ? 0 : 40,
  startedAt: config.startedAt,
  streamingThreads: config.zero ? 0 : 1,
  threadsDiscovered: 42,
  totalBytes: 800,
});
const captured = await loadPluginApp(app);
let page: RenderedSlot | undefined;
let footer: RenderedSlot | undefined;
let waiting = new URLSearchParams(location.search).has("waiting");
const rpc = () => {
  calls += 1;
  return waiting
    ? (() => {
        const { promise: pendingPromise, resolve } = Promise.withResolvers<OutputSnapshot>();
        release = resolve;
        return pendingPromise;
      })()
    : data();
};
await act(() =>
  Promise.try(() => {
    page = renderSlot(
      captured.navPanels[0],
      { subPath: "" },
      { realtimeConnectionState: "connected", rpc: { snapshot: rpc } },
    );
    footer = renderSlot(
      captured.appOverlays[0],
      {},
      { realtimeConnectionState: "connected", rpc: { snapshot: rpc } },
    );
  }),
);
window.outputFixture = {
  async connection(state) {
    await page?.behavior.setRealtimeConnectionState(state);
    await footer?.behavior.setRealtimeConnectionState(state);
  },
  facts: () => ({ calls, navigation: page?.inspection.navigateCalls ?? [] }),
  async unmount(kind) {
    await act(() =>
      Promise.try(() => {
        if (kind !== "footer") {
          page?.lifecycle.unmount();
          page = undefined;
        }
        if (kind !== "page") {
          footer?.lifecycle.unmount();
          footer = undefined;
        }
      }),
    );
  },
  async update(patch) {
    config = { ...config, ...patch };
    const previous = calls;
    await act(async () => {
      if (waiting) {
        waiting = false;
        release?.(data());
      } else {
        await (() => {
          const { promise: pendingPromise2, resolve, reject } = Promise.withResolvers<undefined>();
          try {
            const deadline = Date.now() + 3000;
            const check = () => {
              if (calls > previous) {
                resolve(undefined);
              } else if (Date.now() > deadline) {
                reject(new Error("snapshot did not poll"));
              } else {
                setTimeout(check, 20);
              }
            };
            check();
          } catch (error) {
            reject(error);
          }
          return pendingPromise2;
        })();
      }
    });
  },
};

declare global {
  interface Window {
    outputFixture: {
      update: (patch: Partial<Config>) => Promise<void>;
      connection: (state: "connected" | "reconnecting") => Promise<void>;
      unmount: (kind: "page" | "footer" | "all") => Promise<void>;
      facts: () => { calls: number; navigation: readonly unknown[] };
    };
  }
}
