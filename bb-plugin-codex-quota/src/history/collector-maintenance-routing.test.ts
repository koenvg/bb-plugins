import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../plugin/server.js";
import { openHistoryDatabase } from "./storage/history-storage.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createCollectorMaintenance } from "./collector-maintenance-routing.js";
import { createMachineCoordinator } from "../machines/machines-server.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { resolveSyncFixture } from "../machines/machines.test-support.js";

const hostById = (input: { hostId: string }) =>
  resolveSyncFixture(() => makeHostResponse({ id: input.hostId }));

const readiness = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
} as const;
const fixture = async function fixture(
  call: (args: {
    hostId: string;
    method: string;
    input: unknown;
    signal?: AbortSignal;
  }) => Promise<unknown> = () => Promise.resolve(readiness),
) {
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: call,
    pluginId: "codex-quota",
    sdk: {
      environments: { list: () => Promise.resolve([]) },
      hosts: { get: hostById },
      threads: { list: () => Promise.resolve([]) },
    },
  });
  const database = requireFixtureValue(await openHistoryDatabase(":memory:"));
  const local = {
    ...bb,
    storage: {
      ...bb.storage,
      database: () => ({
        exec: database.exec,
        prepare: database.prepare,
        transaction: (work: () => unknown) => () => database.transaction(work),
      }),
    },
  } as unknown as BbPluginApi;
  bb.onDispose(() => {
    database.close();
  });
  await plugin(local);
  return Object.assign(harness, { identityDatabase: database });
};
it.each([null, "host_other", "host_target"])(
  "maintains an exact host with selection %s unchanged",
  async (selected) => {
    const h = await fixture();
    if (selected) {
      await h.behavior.callRpc("selectHost", { hostId: selected });
    }
    const before = await h.behavior.callRpc("selection", null);
    expect(
      await h.behavior.callRpc("collectorMaintenance", {
        hostId: "host_target",
        operation: "readiness",
      }),
    ).toEqual({ kind: "checked", readiness });
    expect(await h.behavior.callRpc("selection", null)).toEqual(before);
    expect(h.experimental_hostRpcCalls.map(({ hostId, method }) => ({ hostId, method }))).toEqual([
      { hostId: "host_target", method: "historyReadiness" },
    ]);
    expect(h.experimental_hostRpcCalls[0]?.input).toEqual({
      identities: { generation: 1, hostId: "host_target", offset: 0, rows: [], total: null },
    });
    expect(JSON.stringify(h.inspection.sdk.calls)).not.toContain('"hosts.list"');
    await h.lifecycle.dispose();
  },
);
it("does not cancel maintenance when dashboard selection changes", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const h = await fixture(async () => {
    entered();
    await held;
    return { kind: "refused", readiness, reason: "collector-missing" };
  });
  const pending = h.behavior.callRpc("collectorMaintenance", {
    hostId: "host_target",
    operation: "repair-existing",
  });
  await started;
  const selection = await h.behavior.callRpc("selectHost", { hostId: "host_other" });
  release();
  expect(await pending).toEqual({ kind: "refused", readiness, reason: "collector-missing" });
  expect(await h.behavior.callRpc("selection", null)).toEqual(selection);
  expect(
    h.experimental_hostRpcCalls.map(({ hostId, method, input }) => ({ hostId, input, method })),
  ).toEqual([
    {
      hostId: "host_target",
      input: { operation: "repair-existing" },
      method: "collectorMaintenance",
    },
  ]);
  await h.lifecycle.dispose();
});
it.each(["mismatch", "ephemeral", "inactive", "offline", "throws"])(
  "refuses unauthorized/offline %s targets before host dispatch",
  async (state) => {
    const h = await fixture();
    h.inspection.sdk.stub("hosts.get", () =>
      resolveSyncFixture(() => {
        if (state === "throws") {
          throw new Error("private-sentinel");
        }
        const host = makeHostResponse({
          id: state === "mismatch" ? "host_wrong" : "host_target",
          status: state === "offline" ? "disconnected" : "connected",
        });
        return {
          ...host,
          ...(state === "ephemeral" ? { type: "ephemeral" } : {}),
          ...(state === "inactive" ? { lifecycle: { phase: "deleted" } } : {}),
        };
      }),
    );
    expect(
      await h.behavior.callRpc("collectorMaintenance", {
        hostId: "host_target",
        operation: "repair-existing",
      }),
    ).toEqual({
      hostWork: "not-started",
      kind: "unavailable",
      reason: state === "offline" ? "host-offline" : "host-unapproved",
    });
    expect(h.experimental_hostRpcCalls).toHaveLength(0);
    await h.lifecycle.dispose();
  },
);
it.each([
  { hostId: "../bad", operation: "readiness" },
  { hostId: "host_a", operation: "install" },
  { approved: true, hostId: "host_a", operation: "repair-existing" },
  { generation: 0, hostId: "host_a", operation: "readiness" },
  { hostId: "host_a", operation: "readiness", path: "/secret" },
])("rejects hostile input %j", async (input) => {
  const h = await fixture();
  await expect(h.behavior.callRpc("collectorMaintenance", input)).rejects.toThrow();
  expect(h.experimental_hostRpcCalls).toHaveLength(0);
  await h.lifecycle.dispose();
});
it.each([
  null,
  { kind: "checked", readiness },
  { kind: "repaired", preserved: { enabled: true }, readiness },
  { kind: "refused", raw: "private-sentinel", readiness, reason: "collector-missing" },
])("hides hostile repair results %j", async (output) => {
  const h = await fixture(() => Promise.resolve(output));
  expect(
    await h.behavior.callRpc("collectorMaintenance", {
      hostId: "host_a",
      operation: "repair-existing",
    }),
  ).toEqual({ hostWork: "may-have-run", kind: "unavailable", reason: "unsupported" });
  await h.lifecycle.dispose();
});
it.each(["revoked", "offline"])("suppresses a late result after %s target loss", async (state) => {
  const h = await fixture(() =>
    resolveSyncFixture(() => {
      h.inspection.sdk.stub("hosts.get", () =>
        resolveSyncFixture(() => {
          if (state === "revoked") {
            throw new Error("private-sentinel");
          }
          return makeHostResponse({ id: "host_a", status: "disconnected" });
        }),
      );
      return { kind: "refused", readiness, reason: "collector-missing" };
    }),
  );
  expect(
    await h.behavior.callRpc("collectorMaintenance", {
      hostId: "host_a",
      operation: "repair-existing",
    }),
  ).toEqual({
    hostWork: "may-have-run",
    kind: "unavailable",
    reason: state === "revoked" ? "host-unapproved" : "host-offline",
  });
  await h.lifecycle.dispose();
});
it("disposal settles an uncooperative host call and suppresses late publication", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const h = await fixture(async () => {
    entered();
    await held;
    return readiness;
  });
  const pending = h.behavior.callRpc("collectorMaintenance", {
    hostId: "host_a",
    operation: "readiness",
  });
  await started;
  await h.lifecycle.dispose();
  try {
    expect(await pending).toEqual({
      hostWork: "may-have-run",
      kind: "unavailable",
      reason: "canceled",
    });
    expect(h.experimental_hostRpcCalls[0]?.signal?.aborted).toBe(true);
  } finally {
    release();
  }
});

