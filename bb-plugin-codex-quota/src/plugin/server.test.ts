import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import { quotaFixture } from "../machines/machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { emptyActivity } from "../activity/activity-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const hostById = (input: { hostId: string }) =>
  resolveSyncFixture(() => makeHostResponse({ id: input.hostId }));

it.each(["missing method", "offline", "malformed reply"])(
  "new dashboard uses legacy allowance only when the host reports a %s",
  async (failure) => {
    const quota = quotaFixture(Date.now(), 63);
    quota.snapshot.bankedResets = 2;
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: (input) =>
        resolveSyncFixture(() => {
          if (input.method === "accountObservation") {
            return { activity: emptyActivity("unavailable"), proof: "a".repeat(64), quota };
          }
          if (failure === "malformed reply") {
            return { quota: {} };
          }
          const missing = failure === "missing method";
          const message = missing
            ? 'unknown host method "accountObservationV2"'
            : "Host is not connected";
          throw Object.assign(new Error(message), {
            body: { code: missing ? "command_failed" : "host_unavailable", message },
            status: 502,
          });
        }),
      pluginId: "codex-quota",
      sdk: {
        hosts: {
          get: () =>
            resolveSyncFixture(() => makeHostResponse({ id: "old_host", status: "connected" })),
          list: () =>
            resolveSyncFixture(() => [makeHostResponse({ id: "old_host", status: "connected" })]),
        },
      },
    });
    await plugin(bb);
    try {
      const reading = await harness.behavior.callRpc("machineAccountsV2", {
        includeActivity: false,
        refresh: true,
      });
      if (failure === "missing method") {
        expect(reading).toMatchObject({ accounts: [{ identity: "verified", quota }] });
        const calls = harness.experimental_hostRpcCalls;
        expect(calls.map(({ method }) => method)).toEqual([
          "accountObservationV2",
          "accountObservation",
        ]);
        expect(calls[1]?.input).toEqual(calls[0]?.input);
      } else {
        expect(reading).toMatchObject({
          accounts: [{ identity: "unknown", quota: { snapshot: null, state: "unavailable" } }],
        });
        expect(harness.experimental_hostRpcCalls.map(({ method }) => method)).toEqual([
          "accountObservationV2",
        ]);
      }
    } finally {
      await harness.lifecycle.dispose();
    }
  },
);

