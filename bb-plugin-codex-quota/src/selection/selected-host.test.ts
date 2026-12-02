import { setTimeout } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../plugin/server.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const feeds = [
  {
    extra: {},
    method: "read",
    result: { reason: "unsupported", snapshot: null, state: "unavailable" },
  },
  {
    extra: {},
    method: "activity",
    result: { reason: "unsupported", snapshot: null, state: "unavailable" },
  },
  {
    extra: {},
    method: "historyReadiness",
    result: {
      collector: "missing",
      reason: "not-configured",
      state: "not-configured",
      storage: "unconfigured",
      writer: "unconfirmed",
    },
  },
  {
    extra: { action: "pause" },
    method: "collectorControl",
    result: {
      collector: "missing",
      reason: "not-configured",
      state: "not-configured",
      storage: "unconfigured",
      writer: "unconfirmed",
    },
  },
  {
    extra: {
      query: {
        group: "workspace",
        scope: { kind: "host" },
        startDate: "2026-09-01",
        timezone: "UTC",
      },
    },
    method: "calendarReport",
    result: { reason: "not-configured", state: "unavailable" },
  },
  {
    extra: { command: { action: "status" } },
    method: "historicalImport",
    result: { configuration: null, generation: null, reason: "not-configured" },
  },
] as const;

const deferred = function deferred<T>() {
  let resolvePending!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePending = resolve;
  });
  return { promise, resolve: resolvePending };
};

type Failure =
  | "no-selection"
  | "foreign-host"
  | "selection-changed"
  | "host-offline"
  | "unsupported";
const unavailable = function unavailable(method: string, reason: Failure) {
  if (method === "read" || method === "activity") {
    return { reason, snapshot: null, state: "unavailable" };
  }
  if (method === "historyReadiness" || method === "collectorControl") {
    return {
      collector: "unchecked",
      reason,
      state: "unavailable",
      storage: "unchecked",
      writer: "unconfirmed",
    };
  }
  if (method === "historicalImport") {
    return { configuration: null, generation: null, reason };
  }
  return { reason, state: "unavailable" };
};

const setup = async function setup(result: unknown) {
  let call = (): Promise<unknown> => Promise.resolve(result);
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: () => call(),
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: fixtureReply(({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId })),
      },
    },
  });
  await plugin(bb);
  const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
    generation: number;
  };
  return {
    generation: selection.generation,
    harness,
    setCall(handler: () => Promise<unknown>) {
      call = handler;
    },
  };
};

