import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

type Metadata = Record<string, Record<string, unknown>>;

const setup = function setup(
  metadata: Metadata,
  options: { listThreads?: () => Promise<unknown> } = {},
) {
  return Promise.try(() => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-thread-list",
      sdk: {
        plugins: {
          list: () =>
            Promise.resolve({
              plugins: [{ enabled: true, id: "github-insight", status: "running" }],
            }),
        },
        threads: {
          getPluginMetadata: (input: { threadId: string }) =>
            Promise.try(({ threadId }: { threadId: string }) => metadata[threadId] ?? {}, input),
          list:
            options.listThreads ??
            (() =>
              Promise.try(() => Object.keys(metadata).map((id) => ({ archivedAt: null, id })))),
        },
      } as never,
    });
    plugin(bb);
    return harness;
  });
};

const settle = async function settle() {
  await Array.fromAsync(
    Array.from({ length: 5 }, (_, index) => index),
    async () => {
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        try {
          setImmediate(resolve);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
    },
  );
};

const advance = async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

const changes = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.realtimeSignals.filter((signal) => signal.channel === "summaries.changed");

describe("summary-watch", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes nothing for the first read", async () => {
    const harness = await setup({ thr_1: { prSummary: { version: 1 } } });
    const run = harness.behavior.runService("summary-watch");
    await settle();

    expect(changes(harness)).toEqual([]);
    run.controller.abort();
  });

  it("publishes once for each read that finds a changed, added, or removed summary", async () => {
    const metadata: Metadata = { thr_1: { prSummary: { n: 1, version: 1 } }, thr_2: {} };
    const harness = await setup(metadata);
    const run = harness.behavior.runService("summary-watch");
    await settle();

    metadata.thr_1 = { prSummary: { n: 2, version: 1 } };
    await advance(5_000);
    expect(changes(harness)).toHaveLength(1);

    metadata.thr_2 = { prSummary: { version: 1 } };
    await advance(5_000);
    expect(changes(harness)).toHaveLength(2);

    metadata.thr_1 = {};
    await advance(5_000);
    expect(changes(harness)).toHaveLength(3);
    run.controller.abort();
  });

  it("publishes nothing when a read finds the same summaries", async () => {
    const harness = await setup({ thr_1: { prSummary: { version: 1 } } });
    const run = harness.behavior.runService("summary-watch");
    await settle();

    await advance(15_000);

    expect(changes(harness)).toEqual([]);
    run.controller.abort();
  });

  it("publishes when github-insight becomes unavailable", async () => {
    let enabled = true;
    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-thread-list",
      sdk: {
        plugins: {
          list: () =>
            Promise.try(() => ({
              plugins: [{ enabled, id: "github-insight", status: "running" }],
            })),
        },
        threads: {
          getPluginMetadata: () => Promise.resolve({}),
          list: () => Promise.resolve([{ archivedAt: null, id: "thr_1" }]),
        },
      } as never,
    });
    plugin(bb);
    const run = harness.behavior.runService("summary-watch");
    await settle();

    enabled = false;
    await advance(5_000);

    expect(changes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("keeps the last summaries when a read fails and reads again on the next tick", async () => {
    let fail = false;
    const metadata: Metadata = { thr_1: { prSummary: { n: 1, version: 1 } } };
    const harness = await setup(metadata, {
      listThreads: () =>
        Promise.try(() => {
          if (fail) {
            throw new Error("server busy");
          }
          return [{ archivedAt: null, id: "thr_1" }];
        }),
    });
    const run = harness.behavior.runService("summary-watch");
    await settle();

    fail = true;
    await advance(5_000);
    expect(changes(harness)).toEqual([]);

    fail = false;
    metadata.thr_1 = { prSummary: { n: 2, version: 1 } };
    await advance(5_000);
    expect(changes(harness)).toHaveLength(1);
    run.controller.abort();
  });

  it("stops when aborted while it waits for the next tick", async () => {
    const harness = await setup({});
    const run = harness.behavior.runService("summary-watch");
    await settle();

    run.controller.abort();

    await expect(run.done).resolves.toBeUndefined();
  });

  it("stops when aborted while a read never answers", async () => {
    const harness = await setup(
      {},
      { listThreads: () => Promise.withResolvers<unknown>().promise },
    );
    const run = harness.behavior.runService("summary-watch");
    await settle();
    let stopped = false;
    void run.done.then(() => (stopped = true));

    run.controller.abort();
    await settle();

    expect(stopped).toBe(true);
  });
});
