import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { snapshotSchema } from "./contract";

type ThreadListResult = Awaited<ReturnType<PluginBbSdk["threads"]["list"]>>;

const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
afterEach(async () => {
  await Array.fromAsync(hosts.splice(0), async (host) => {
    await host.lifecycle.dispose();
  });
  vi.useRealTimers();
});

describe("public plugin boundary", () => {
  it("registers one read-only snapshot and one service, measures event hints and survives host disposal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const thread = makeThreadResponse({
      createdAt: 90_000,
      id: "thr_a",
      status: "idle",
      updatedAt: 90_000,
    });
    const host = createFakePluginHost({
      pluginId: "live-output",
      sdk: {
        threads: {
          events: {
            list: (args) =>
              Promise.try(() =>
                args.afterSeq
                  ? []
                  : [
                      {
                        createdAt: 101_100,
                        data: { delta: "é🙂", itemId: "item_a", providerThreadId: "provider_a" },
                        id: "event_1",
                        scope: { kind: "turn", turnId: "turn_a" },
                        seq: 1,
                        threadId: "thr_a",
                        type: "item/agentMessage/delta",
                      },
                    ],
              ),
          },
          list: () => Promise.try(() => []),
        },
      },
    });
    hosts.push(host.harness);
    plugin(host.bb);
    expect(await host.harness.behavior.callRpc("snapshot")).toMatchObject({
      coverage: "starting",
      totalBytes: 0,
    });
    const service = host.harness.behavior.runService("observe-output");
    await vi.advanceTimersByTimeAsync(1000);
    await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
      sequence: 1,
      thread,
    });
    await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
      sequence: 1,
      thread,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const response = await host.harness.behavior.callRpc("snapshot");
    expect(response).toMatchObject({
      coverage: "live",
      deltas: 1,
      rawBytesPerSecond: 6,
      smoothBytesPerSecond: 0.2,
      totalBytes: 6,
    });
    expect(snapshotSchema.safeParse(response).success).toBe(true);
    await expect(host.harness.behavior.callRpc("snapshot", { bad: true })).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(host.harness.inspection.sdk.callsTo("threads.events.list")).toHaveLength(2);
    expect(host.harness.inspection.realtimeSignals).toEqual([]);
    const calls = host.harness.inspection.sdk.calls.length;
    await host.harness.lifecycle.dispose();
    hosts.pop();
    await service.done;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.harness.inspection.sdk.calls).toHaveLength(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exposes only safe read failure context through the public snapshot RPC", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const host = createFakePluginHost({
      pluginId: "live-output",
      sdk: {
        threads: {
          list: () =>
            Promise.try(() => {
              throw new Error("Bearer private-transcript-secret");
            }),
        },
      },
    });
    hosts.push(host.harness);
    plugin(host.bb);
    const service = host.harness.behavior.runService("observe-output");
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = await host.harness.behavior.callRpc("snapshot");
    expect(snapshotSchema.parse(snapshot).recentFailures).toEqual([
      { at: 100_000, category: "read-error", operation: "threads.list" },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("private-transcript-secret");
    expect(host.harness.inspection.logEntries).toEqual([]);
    await host.harness.lifecycle.dispose();
    await service.done;
  });

  it("does not resurrect an unknown deleted thread from an in-flight discovery page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const thread = makeThreadResponse({ createdAt: 90_000, id: "thr_deleted", updatedAt: 90_000 });
    let release!: (rows: ThreadListResult) => void;
    let first = true;
    const host = createFakePluginHost({
      pluginId: "live-output",
      sdk: {
        threads: {
          events: { list: () => Promise.try(() => []) },
          list: () =>
            Promise.try(() => {
              if (!first) {
                return [];
              }
              first = false;
              return (() => {
                const { promise: pendingPromise, resolve } =
                  Promise.withResolvers<ThreadListResult>();
                release = resolve;
                return pendingPromise;
              })();
            }),
        },
      },
    });
    hosts.push(host.harness);
    plugin(host.bb);
    const service = host.harness.behavior.runService("observe-output");
    await vi.advanceTimersByTimeAsync(0);
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: { ...thread, deletedAt: 100_100 },
    });
    release([
      {
        ...thread,
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        environmentBranchName: null,
        environmentHostId: null,
        environmentHostLifecycle: null,
        environmentIsWorktree: null,
        environmentName: null,
        environmentPath: null,
        environmentProviderId: null,
        environmentStatus: null,
        environmentWorkspaceDisplayKind: "other",
        hasPendingInteraction: false,
        pinSortKey: null,
        queuedWork: "none",
        statusChangedAt: thread.updatedAt,
      },
    ]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await host.harness.behavior.callRpc("snapshot")).toMatchObject({
      coverage: "live",
      threadsDiscovered: 0,
      totalBytes: 0,
    });
    expect(host.harness.inspection.sdk.callsTo("threads.events.list")).toHaveLength(0);
    await host.harness.lifecycle.dispose();
    await service;
  });

  it("uses only public SDK imports and declared external test dependencies", () => {
    const scan = experimental_scanPublicSdkOnly(import.meta.dirname, {
      allow: [
        /^vitest$/u,
        /^react(?:-dom)?(?:\/.*)?$/u,
        /^@testing-library\/react$/u,
        /^@tanstack\/charts$/u,
        /^@tanstack\/charts\/cursor$/u,
        /^@tanstack\/charts\/mark\/decorative$/u,
        /^@tanstack\/charts\/renderer$/u,
        /^@tanstack\/charts\/scales\/linear$/u,
        /^@tanstack\/charts\/svg\/renderer$/u,
        /^@tanstack\/charts\/tooltip$/u,
        /^@tanstack\/charts\/tooltip\/portal$/u,
        /^@playwright\/test$/u,
        /^vitest\/config$/u,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
    expect(scan.files).toContain("collector.ts");
    expect(scan.files).toContain("app.tsx");
  });
});
