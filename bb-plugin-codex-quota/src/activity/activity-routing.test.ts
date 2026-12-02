import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";
import plugin from "../plugin/server.js";
import { quotaFixture, resolveSyncFixture } from "../machines/machines.test-support.js";
import { normalizeActivity } from "./activity.js";
import type { ActivityView } from "./activity-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const time = Date.UTC(2026, 3, 23, 12);
const snapshot = requireFixtureValue(normalizeActivity({ stats: { lifetime_tokens: 12 } }, time));
const fresh = { reason: "ok", snapshot, state: "fresh" };
const hostById = (input: { hostId: string }) =>
  resolveSyncFixture(() => makeHostResponse({ id: input.hostId }));
const deferred = function deferred<T>() {
  let resolvePending!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePending = resolve;
  });
  return { promise, resolve: resolvePending };
};
describe("activity host and server boundaries", () => {
  it("keeps failed activity separate from quota, and cached auth checks remain host-private", async () => {
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        activityRead: () => Promise.reject(new Error("private@example.invalid")),
        auth: () =>
          Promise.resolve({ identity: "private-identity", status: "ok", token: "private-token" }),
        now: () => time,
        read: () =>
          resolveSyncFixture(() => ({ snapshot: quotaFixture(time).snapshot, status: "ok" })),
      }),
    );
    const response = await harness.experimental_call("quota", {});
    expect(response.state).toBe("fresh");
    const activity = await harness.experimental_call("activity", {});
    expect(activity.snapshot).toBeNull();
    expect(activity.reason).toBe("network");
    const response2 = await harness.experimental_call("quota", {});
    expect(response2.state).toBe("fresh");
    expect(JSON.stringify(activity)).not.toContain("private");
    await harness.experimental_dispose();
  });
  it("rechecks account before cached and late results", async () => {
    let identity = "a";
    let now = time;
    let calls = 0;
    const held = deferred<undefined>();
    const started = deferred<undefined>();
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        activityRead: async () => {
          if ((calls += 1) === 2) {
            started.resolve(undefined);
            await held.promise;
          }
          return { snapshot, status: "ok" };
        },
        auth: () => resolveSyncFixture(() => ({ identity, status: "ok", token: "private-token" })),
        now: () => now,
        read: () => Promise.resolve({ snapshot: null, status: "service" }),
      }),
    );
    const response = await harness.experimental_call("activity", {});
    expect(response.state).toBe("fresh");
    now += 30_000;
    const pending = harness.experimental_call("activity", { refresh: true });
    await started.promise;
    identity = "b";
    held.resolve(undefined);
    const result = await pending;
    expect(result.reason).toBe("identity-changed");
    now += 30_000;
    const response2 = await harness.experimental_call("activity", {});
    expect(response2.state).toBe("fresh");
    await harness.experimental_dispose();
  });
  it("has no sign-in/collector fallback", async () => {
    let called = false;
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        activityRead: () =>
          resolveSyncFixture(() => {
            called = true;
            return { snapshot, status: "ok" };
          }),
        auth: () => Promise.resolve({ status: "auth-required" }),
        read: () => Promise.resolve({ snapshot: null, status: "network" }),
      }),
    );
    const response = await harness.experimental_call("activity", {});
    expect(response.reason).toBe("auth-required");
    expect(called).toBe(false);
    await harness.experimental_dispose();
  });
  it("rejects invalid/foreign/offline inputs and only routes to the selected enrolled host", async () => {
    let connected = true;
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: (input) =>
        resolveSyncFixture(() => {
          expect(input.method).toBe("activity");
          return fresh;
        }),
      pluginId: "codex-quota",
      sdk: {
        hosts: {
          get: (input: { hostId: string }) =>
            resolveSyncFixture(() =>
              makeHostResponse({
                id: input.hostId,
                status: connected ? "connected" : "disconnected",
              }),
            ),
        },
      },
    });
    await plugin(bb);
    expect(
      ((await harness.behavior.callRpc("activity", { generation: 0, hostId: "a" })) as ActivityView)
        .reason,
    ).toBe("no-selection");
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "a" })) as {
      generation: number;
    };
    expect(
      (
        (await harness.behavior.callRpc("activity", {
          generation: selected.generation,
          hostId: "b",
        })) as ActivityView
      ).reason,
    ).toBe("foreign-host");
    expect(
      await harness.behavior.callRpc("activity", { generation: selected.generation, hostId: "a" }),
    ).toEqual(fresh);
    connected = false;
    expect(
      (
        (await harness.behavior.callRpc("activity", {
          generation: selected.generation,
          hostId: "a",
        })) as ActivityView
      ).reason,
    ).toBe("host-offline");
    await expect(
      harness.behavior.callRpc("activity", {
        arbitrary: true,
        generation: selected.generation,
        hostId: "a",
      }),
    ).rejects.toThrow();
    expect(harness.experimental_hostRpcCalls).toHaveLength(1);
    expect(harness.inspection.sdk.calls.every((call) => call.path.startsWith("hosts."))).toBe(true);
    await harness.lifecycle.dispose();
  });
  it("drops old-host output and cancels the RPC on selection change", async () => {
    const started = deferred<undefined>();
    const held = deferred<unknown>();
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: async () => {
        started.resolve(undefined);
        return held.promise;
      },
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "a" })) as {
      generation: number;
    };
    const pending = harness.behavior.callRpc("activity", {
      generation: selected.generation,
      hostId: "a",
    });
    await started.promise;
    await harness.behavior.callRpc("selectHost", { hostId: "b" });
    held.resolve(fresh);
    expect(((await pending) as ActivityView).reason).toBe("selection-changed");
    expect(requireFixtureValue(harness.experimental_hostRpcCalls[0].signal).aborted).toBe(true);
    await harness.lifecycle.dispose();
  });
  it("rejects extra raw output fields without logs", async () => {
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: () =>
        resolveSyncFixture(() => ({
          ...fresh,
          snapshot: { ...snapshot, email: "private@example.invalid" },
        })),
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "a" })) as {
      generation: number;
    };
    const result = await harness.behavior.callRpc("activity", {
      generation: selected.generation,
      hostId: "a",
    });
    expect((result as ActivityView).snapshot).toBeNull();
    expect(JSON.stringify(result) + JSON.stringify(harness.logEntries)).not.toContain("private");
    await harness.lifecycle.dispose();
  });
  it("disposes the host while an activity read is held and rejects its late result", async () => {
    const started = deferred<undefined>();
    const held = deferred<undefined>();
    let readSignal: AbortSignal | undefined;
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        activityRead: async (_token, signal) => {
          readSignal = signal;
          started.resolve(undefined);
          await held.promise;
          return { snapshot, status: "ok" };
        },
        auth: () => Promise.resolve({ identity: "a", status: "ok", token: "private-token" }),
        now: () => time,
        read: () => Promise.resolve({ snapshot: null, status: "network" }),
      }),
    );
    const pending = harness.experimental_call("activity", {});
    await started.promise;
    await harness.experimental_dispose();
    expect(readSignal?.aborted).toBe(true);
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    held.resolve(undefined);
    await Promise.resolve();
    await expect(harness.experimental_call("activity", {})).rejects.toThrow();
  });
  it("disposes the server while a host RPC is held and rejects its late result", async () => {
    const started = deferred<undefined>();
    const held = deferred<unknown>();
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: async () => {
        started.resolve(undefined);
        return held.promise;
      },
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "a" })) as {
      generation: number;
    };
    const pending = harness.behavior.callRpc("activity", {
      generation: selected.generation,
      hostId: "a",
    });
    await started.promise;
    await harness.lifecycle.dispose();
    expect(requireFixtureValue(harness.experimental_hostRpcCalls[0].signal).aborted).toBe(true);
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    held.resolve(fresh);
    await Promise.resolve();
    expect(
      await harness.behavior.callRpc("activity", { generation: selected.generation, hostId: "a" }),
    ).toMatchObject({ snapshot: null, state: "unavailable" });
  });
});