it.each(["revoked", "offline", "canceled"])(
  "rechecks %s after pending identity discovery, before host dispatch",
  async (state) => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const h = await fixture();
    h.inspection.sdk.stub("threads.list", async () => {
      entered();
      await held;
      return [];
    });
    const before = await h.behavior.callRpc("selection", null);
    const pending = h.behavior.callRpc("collectorMaintenance", {
      hostId: "host_target",
      operation: "readiness",
    });
    await started;
    if (state === "canceled") {
      await h.lifecycle.dispose();
    } else {
      h.inspection.sdk.stub("hosts.get", () =>
        resolveSyncFixture(() =>
          makeHostResponse({
            id: state === "revoked" ? "wrong" : "host_target",
            status: state === "offline" ? "disconnected" : "connected",
          }),
        ),
      );
    }
    release();
    expect(await pending).toEqual({
      hostWork: "not-started",
      kind: "unavailable",
      reason:
        state === "revoked" ? "host-unapproved" : state === "offline" ? "host-offline" : "canceled",
    });
    expect(h.experimental_hostRpcCalls).toHaveLength(0);
    if (state !== "canceled") {
      expect(await h.behavior.callRpc("selection", null)).toEqual(before);
    }
    await h.lifecycle.dispose();
  },
);

it.each(["readiness", "repair-existing"])(
  "invalidates only the target before and finally for %s",
  async (operation) => {
    const { bb, harness: h } = createFakePluginHost({
      experimental_callHostRpc: async () => {
        expect(await bb.storage.kv.get("machine-summary-v1/host_a/fixture")).toBeUndefined();
        expect(await bb.storage.kv.get("machine-summary-v1/host_b/fixture")).toEqual({
          kept: true,
        });
        await bb.storage.kv.set("machine-summary-v1/host_a/late", { stale: true });
        return operation === "readiness"
          ? readiness
          : { kind: "refused", readiness, reason: "collector-missing" };
      },
      pluginId: "codex-quota",
      sdk: {
        hosts: { get: hostById },
      },
    });
    await bb.storage.kv.set("machine-summary-v1/host_a/fixture", { stale: true });
    await bb.storage.kv.set("machine-summary-v1/host_b/fixture", { kept: true });
    await plugin(bb);
    expect(
      await h.behavior.callRpc("collectorMaintenance", { hostId: "host_a", operation }),
    ).toEqual(
      operation === "readiness"
        ? { kind: "checked", readiness }
        : { kind: "refused", readiness, reason: "collector-missing" },
    );
    expect(await bb.storage.kv.list("machine-summary-v1/host_a/")).toEqual([]);
    expect(await bb.storage.kv.get("machine-summary-v1/host_b/fixture")).toEqual({ kept: true });
    await h.lifecycle.dispose();
  },
);