// Test the public RPC boundary for every feed, not the guard's implementation.
describe.each(feeds)("selected-host $method guards", ({ method, extra, result }) => {
  it("requires selection and rejects foreign or old-generation requests before dispatch", async () => {
    const { harness, generation } = await setup(result);
    try {
      expect(
        await harness.behavior.callRpc(method, { generation, hostId: "host_b", ...extra }),
      ).toEqual(unavailable(method, "foreign-host"));
      expect(
        await harness.behavior.callRpc(method, {
          generation: generation - 1,
          hostId: "host_a",
          ...extra,
        }),
      ).toEqual(unavailable(method, "selection-changed"));
      await harness.behavior.callRpc("selectHost", { hostId: null });
      expect(
        await harness.behavior.callRpc(method, { generation, hostId: "host_a", ...extra }),
      ).toEqual(unavailable(method, "no-selection"));
      expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("rejects malformed inputs without host or metadata work", async () => {
    const { harness, generation } = await setup(result);
    try {
      const calls = harness.inspection.sdk.calls.length;
      await [
        { hostId: "" },
        { hostId: "h".repeat(129) },
        { generation: -1 },
        { generation: 1.5 },
        { generation: 1_000_000_001 },
        { source: "/private" },
      ].reduce(async (previous, invalid) => {
        await previous;
        await expect(
          harness.behavior.callRpc(method, { generation, hostId: "host_a", ...extra, ...invalid }),
        ).rejects.toThrow();
      }, Promise.resolve());
      expect(harness.experimental_hostRpcCalls).toHaveLength(0);
      expect(harness.inspection.sdk.calls).toHaveLength(calls);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("returns the feed result through only its selected-host endpoint", async () => {
    const { harness, generation } = await setup(result);
    try {
      expect(
        await harness.behavior.callRpc(method, { generation, hostId: "host_a", ...extra }),
      ).toEqual(result);
      expect(harness.experimental_hostRpcCalls).toHaveLength(1);
      expect(harness.experimental_hostRpcCalls[0]).toMatchObject({
        hostId: "host_a",
        method: method === "read" ? "quota" : method,
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  const invalidHosts = [
    { host: makeHostResponse({ id: "host_a", status: "disconnected" }), name: "offline" },
    { host: makeHostResponse({ id: "host_b" }), name: "foreign enrollment" },
    {
      host: makeHostResponse({
        id: "host_a",
        lifecycle: { ...makeHostResponse().lifecycle, phase: "suspended" },
      }),
      name: "inactive enrollment",
    },
  ];
  it.each(
    invalidHosts.flatMap((invalid) => [
      { ...invalid, stage: "before" },
      { ...invalid, stage: "after" },
    ]),
  )("checks $name $stage the host call", async ({ host, stage }) => {
    const { harness, generation } = await setup(result);
    try {
      let checks = 0;
      harness.inspection.sdk.stub(
        "hosts.get",
        fixtureReply(() => {
          checks += 1;
          return stage === "before" || checks === 2 ? host : makeHostResponse({ id: "host_a" });
        }),
      );
      expect(
        await harness.behavior.callRpc(method, { generation, hostId: "host_a", ...extra }),
      ).toEqual(unavailable(method, "host-offline"));
      expect(harness.experimental_hostRpcCalls).toHaveLength(stage === "before" ? 0 : 1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it.each(["malformed result", "transport failure"])(
    "normalizes %s without private output",
    async (failure) => {
      const secret = "private-credential-sentinel";
      const { harness, generation, setCall } = await setup(result);
      setCall(
        fixtureReply(() => {
          if (failure === "transport failure") {
            throw new Error(secret);
          }
          return { ...result, raw: secret };
        }),
      );
      try {
        const observed = await harness.behavior.callRpc(method, {
          generation,
          hostId: "host_a",
          ...extra,
        });
        const reason = method === "read" || method === "activity" ? "host-offline" : "unsupported";
        expect(observed).toEqual(unavailable(method, reason));
        expect(JSON.stringify(observed) + JSON.stringify(harness.logEntries)).not.toContain(secret);
      } finally {
        await harness.lifecycle.dispose();
      }
    },
  );

  const stages = ["enrollment", "host call", "publication"] as const;
  const changes = ["switch", "deselect", "switch back", "dispose"] as const;
  it.each(stages.flatMap((stage) => changes.map((change) => ({ change, stage }))))(
    "settles on $change during $stage even if the adapter ignores cancellation",
    async ({ stage, change }) => {
      const held = deferred<undefined>();
      const entered = deferred<undefined>();
      const { harness, generation, setCall } = await setup(result);
      let checks = 0;
      harness.inspection.sdk.stub("hosts.get", async ({ hostId }: { hostId: string }) => {
        if (hostId === "host_a") {
          checks += 1;
          if (
            (stage === "enrollment" && checks === 1) ||
            (stage === "publication" && checks === 2)
          ) {
            entered.resolve(undefined);
            await held.promise;
          }
        }
        return makeHostResponse({ id: hostId });
      });
      setCall(async () => {
        if (stage === "host call") {
          entered.resolve(undefined);
          await held.promise;
        }
        return result;
      });
      const pending = harness.behavior.callRpc(method, { generation, hostId: "host_a", ...extra });
      const deadline = new AbortController();
      try {
        await entered.promise;
        if (change === "dispose") {
          await harness.lifecycle.dispose();
        } else {
          await harness.behavior.callRpc("selectHost", {
            hostId: change === "deselect" ? null : "host_b",
          });
          if (change === "switch back") {
            await harness.behavior.callRpc("selectHost", { hostId: "host_a" });
          }
        }
        // Do not release the adapter until the caller settles. A late-result-only
        // assertion would miss a guard that waits forever for an ignored signal.
        expect(
          await Promise.race([
            pending,
            setTimeout(250, "still waiting for adapter", { signal: deadline.signal }),
          ]),
        ).toEqual(unavailable(method, "selection-changed"));
        expect(harness.experimental_hostRpcCalls).toHaveLength(stage === "enrollment" ? 0 : 1);
        if (stage !== "enrollment") {
          expect(harness.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
        }
      } finally {
        deadline.abort();
        held.resolve(undefined);
        await pending;
        await harness.lifecycle.dispose();
      }
      expect(harness.experimental_hostRpcCalls).toHaveLength(stage === "enrollment" ? 0 : 1);
    },
  );
});