it("keeps paid credits and Antigravity accounts on the versioned dashboard route only", async () => {
  const quota = quotaFixture(Date.now(), 63);
  const antigravity = {
    ...quotaFixture(Date.now(), 91),
    snapshot: { ...quotaFixture(Date.now(), 91).snapshot, bankedResets: null, plan: null },
  };
  const credits = { balance: "740.25", kind: "balance" };
  const host = makeHostResponse({ id: "host_one", status: "connected" });
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: () =>
      resolveSyncFixture(() => ({
        activity: emptyActivity("unavailable"),
        antigravity,
        proof: "a".repeat(64),
        quota: { ...quota, snapshot: { ...quota.snapshot, credits } },
      })),
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: () => resolveSyncFixture(() => host),
        list: () => resolveSyncFixture(() => [host]),
      },
    },
  });
  await plugin(bb);
  try {
    const request = { includeActivity: false, refresh: false };
    const dashboard = await harness.behavior.callRpc("machineAccountsV2", request);
    const legacy = await harness.behavior.callRpc("machineAccounts", request);
    expect(dashboard).toMatchObject({
      accounts: [
        {
          identity: "verified",
          provider: "codex",
          quota: { snapshot: { ...quota.snapshot, credits } },
        },
        {
          identity: "local",
          key: "antigravity-host_one",
          machines: ["host_one"],
          provider: "antigravity",
          quota: antigravity,
        },
      ],
    });
    expect(legacy).toMatchObject({
      accounts: [{ identity: "verified", quota }],
    });
    expect(legacy).toHaveProperty("accounts.length", 1);
    const [legacyAccount] = (legacy as { accounts: Record<string, unknown>[] }).accounts;
    expect("provider" in requireFixtureValue(legacyAccount)).toBe(false);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("routes machineAccountsV2 and machineAntigravityAccounts to separate host RPCs and degrades unknown antigravityQuota cleanly", async () => {
  const now = Date.now();
  const codexQuota = quotaFixture(now, 63);
  const antigravityQuota = {
    ...quotaFixture(now, 88),
    snapshot: { ...quotaFixture(now, 88).snapshot, bankedResets: null, plan: null },
  };
  const hostOne = makeHostResponse({ id: "host_one", status: "connected" });
  const hostOld = makeHostResponse({ id: "host_old", status: "connected" });
  const oldInlineAntigravity = {
    ...quotaFixture(now, 79),
    snapshot: { ...quotaFixture(now, 79).snapshot, bankedResets: null, plan: null },
  };
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: (input) =>
      resolveSyncFixture(() => {
        if (input.method === "accountObservationV2") {
          return {
            activity: emptyActivity("unavailable"),
            ...(input.hostId === "host_old" ? { antigravity: oldInlineAntigravity } : {}),
            proof: "a".repeat(64),
            quota: codexQuota,
          };
        }
        if (input.method === "antigravityQuota") {
          if (input.hostId === "host_old") {
            const message = 'unknown host method "antigravityQuota"';
            throw Object.assign(new Error(message), {
              body: { code: "command_failed", message },
              status: 502,
            });
          }
          return antigravityQuota;
        }
        throw new Error(`Unexpected host method ${input.method}`);
      }),
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: ({ hostId }) => resolveSyncFixture(() => (hostId === "host_one" ? hostOne : hostOld)),
        list: () => resolveSyncFixture(() => [hostOne, hostOld]),
      },
    },
  });
  await plugin(bb);
  try {
    const codex = await harness.behavior.callRpc("machineAccountsV2", {
      includeActivity: false,
      refresh: false,
    });
    expect(codex).toMatchObject({
      accounts: [
        { identity: "verified", machines: ["host_one", "host_old"], provider: "codex" },
        {
          identity: "local",
          key: "antigravity-host_old",
          machines: ["host_old"],
          provider: "antigravity",
          quota: oldInlineAntigravity,
        },
      ],
    });
    expect(harness.experimental_hostRpcCalls.map(({ method }) => method)).toEqual([
      "accountObservationV2",
      "accountObservationV2",
    ]);

    const antigravity = await harness.behavior.callRpc("machineAntigravityAccounts", {
      refresh: true,
    });
    expect(antigravity).toEqual({
      accounts: [
        {
          activity: emptyActivity("unsupported"),
          identity: "local",
          key: "antigravity-host_one",
          machines: ["host_one"],
          provider: "antigravity",
          quota: antigravityQuota,
        },
      ],
      machines: [
        { id: "host_one", name: hostOne.name, status: "connected" },
        { id: "host_old", name: hostOld.name, status: "connected" },
      ],
      truncated: false,
    });
    expect(harness.experimental_hostRpcCalls.slice(2)).toMatchObject([
      { hostId: "host_one", input: { refresh: true }, method: "antigravityQuota" },
      { hostId: "host_old", input: { refresh: true }, method: "antigravityQuota" },
    ]);

    const legacy = await harness.behavior.callRpc("machineAccounts", {
      includeActivity: false,
      refresh: false,
    });
    expect(legacy).toMatchObject({
      accounts: [{ identity: "verified", quota: codexQuota }],
    });
    expect(legacy).toHaveProperty("accounts.length", 1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

describe("Codex Quota scaffold", () => {
  it("only calls the selected enrolled host through the typed host RPC", async () => {
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: (input) =>
        resolveSyncFixture(() => {
          expect(input.hostId).toBe("host_selected");
          expect(input.method).toBe("ping");
          return { reachable: true };
        }),
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    expect(await harness.behavior.callRpc("ping", { hostId: "host_selected" })).toEqual({
      reachable: true,
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(1);
    await harness.lifecycle.dispose();
  });

  it("does not call the host when the selected ID cannot be verified", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "codex-quota" });
    await plugin(bb);
    expect(await harness.behavior.callRpc("ping", { hostId: "missing" })).toEqual({
      reachable: false,
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    await harness.lifecycle.dispose();
  });

  it("does not publish the one-off feasibility probe as a production RPC", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "codex-quota" });
    await plugin(bb);
    expect(harness.registrations.rpcMethods).not.toContain("probe");
    await harness.lifecycle.dispose();
  });

  it("rejects a late host result after a selection generation change", async () => {
    const { promise: inFlight, resolve: complete } = Promise.withResolvers<unknown>();
    const { promise: called, resolve: started } = Promise.withResolvers<undefined>();
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: () => {
        started(undefined);
        return inFlight;
      },
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const pending = harness.behavior.callRpc("read", {
      generation: selection.generation,
      hostId: "host_a",
    });
    await called;
    await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    complete({
      reason: "ok",
      snapshot: {
        additional: [],
        bankedResets: 0,
        bindingRemainingPercent: 42,
        bindingWindowId: "primary_window",
        general: [{ id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null }],
        observedAt: "2026-04-23T12:00:00.000Z",
        plan: null,
      },
      state: "fresh",
    });
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(1);
    expect(harness.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
    await harness.lifecycle.dispose();
  });

  it("keeps the newest selection when an older enrollment finishes last", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<undefined>();
    const { promise: entered, resolve: started } = Promise.withResolvers<undefined>();
    const { bb, harness } = createFakePluginHost({
      pluginId: "codex-quota",
      sdk: {
        hosts: {
          get: async ({ hostId }: { hostId: string }) => {
            if (hostId === "host_a") {
              started(undefined);
              await held;
            }
            return makeHostResponse({ id: hostId });
          },
        },
      },
    });
    await plugin(bb);
    const first = harness.behavior.callRpc("selectHost", { hostId: "host_a" });
    await entered;
    const second = await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    release(undefined);
    await first;
    expect(await harness.behavior.callRpc("selection", null)).toEqual(second);
    await harness.lifecycle.dispose();
  });
  it("requires an explicit enrolled selection, rejects foreign IDs, and reports offline hosts without a host call", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "codex-quota",
      sdk: {
        hosts: {
          get: (input: { hostId: string }) =>
            resolveSyncFixture(() =>
              makeHostResponse({ id: input.hostId, status: "disconnected" }),
            ),
        },
      },
    });
    await plugin(bb);
    expect(await harness.behavior.callRpc("read", { generation: 0, hostId: "host_a" })).toEqual({
      reason: "no-selection",
      snapshot: null,
      state: "unavailable",
    });
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    expect(
      await harness.behavior.callRpc("read", {
        generation: selection.generation,
        hostId: "host_foreign",
      }),
    ).toEqual({
      reason: "foreign-host",
      snapshot: null,
      state: "unavailable",
    });
    expect(
      await harness.behavior.callRpc("read", {
        generation: selection.generation,
        hostId: "host_a",
      }),
    ).toEqual({
      reason: "host-offline",
      snapshot: null,
      state: "unavailable",
    });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    expect(JSON.stringify(harness.inspection.sdk.calls)).not.toContain("usageLimits");
    await harness.lifecycle.dispose();
  });
  it("never forwards an accidental credential or raw upstream response in the quota snapshot", async () => {
    const secret = "sentinel-secret-never-cross-rpc";
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: () =>
        resolveSyncFixture(() => ({
          reason: "ok",
          snapshot: {
            additional: [],
            bankedResets: 0,
            bindingRemainingPercent: 42,
            bindingWindowId: "primary_window",
            general: [
              { id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null },
            ],
            observedAt: "2026-04-23T12:00:00.000Z",
            plan: null,
            rawResponse: secret,
          },
          state: "fresh",
        })),
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await plugin(bb);
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const result = await harness.behavior.callRpc("read", {
      generation: selection.generation,
      hostId: "host_a",
    });
    expect(result).toEqual({ reason: "host-offline", snapshot: null, state: "unavailable" });
    expect(JSON.stringify(result) + JSON.stringify(harness.logEntries)).not.toContain(secret);
    await harness.lifecycle.dispose();
  });
});
