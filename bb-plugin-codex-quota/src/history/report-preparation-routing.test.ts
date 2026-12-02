import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../plugin/server.js";
import { initializeHistory } from "./storage/history-projection.js";
import {
  initializeIdentityStorage,
  acceptIdentityBatch,
  reconcileIdentity,
  identityView,
} from "./identity/identity-storage.js";
import { openHistoryDatabase } from "./storage/history-storage.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import type { Preparation } from "./report-preparation-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
const { join } = nodePath;

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const hostById = fixtureReply(({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId }));

const roots: string[] = [];
afterEach(async () => {
  await roots.splice(0).reduce(async (previous, root) => {
    await previous;
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
it("settles a large catalog over bounded RPC batches without management, account or transcript calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbp143-routing-"));
  roots.push(root);
  const usage = requireFixtureValue(await openHistoryDatabase(join(root, "usage.sqlite")));
  initializeHistory(usage, "2026-10-01T00:00:00Z");
  initializeIdentityStorage(usage);
  let hardUnknown = false;
  const threads = Array.from({ length: 685 }, (_, n) =>
    makeThreadResponse({ environmentId: "env_a", id: `thr_${n}`, providerId: "pi" }),
  );
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: fixtureReply(({ method, input }) => {
      expect(method).toBe("reportPreparation");
      const batch = (
        input as {
          identities: Parameters<typeof acceptIdentityBatch>[1];
        }
      ).identities;
      if (!hardUnknown) {
        acceptIdentityBatch(usage, batch);
        reconcileIdentity(usage, new AbortController().signal);
      }
      const attribution = identityView(usage);
      if (hardUnknown) {
        attribution.discovery = "unknown";
      } else if (batch.total === null) {
        attribution.discovery = "partial";
      }
      return {
        attribution,
        ingestionPending: false,
        progress: "host",
        state: "available",
      };
    }),
    pluginId: "codex-quota",
    sdk: {
      environments: { list: () => Promise.resolve([{ hostId: "host_a", id: "env_a" }]) },
      hosts: {
        get: hostById,
      },
      threads: {
        events: { list: () => Promise.resolve([]) },
        list: fixtureReply(
          ({
            archived,
            offset = 0,
            limit = 50,
          }: { archived?: boolean; offset?: number; limit?: number } = {}) =>
            archived ? [] : threads.slice(offset, offset + limit),
        ),
      },
    },
  });
  const discovery = requireFixtureValue(await openHistoryDatabase(":memory:"));
  bb.onDispose(() => {
    discovery.close();
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000000);
  try {
    plugin({
      ...bb,
      storage: {
        ...bb.storage,
        database: () =>
          ({
            exec: discovery.exec,
            prepare: discovery.prepare,
            transaction: (work: () => unknown) => () => discovery.transaction(work),
          }) as ReturnType<typeof bb.storage.database>,
      },
    });
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    let calls = 0;
    let previousProgress = "";
    async function readPreparation(): Promise<Preparation> {
      clock.mockReturnValue(1_000_000 + calls * 10_000);
      const before = harness.inspection.sdk.calls.length;
      const result = (await harness.behavior.callRpc("reportPreparation", {
        generation: selection.generation,
        hostId: "host_a",
        refresh: (calls += 1) - 1 === 0,
      })) as Preparation;
      const metadata = harness.inspection.sdk.calls
        .slice(before)
        .filter((call) => call.path !== "hosts.get");
      expect(metadata.length).toBeLessThanOrEqual(4);
      if (result.state === "pending") {
        expect(result.progress).not.toBe(previousProgress);
        previousProgress = result.progress;
      }
      return result.state === "pending" && calls < 512 ? readPreparation() : result;
    }
    const result = await readPreparation();
    expect(result.state).toBe("settled");
    expect(calls).toBeGreaterThan(158);
    expect(identityView(usage).discovery).toBe("complete");
    expect(
      harness.experimental_hostRpcCalls.every((call) => call.method === "reportPreparation"),
    ).toBe(true);
    expect(
      harness.inspection.sdk.calls.every((call) =>
        ["hosts.get", "environments.list", "threads.list", "threads.events.list"].includes(
          call.path,
        ),
      ),
    ).toBe(true);
    hardUnknown = true;
    expect(
      await harness.behavior.callRpc("reportPreparation", {
        generation: selection.generation,
        hostId: "host_a",
        refresh: false,
      }),
    ).toMatchObject({ reason: "identity-unavailable", state: "unavailable" });
    hardUnknown = false;
    clock.mockReturnValue(1000000 + calls * 10000 + 60000);
    expect(
      await harness.behavior.callRpc("reportPreparation", {
        generation: selection.generation,
        hostId: "host_a",
        refresh: true,
      }),
    ).toMatchObject({ state: "pending" });
    await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    const dispatched = harness.experimental_hostRpcCalls.length;
    expect(
      await harness.behavior.callRpc("reportPreparation", {
        generation: selection.generation,
        hostId: "host_a",
        refresh: false,
      }),
    ).toMatchObject({ state: "unavailable" });
    expect(harness.experimental_hostRpcCalls.length).toBe(dispatched);
  } finally {
    await harness.lifecycle.dispose();
    clock.mockRestore();
    usage.close();
  }
});
it("does not deliver a late metadata page after the selected host changes", async () => {
  let finish!: (value: unknown[]) => void;
  const { promise: entered, resolve: started } = Promise.withResolvers<void>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "codex-quota",
    sdk: {
      environments: {
        list: () => {
          started();
          const gate = Promise.withResolvers<unknown[]>();
          finish = gate.resolve;
          return gate.promise;
        },
      },
      hosts: {
        get: hostById,
      },
    },
  });
  try {
    plugin(bb);
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    const held = harness.behavior.callRpc("reportPreparation", {
      generation: selection.generation,
      hostId: "host_a",
      refresh: true,
    });
    await entered;
    await harness.behavior.callRpc("selectHost", { hostId: "host_b" });
    expect(await held).toMatchObject({ reason: "selection-changed", state: "unavailable" });
    finish([]);
    await setImmediate();
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  } finally {
    await harness.lifecycle.dispose();
  }
});
it("stops an unexpected metadata failure without dispatching host or management work", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "codex-quota",
    sdk: {
      environments: {
        list: () => Promise.reject(new Error("Unexpected metadata")),
      },
      hosts: {
        get: hostById,
      },
    },
  });
  try {
    plugin(bb);
    const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
      generation: number;
    };
    expect(
      await harness.behavior.callRpc("reportPreparation", {
        generation: selection.generation,
        hostId: "host_a",
        refresh: true,
      }),
    ).toMatchObject({ reason: "discovery-unavailable", state: "unavailable" });
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    expect(harness.logEntries).toMatchObject([
      { level: "warn", message: "Identity discovery unavailable" },
    ]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
it.each([
  [true, "pending"],
  [false, "settled"],
  [undefined, "unavailable"],
  ["false", "unavailable"],
] as const)(
  "includes ingestion backlog in settlement and rejects incompatible status: %s",
  async (ingestionPending, expected) => {
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: fixtureReply(() => ({
        attribution: {
          backlog: false,
          discovery: "complete",
          grades: [],
          threads: [],
          truncated: false,
        },
        progress: "same-host",
        state: "available",
        ...(ingestionPending === undefined ? {} : { ingestionPending }),
      })),
      pluginId: "codex-quota",
      sdk: {
        environments: { list: () => Promise.resolve([]) },
        hosts: {
          get: hostById,
        },
        threads: { events: { list: () => Promise.resolve([]) }, list: () => Promise.resolve([]) },
      },
    });
    try {
      plugin(bb);
      const selection = (await harness.behavior.callRpc("selectHost", { hostId: "host_a" })) as {
        generation: number;
      };
      let result: Preparation | undefined;
      async function readPreparation(batch: number): Promise<void> {
        if (batch >= 10) {
          return;
        }
        result = (await harness.behavior.callRpc("reportPreparation", {
          generation: selection.generation,
          hostId: "host_a",
          refresh: batch === 0,
        })) as Preparation;
        if (result.state !== "pending") {
          return;
        }
        await readPreparation(batch + 1);
      }
      await readPreparation(0);
      expect(result?.state).toBe(expected);
      if (expected === "unavailable") {
        expect(result).toMatchObject({ reason: "unsupported" });
      }
      expect(harness.experimental_hostRpcCalls.every((c) => c.method === "reportPreparation")).toBe(
        true,
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  },
);