it.each(
  ["revoked", "offline"].flatMap((state) =>
    ["checked", "unchanged", "repaired", "refused"].map((kind) => ({ kind, state })),
  ),
)("suppresses $kind after $state during final cache invalidation", async ({ state, kind }) => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const preserved = { enabled: false, firstObservedAt: "2026-10-01T00:00:00.000Z", pauseCount: 1 };
  const compatible = {
    collection: {
      ...preserved,
      backlog: false,
      conflictingEntries: 0,
      invalidRecords: 0,
      truncated: false,
      unconfirmedEvents: 0,
      workspaces: [],
    },
    collector: "compatible-v1",
    reason: "ok",
    state: "available",
    storage: "compatible",
    writer: "unconfirmed",
  };
  const operation = kind === "checked" ? "readiness" : "repair-existing";
  const { bb, harness: h } = createFakePluginHost({
    experimental_callHostRpc: async () => {
      expect(await bb.storage.kv.list("machine-summary-v1/host_a/")).toEqual([]);
      await bb.storage.kv.set("machine-summary-v1/host_a/late", { stale: true });
      if (kind === "checked") {
        return readiness;
      }
      if (kind === "refused") {
        return { kind, readiness, reason: "collector-missing" };
      }
      return kind === "unchanged"
        ? { kind, readiness: compatible, reason: "collector-compatible" }
        : { kind, preserved, readiness: compatible };
    },
    pluginId: "codex-quota",
    sdk: {
      environments: { list: () => Promise.resolve([]) },
      hosts: { get: hostById },
      threads: { list: () => Promise.resolve([]) },
    },
  });
  let invalidations = 0;
  await bb.storage.kv.set("machine-summary-v1/host_a/initial", { stale: true });
  await bb.storage.kv.set("machine-summary-v1/host_b/retained", { kept: true });
  await plugin({
    ...bb,
    storage: {
      ...bb.storage,
      kv: {
        ...bb.storage.kv,
        list: async (prefix?: string) => {
          if (prefix === "machine-summary-v1/host_a/" && (invalidations += 1) === 2) {
            entered();
            await held;
          }
          return bb.storage.kv.list(prefix);
        },
      },
    },
  });
  const pending = h.behavior.callRpc("collectorMaintenance", { hostId: "host_a", operation });
  await started;
  h.inspection.sdk.stub("hosts.get", () =>
    resolveSyncFixture(() =>
      makeHostResponse({
        id: state === "revoked" ? "host_wrong" : "host_a",
        status: state === "offline" ? "disconnected" : "connected",
      }),
    ),
  );
  release();
  try {
    expect(await pending).toEqual({
      hostWork: "may-have-run",
      kind: "unavailable",
      reason: state === "revoked" ? "host-unapproved" : "host-offline",
    });
    expect(invalidations).toBe(2);
    expect(h.experimental_hostRpcCalls.map(({ hostId, method }) => ({ hostId, method }))).toEqual([
      {
        hostId: "host_a",
        method: operation === "readiness" ? "historyReadiness" : "collectorMaintenance",
      },
    ]);
    expect(await bb.storage.kv.list("machine-summary-v1/host_a/")).toEqual([]);
    expect(await bb.storage.kv.get("machine-summary-v1/host_b/retained")).toEqual({ kept: true });
  } finally {
    await h.lifecycle.dispose();
  }
});

it("does not dispatch repair when canceled in the awaited guard continuation gap", async () => {
  const controller = new AbortController();
  let checks = 0;
  let repairCalls = 0;
  const maintenance = createCollectorMaintenance({
    get: (hostId) =>
      resolveSyncFixture(() => {
        if ((checks += 1) === 2) {
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort())));
        }
        return makeHostResponse({ id: hostId });
      }),
    mutate: (_hostId, work) => work(),
    readiness: () => Promise.resolve(readiness),
    repair: () =>
      resolveSyncFixture(() => {
        repairCalls += 1;
        return { kind: "refused", readiness, reason: "collector-missing" };
      }),
  });
  try {
    expect(
      await maintenance.run({ hostId: "host_a", operation: "repair-existing" }, controller.signal),
    ).toEqual({ hostWork: "may-have-run", kind: "unavailable", reason: "canceled" });
    expect(checks).toBe(2);
    expect(repairCalls).toBe(0);
  } finally {
    maintenance.dispose();
  }
});

