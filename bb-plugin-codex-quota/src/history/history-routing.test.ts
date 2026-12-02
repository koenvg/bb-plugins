import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../plugin/server.js";
import { historyReadinessSchema, historyRequestSchema } from "./history-contract.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

const readiness = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
} as const;

const setup = async function setup(
  call = (_args: { hostId: string; method: string; signal?: AbortSignal }): Promise<unknown> =>
    Promise.resolve(readiness),
) {
  const host = createFakePluginHost({
    experimental_callHostRpc: call,
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: fixtureReply(({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId })),
      },
    },
  });
  await plugin(host.bb);
  return host.harness;
};

describe("bounded selected-host history routing", () => {
  it("rejects malformed inputs and arbitrary public fields", () => {
    for (const input of [
      { generation: 0, hostId: "" },
      { generation: 0, hostId: "../host" },
      { generation: 0, hostId: "h".repeat(129) },
      { generation: -1, hostId: "host_a" },
      { generation: 1.5, hostId: "host_a" },
      { generation: 1_000_000_001, hostId: "host_a" },
      { filename: "/secret", generation: 0, hostId: "host_a" },
    ]) {
      expect(historyRequestSchema.safeParse(input).success).toBe(false);
    }
    expect(historyReadinessSchema.safeParse({ ...readiness, raw: "credential" }).success).toBe(
      false,
    );
    expect(
      historyReadinessSchema.safeParse({ ...readiness, reason: "ok", state: "available" }).success,
    ).toBe(false);
  });
  it("requires selection and excludes foreign/offline hosts before a host call", async () => {
    const harness = await setup();
    expect(
      await harness.behavior.callRpc("historyReadiness", { generation: 0, hostId: "host_a" }),
    ).toMatchObject({ reason: "no-selection" });
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    expect(
      await harness.behavior.callRpc("historyReadiness", {
        generation: selection.generation,
        hostId: "host_b",
      }),
    ).toMatchObject({ reason: "foreign-host" });
    harness.inspection.sdk.stub(
      "hosts.get",
      fixtureReply(({ hostId }: { hostId: string }) =>
        makeHostResponse({ id: hostId, status: "disconnected" }),
      ),
    );
    expect(
      await harness.behavior.callRpc("historyReadiness", {
        generation: selection.generation,
        hostId: "host_a",
      }),
    ).toMatchObject({ reason: "host-offline" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("routes only to the selected host and returns a small scalar result", async () => {
    const harness = await setup(
      fixtureReply(({ hostId, method }) => {
        expect(hostId).toBe("host_a");
        expect(method).toBe("historyReadiness");
        return readiness;
      }),
    );
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const result = await harness.behavior.callRpc("historyReadiness", {
      generation: selection.generation,
      hostId: "host_a",
    });
    expect(result).toEqual(readiness);
    expect(JSON.stringify(result).length).toBeLessThan(512);
    await harness.lifecycle.dispose();
  });
  it("aborts and excludes an old host result after a generation change", async () => {
    let finish!: (result: unknown) => void;
    let started!: () => void;
    const delayed = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const harness = await setup(async () => {
      started();
      return delayed;
    });
    const a = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const pending = harness.behavior.callRpc("historyReadiness", {
      generation: a.generation,
      hostId: "host_a",
    });
    await entered;
    await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    finish(readiness);
    expect(await pending).toMatchObject({ reason: "selection-changed" });
    expect(harness.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
    await harness.lifecycle.dispose();
  });
  it("does not return a host result after disposal", async () => {
    let finish!: () => void;
    let started!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const harness = await setup(async () => {
      started();
      await delayed;
      return readiness;
    });
    const a = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const pending = harness.behavior.callRpc("historyReadiness", {
      generation: a.generation,
      hostId: "host_a",
    });
    await entered;
    await harness.lifecycle.dispose();
    finish();
    expect(await pending).toMatchObject({ reason: "selection-changed" });
    expect(harness.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
  });
  it("cannot return a raw body, error or credential from a failed host", async () => {
    const secret = "private-error-and-credential";
    const harness = await setup(() => Promise.reject(new Error(secret)));
    const a = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const result = await harness.behavior.callRpc("historyReadiness", {
      generation: a.generation,
      hostId: "host_a",
    });
    expect(result).toMatchObject({ reason: "unsupported" });
    expect(JSON.stringify(result) + JSON.stringify(harness.logEntries)).not.toContain(secret);
    await harness.lifecycle.dispose();
  });
  it("rechecks enrollment and connection after receiving readiness", async () => {
    const harness = await setup(
      fixtureReply(() => {
        harness.inspection.sdk.stub(
          "hosts.get",
          fixtureReply(({ hostId }: { hostId: string }) =>
            makeHostResponse({ id: hostId, status: "disconnected" }),
          ),
        );
        return readiness;
      }),
    );
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    expect(
      await harness.behavior.callRpc("historyReadiness", {
        generation: selected.generation,
        hostId: "host_a",
      }),
    ).toMatchObject({ reason: "host-offline" });
    await harness.lifecycle.dispose();
  });
  it("enforces malformed-input rejection through the registered RPC boundary", async () => {
    const harness = await setup();
    await [
      { generation: 0, hostId: "../host" },
      { generation: -1, hostId: "host_a" },
      { generation: 0, hostId: "host_a", source: "/private" },
    ].reduce(async (previous, input) => {
      await previous;
      await expect(harness.behavior.callRpc("historyReadiness", input)).rejects.toThrow();
    }, Promise.resolve());
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    await harness.lifecycle.dispose();
  });
  it("routes explicit controls with strict selected-host guards and excludes late results", async () => {
    let finish!: (value: unknown) => void;
    let start!: () => void;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      start = resolve;
    });
    const harness = await setup(async ({ hostId, method }) => {
      expect(hostId).toBe("host_a");
      expect(method).toBe("collectorControl");
      start();
      return delayed;
    });
    await ["install", "repair", "pause", "resume"].reduce(async (previous, action) => {
      await previous;
      expect(
        await harness.behavior.callRpc("collectorControl", {
          action,
          generation: 0,
          hostId: "host_a",
        }),
      ).toMatchObject({ reason: "no-selection" });
    }, Promise.resolve());
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    expect(
      await harness.behavior.callRpc("collectorControl", {
        action: "install",
        generation: selected.generation,
        hostId: "host_b",
      }),
    ).toMatchObject({ reason: "foreign-host" });
    await expect(
      harness.behavior.callRpc("collectorControl", {
        action: "delete",
        filename: "/secret",
        generation: selected.generation,
        hostId: "host_a",
      }),
    ).rejects.toThrow();
    const pending = harness.behavior.callRpc("collectorControl", {
      action: "install",
      generation: selected.generation,
      hostId: "host_a",
    });
    await entered;
    await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    finish(readiness);
    expect(await pending).toMatchObject({ reason: "selection-changed" });
    expect(harness.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
    await harness.lifecycle.dispose();
  });
  it("does not dispatch queued controls after cancellation or disposal during enrollment", async () => {
    const harness = await setup();
    const selected = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    let finish!: () => void;
    let start!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      start = resolve;
    });
    harness.inspection.sdk.stub("hosts.get", async () => {
      start();
      await delayed;
      return makeHostResponse({ id: "host_a" });
    });
    const pending = harness.behavior.callRpc("collectorControl", {
      action: "repair",
      generation: selected.generation,
      hostId: "host_a",
    });
    await entered;
    await harness.lifecycle.dispose();
    finish();
    expect(await pending).toMatchObject({ reason: "selection-changed" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  });
});
