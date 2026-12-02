import { expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../../plugin/server.js";
import { importRequestSchema, importUnavailable } from "./import-contract.js";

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
};
const request = { command: { action: "start" as const }, generation: 1, hostId: "host-a" };
const setup = async function setup(call: (method: string, input: unknown) => Promise<unknown>) {
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ method, input }) => call(method, input),
    pluginId: "codex-quota",
    sdk: {
      hosts: {
        get: fixtureReply(({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId })),
      },
    },
  });
  await plugin(bb);
  await harness.behavior.callRpc("selectHost", { hostId: request.hostId });
  return harness;
};
it("strict browser contract rejects filenames and untrusted evidence", () => {
  expect(importRequestSchema.safeParse({ ...request, file: "/secret" }).success).toBe(false);
  expect(importRequestSchema.safeParse({ ...request, knownWorkspaces: ["/secret"] }).success).toBe(
    false,
  );
  expect(
    importRequestSchema.safeParse({
      ...request,
      command: {
        action: "configure",
        configuration: { bbRoot: "../escape", ordinaryRoots: [], workspaces: ["/work"] },
      },
    }).success,
  ).toBe(false);
});
it("rechecks host changes after queued metadata and never dispatches to an old host", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const harness = await setup(async (method) => {
    if (method !== "historyReadiness") {
      throw new Error("unexpected host dispatch");
    }
    entered();
    await held;
    return readiness;
  });
  const pending = harness.behavior.callRpc("historicalImport", request);
  await started;
  await harness.behavior.callRpc("selectHost", { hostId: "host-b" });
  release();
  expect(await pending).toMatchObject({ reason: "selection-changed" });
  expect(harness.experimental_hostRpcCalls.map((call) => call.method)).toEqual([
    "historyReadiness",
  ]);
  await harness.lifecycle.dispose();
});
it("status never requests scope metadata; configuration passes only selected-host paths", async () => {
  const harness = await setup(fixtureReply(() => importUnavailable("not-configured")));
  const list = vi.fn(() =>
    Promise.resolve([
      { hostId: "host-b", path: "/foreign" },
      { hostId: "host-a", path: "/known" },
    ]),
  );
  harness.inspection.sdk.stub("environments.list", list);
  await harness.behavior.callRpc("historicalImport", { ...request, command: { action: "status" } });
  expect(list).not.toHaveBeenCalled();
  expect(harness.experimental_hostRpcCalls.map((call) => call.method)).toEqual([
    "historicalImport",
  ]);
  await harness.behavior.callRpc("historicalImport", {
    ...request,
    command: {
      action: "configure",
      configuration: { bbRoot: "/source", ordinaryRoots: [], workspaces: ["/known"] },
    },
  });
  expect(harness.experimental_hostRpcCalls.at(-1)?.input).toMatchObject({
    knownWorkspaces: ["/known"],
  });
  await harness.lifecycle.dispose();
});
it("scans at most four full metadata pages in order and retains at most 50 local paths", async () => {
  const harness = await setup(() => Promise.resolve(importUnavailable("not-configured")));
  const pages: number[] = [];
  let scanning = false;
  const list = vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => {
    expect(scanning).toBe(false);
    expect(limit).toBe(50);
    scanning = true;
    pages.push(offset);
    await setImmediate();
    scanning = false;
    return Array.from({ length: 50 }, (_, index) => ({
      hostId: offset === 0 && index < 2 ? "host-b" : "host-a",
      path: `/workspace/${offset + index}`,
    }));
  });
  harness.inspection.sdk.stub("environments.list", list);
  try {
    await harness.behavior.callRpc("historicalImport", {
      ...request,
      command: {
        action: "configure",
        configuration: { bbRoot: "/source", ordinaryRoots: [], workspaces: ["/workspace/2"] },
      },
    });
    expect(pages).toEqual([0, 50, 100, 150]);
    expect(harness.experimental_hostRpcCalls).toHaveLength(1);
    expect(harness.experimental_hostRpcCalls[0]?.input).toMatchObject({
      knownWorkspaces: Array.from({ length: 50 }, (_, index) => `/workspace/${index + 2}`),
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});
it("suppresses committed old-host results without describing rollback", async () => {
  const harness = await setup(async () => {
    await harness.behavior.callRpc("selectHost", { hostId: "host-b" });
    return importUnavailable("not-configured");
  });
  expect(
    await harness.behavior.callRpc("historicalImport", {
      ...request,
      command: { action: "cancel" },
    }),
  ).toMatchObject({ reason: "selection-changed" });
  await harness.lifecycle.dispose();
});