it("delivers and acknowledges public identity metadata through maintenance readiness", async () => {
  const view = {
    ...readiness,
    attribution: {
      backlog: false,
      discovery: "complete",
      grades: [],
      threads: [],
      truncated: false,
    },
  };
  const h = await fixture(() => Promise.resolve(view));
  h.inspection.sdk.stub("environments.list", () =>
    Promise.resolve([{ hostId: "host_target", id: "env_owned" }]),
  );
  h.inspection.sdk.stub("threads.list", (args: { archived?: boolean }) =>
    resolveSyncFixture(() =>
      args.archived
        ? []
        : [
            makeThreadResponse({
              environmentId: "env_owned",
              id: "thr_owned",
              providerId: "pi",
              title: "Synthetic thread",
            }),
          ],
    ),
  );
  h.inspection.sdk.stub("threads.events.list", () =>
    Promise.resolve([
      {
        createdAt: 1,
        data: { providerThreadId: "provider-owned" },
        id: "identity-owned",
        scope: { kind: "thread" },
        seq: 1,
        threadId: "thr_owned",
        type: "thread/identity",
      },
    ]),
  );
  let delivered: unknown;
  const readUntilDelivered = async function readUntilDelivered(remaining: number): Promise<void> {
    if (remaining === 0) {
      return;
    }
    expect(
      await h.behavior.callRpc("collectorMaintenance", {
        hostId: "host_target",
        operation: "readiness",
      }),
    ).toEqual({ kind: "checked", readiness: view });
    const input = h.experimental_hostRpcCalls.at(-1)?.input as {
      identities?: { total: number | null; rows: unknown[] };
    };
    if (input.identities?.total === 2 && input.identities.rows.length === 2) {
      delivered = input;
      return;
    }
    await readUntilDelivered(remaining - 1);
  };
  await readUntilDelivered(40);
  expect(delivered).toEqual({
    identities: {
      generation: 1,
      hostId: "host_target",
      offset: 0,
      rows: [
        {
          providerIdentity: null,
          state: "available",
          threadId: "thr_owned",
          title: "Synthetic thread",
        },
        {
          providerIdentity: "provider-owned",
          state: "available",
          threadId: "thr_owned",
          title: "Synthetic thread",
        },
      ],
      total: 2,
    },
  });
  expect(
    h.identityDatabase
      .prepare("SELECT host_id,offset,total FROM discovery_receipts WHERE host_id='host_target'")
      .get(),
  ).toEqual({ host_id: "host_target", offset: 2, total: 2 });
  expect(await h.behavior.callRpc("selection", null)).toEqual({ generation: 0, hostId: null });
  await h.lifecycle.dispose();
});

const unexpected = (): Promise<never> => {
  return Promise.reject(new Error("Unrelated operation"));
};

it.each(["throw", "cancel"])(
  "invalidates the target finally after %s and late host work",
  async (mode) => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { bb, harness: h } = createFakePluginHost({ pluginId: "codex-quota" });
    const machines = createMachineCoordinator({
      get: () => Promise.resolve(null),
      list: () => Promise.resolve([]),
      observe: unexpected,
      prepare: unexpected,
      report: unexpected,
      storage: bb.storage.kv,
    });
    const maintenance = createCollectorMaintenance({
      get: (hostId) => resolveSyncFixture(() => makeHostResponse({ id: hostId })),
      mutate: (hostId, work) => machines.mutate(hostId, work),
      readiness: unexpected,
      repair: async () => {
        expect(await bb.storage.kv.list("machine-summary-v1/host_a/")).toEqual([]);
        entered();
        if (mode === "cancel") {
          await held;
        }
        await bb.storage.kv.set("machine-summary-v1/host_a/late", { stale: true });
        throw new Error("private-sentinel");
      },
    });
    await bb.storage.kv.set("machine-summary-v1/host_a/initial", { stale: true });
    await bb.storage.kv.set("machine-summary-v1/host_b/retained", { kept: true });
    const controller = new AbortController();
    const pending = maintenance.run(
      { hostId: "host_a", operation: "repair-existing" },
      controller.signal,
    );
    await started;
    if (mode === "cancel") {
      controller.abort();
    }
    try {
      expect(await pending).toEqual({
        hostWork: "may-have-run",
        kind: "unavailable",
        reason: mode === "cancel" ? "canceled" : "unsupported",
      });
    } finally {
      release();
    }
    await setImmediate();
    expect(await bb.storage.kv.list("machine-summary-v1/host_a/")).toEqual([]);
    expect(await bb.storage.kv.get("machine-summary-v1/host_b/retained")).toEqual({ kept: true });
    maintenance.dispose();
    machines.dispose();
    await h.lifecycle.dispose();
  },
);
