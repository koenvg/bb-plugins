import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createIdentityDiscovery } from "./identity-discovery.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "../storage/history-projection.js";
import { parseCompact } from "../collection/usage-record.js";
import {
  initializeIdentityStorage,
  acceptIdentityBatch,
  reconcileIdentity,
  identityView,
} from "./identity-storage.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};
const fixtures: { root: string; db: HistoryDatabase }[] = [];
afterEach(async () => {
  await fixtures.splice(0).reduce(async (previous, { root, db }) => {
    await previous;
    db.close();
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp19-discovery-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "discovery.sqlite")));
  fixtures.push({ db, root });
  return db;
};

it("resolves removed worktrees with bounded metadata reads and keeps unknown ownership non-exact", async () => {
  const db = await fixture();
  const usage = await fixture();
  initializeHistory(usage, "2026-10-01T00:00:00.000Z");
  initializeIdentityStorage(usage);
  for (const [n, provider] of ["active", "removed", "unknown", "shared"].entries()) {
    const record = requireFixtureValue(
      parseCompact(
        JSON.stringify({
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          capturedCost: null,
          claimedThreadId: null,
          eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          inputTokens: 1,
          model: "synthetic",
          occurredAt: "2026-10-01T00:00:00.000Z",
          outputTokens: 2,
          provenance: "observed",
          provider: "openai-codex",
          providerSessionKey: `${provider}.jsonl`,
          reasoningTokens: 0,
          sessionId: `pi-${n}`,
          totalTokens: 3,
          version: 1,
          workspace: "/original",
        }),
        false,
      ),
    );
    usage.transaction(() => projectCompactRecord(usage, record));
  }
  let now = 1;
  let resolved = false;
  let omitted = false;
  const active = [
    makeThreadResponse({ environmentId: "env_removed_active", id: "thr_active", providerId: "pi" }),
  ];
  const archived = Array.from({ length: 51 }, (_, n) =>
    makeThreadResponse({
      archivedAt: 1,
      environmentId: `env_removed_${n}`,
      id: `thr_removed_${n}`,
      providerId: "pi",
    }),
  );
  archived.splice(
    1,
    0,
    makeThreadResponse({
      archivedAt: 1,
      environmentId: "env_unknown",
      id: "thr_unknown",
      providerId: "pi",
      title: "Do not share unknown title",
    }),
  );
  archived.push(
    makeThreadResponse({
      archivedAt: 1,
      environmentId: "env_unknown",
      id: "thr_unknown_later",
      providerId: "pi",
    }),
  );
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: {
        get: fixtureReply((args: { environmentId: string }) => {
          if (args.environmentId === "env_unknown" && !resolved) {
            throw new Error("Not found");
          }
          return {
            hostId: args.environmentId === "env_unknown" ? "host_b" : "host_a",
            id: args.environmentId,
            lifecycle: { phase: "destroyed" },
          };
        }),
        list: () => Promise.resolve([{ hostId: "host_a", id: "env_active" }]),
      },
      threads: {
        events: {
          list: fixtureReply((args: { threadId: string }) => {
            let ids: string[] = [];
            if (args.threadId === "thr_unknown") {
              ids = ["unknown", "shared"];
            } else if (args.threadId === "thr_active") {
              ids = ["active", "shared"];
            } else if (args.threadId === "thr_removed_0") {
              ids = ["removed"];
            }
            return ids.map((providerThreadId, n) => ({
              data: { providerThreadId },
              seq: n + 1,
              threadId: args.threadId,
              type: "thread/identity",
            }));
          }),
        },
        list: fixtureReply(({ archived: isArchived = false, offset = 0, limit = 50 } = {}) =>
          (isArchived
            ? archived.filter((t) => !omitted || !t.id.startsWith("thr_unknown"))
            : active
          ).slice(offset, offset + limit),
        ),
      },
    },
  });
  const restart = () =>
    createIdentityDiscovery(
      host.bb.sdk,
      () => db,
      () => now,
    );
  let discovery = restart();
  const complete = async (remaining = 150): Promise<Awaited<ReturnType<typeof discovery.next>>> => {
    if (remaining === 0) {
      throw new Error("Discovery did not progress");
    }
    const before = host.harness.inspection.sdk.calls.length;
    const batch = await discovery.next("host_a", new AbortController().signal);
    expect(host.harness.inspection.sdk.calls.length - before).toBeLessThanOrEqual(4);
    if (batch.total !== null) {
      return batch;
    }
    // Restart while pending environment lookups remain.
    discovery = restart();
    return complete(remaining - 1);
  };
  const batch = await complete();
  expect(batch.rows.filter((r) => r.threadId === "thr_unknown")).toEqual([
    {
      ownershipUnknown: true,
      providerIdentity: null,
      state: "archived",
      threadId: "thr_unknown",
      title: null,
    },
    {
      ownershipUnknown: true,
      providerIdentity: "unknown",
      state: "archived",
      threadId: "thr_unknown",
      title: null,
    },
    {
      ownershipUnknown: true,
      providerIdentity: "shared",
      state: "archived",
      threadId: "thr_unknown",
      title: null,
    },
  ]);
  expect(
    db.prepare("SELECT * FROM discovery_ownership WHERE thread_id='thr_unknown'").get(),
  ).toMatchObject({ reason: "lookup-failed" });
  expect(host.harness.inspection.sdk.callsTo("environments.get")).toHaveLength(53);
  expect(
    host.harness.inspection.sdk.calls.every((c) =>
      ["environments.list", "environments.get", "threads.list", "threads.events.list"].includes(
        c.path,
      ),
    ),
  ).toBe(true);
  acceptIdentityBatch(usage, batch);
  reconcileIdentity(usage, new AbortController().signal);
  const view = identityView(usage);
  expect(view.threads).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ threadId: "thr_active", totalTokens: 3 }),
      expect.objectContaining({ state: "archived", threadId: "thr_removed_0", totalTokens: 3 }),
    ]),
  );
  expect(view.threads).toHaveLength(2);
  expect(view.grades.find((g) => g.grade === "workspace-only")?.totalTokens).toBe(6);
  expect(
    usage.prepare("SELECT thread_id FROM identity_usage WHERE provider_key='unknown.jsonl'").get(),
  ).toEqual({ thread_id: null });
  expect(
    usage.prepare("SELECT * FROM identity_metadata WHERE thread_id='thr_unknown'").all(),
  ).toEqual([]);
  discovery.delivered(batch);
  const receipt = await discovery.next("host_a", new AbortController().signal);
  expect(receipt.offset).toBe(batch.total);
  now = 60_001;
  const unchanged = await complete();
  expect(unchanged).toEqual(receipt);
  omitted = true;
  now = 120_001;
  const absent = await complete();
  // New delivery recipients must also receive the retained uncertainty.
  discovery.resetDelivery(absent);
  const retained = await discovery.next("host_a", new AbortController().signal);
  expect(retained.rows.filter((r) => r.threadId === "thr_unknown")).toEqual(
    batch.rows.filter((r) => r.threadId === "thr_unknown"),
  );
  omitted = false;
  resolved = true;
  now = 180_001;
  const changed = await complete();
  expect(changed.generation).toBeGreaterThan(batch.generation);
  acceptIdentityBatch(usage, changed);
  reconcileIdentity(usage, new AbortController().signal);
  expect(identityView(usage).threads.find((r) => r.threadId === "thr_active")?.totalTokens).toBe(6);
  await host.harness.lifecycle.dispose();
});
it("pages environments, active/archived Pi threads and every retained identity with durable bounded progress", async () => {
  const db = await fixture();
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const environments = Array.from({ length: 51 }, (_, n) => ({
    hostId: n === 50 ? "host_b" : "host_a",
    id: `env_${n}`,
  }));
  const active = Array.from({ length: 51 }, (_, n) =>
    makeThreadResponse({ environmentId: "env_0", id: `thr_${n}`, providerId: "pi" }),
  );
  const archived = [
    makeThreadResponse({
      archivedAt: 1,
      environmentId: "env_50",
      id: "thr_archived",
      providerId: "pi",
    }),
  ];
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: {
        list: fixtureReply((args = {}) => {
          calls.push({ args: { ...args }, method: "environments" });
          return environments.slice(Number(args.offset), Number(args.offset) + Number(args.limit));
        }),
      },
      threads: {
        events: {
          list: fixtureReply((args) => {
            calls.push({ args: { ...args }, method: "events" });
            const count = args.threadId === "thr_0" ? 51 : 1;
            return Array.from({ length: count }, (_, n) => ({
              createdAt: 1,
              data: { providerThreadId: `${args.threadId}-provider-${n}` },
              id: `e${n}`,
              scope: { kind: "thread" },
              seq: n + 1,
              threadId: args.threadId,
              type: "thread/identity",
            }))
              .filter((e) => e.seq > Number(args.afterSeq))
              .slice(0, Number(args.limit));
          }),
        },
        list: fixtureReply((args = {}) => {
          calls.push({ args: { ...args }, method: "threads" });
          const rows = args.archived ? archived : active;
          return rows.slice(Number(args.offset), Number(args.offset) + Number(args.limit));
        }),
      },
    },
  });
  let discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => 1,
  );
  let result = await discovery.next("host_a", new AbortController().signal);
  expect(result.total).toBeNull();
  expect(calls.length).toBeLessThanOrEqual(4);
  discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => 1,
  );
  const readUntilReady = async function readUntilReady(remaining: number): Promise<void> {
    if (remaining === 0 || result.total !== null) {
      return;
    }
    result = await discovery.next("host_a", new AbortController().signal);
    await readUntilReady(remaining - 1);
  };
  await readUntilReady(100);
  expect(result.total).toBe(152);
  expect(result.rows).toHaveLength(100);
  discovery.delivered(result);
  const rest = await discovery.next("host_a", new AbortController().signal);
  expect(rest.offset).toBe(100);
  expect(rest.rows).toHaveLength(52);
  expect(
    rest.rows.some((r) => r.providerIdentity === "thr_0-provider-50") ||
      result.rows.some((r) => r.providerIdentity === "thr_0-provider-50"),
  ).toBe(true);
  const before = calls.length;
  const b = await discovery.next("host_b", new AbortController().signal);
  expect(b.rows.some((r) => r.threadId === "thr_archived" && r.state === "archived")).toBe(true);
  expect(calls.length).toBe(before);
  expect(
    calls
      .filter((c) => c.method === "events")
      .every(
        (c) =>
          JSON.stringify(c.args.types) === '["thread/identity"]' &&
          c.args.order === "asc" &&
          c.args.limit === "50",
      ),
  ).toBe(true);
  expect(calls.filter((c) => c.method === "threads").some((c) => c.args.archived === true)).toBe(
    true,
  );
  await host.harness.lifecycle.dispose();
});
it("does not complete failed/invalid identity pages and checks cancellation after SDK await", async () => {
  const db = await fixture();
  let malformed = true;
  const controller = new AbortController();
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: { list: () => Promise.resolve([{ hostId: "host_a", id: "env_a" }]) },
      threads: {
        events: {
          list: fixtureReply(() => {
            if (!malformed) {
              controller.abort();
            }
            return [
              {
                data: { secret: "never persist" },
                seq: 1,
                threadId: "thr_a",
                type: "item/agentMessage/delta",
              },
            ];
          }),
        },
        list: fixtureReply((args = {}) =>
          args.archived
            ? []
            : [makeThreadResponse({ environmentId: "env_a", id: "thr_a", providerId: "pi" })],
        ),
      },
    },
  });
  const discovery = createIdentityDiscovery(host.bb.sdk, () => db);
  await expect(discovery.next("host_a", controller.signal)).rejects.toThrow(
    "Identity page unavailable",
  );
  expect(JSON.stringify(db.prepare("SELECT * FROM discovery_rows").all())).not.toContain("secret");
  malformed = false;
  await expect(discovery.next("host_a", controller.signal)).rejects.toThrow();
  await host.harness.lifecycle.dispose();
});
it.each(["lookup-failed", "no-host", "wrong-environment", "no-environment"])(
  "finishes discovery with explicit uncertainty for %s",
  async (reason) => {
    const db = await fixture();
    const host = createFakePluginHost({
      pluginId: "identity-test",
      sdk: {
        environments: {
          get: fixtureReply(() => {
            if (reason === "lookup-failed") {
              throw new Error("Unavailable");
            }
            return {
              hostId: reason === "no-host" ? null : "host_b",
              id: reason === "wrong-environment" ? "env_other" : "env_missing",
            };
          }),
          list: () => Promise.resolve([]),
        },
        threads: {
          events: {
            list: () =>
              Promise.resolve([
                {
                  data: { providerThreadId: "unknown" },
                  seq: 1,
                  threadId: "thr_unknown",
                  type: "thread/identity",
                },
              ]),
          },
          list: fixtureReply((args) =>
            args?.archived
              ? []
              : [
                  makeThreadResponse({
                    environmentId: reason === "no-environment" ? null : "env_missing",
                    id: "thr_unknown",
                    providerId: "pi",
                  }),
                ],
          ),
        },
      },
    });
    const discovery = createIdentityDiscovery(host.bb.sdk, () => db);
    let result = await discovery.next("host_a", new AbortController().signal);
    const readUntilReady = async function readUntilReady(remaining: number): Promise<void> {
      if (remaining === 0 || result.total !== null) {
        return;
      }
      result = await discovery.next("host_a", new AbortController().signal);
      await readUntilReady(remaining - 1);
    };
    await readUntilReady(10);
    expect(result.total).toBe(2);
    expect(result.rows.every((r) => r.ownershipUnknown && r.title === null)).toBe(true);
    expect(db.prepare("SELECT reason FROM discovery_ownership").get()).toEqual({
      reason: reason === "wrong-environment" ? "no-host" : reason,
    });
    await host.harness.lifecycle.dispose();
  },
);
it("does not turn canceled ownership lookup into durable uncertainty", async () => {
  const db = await fixture();
  const controller = new AbortController();
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: {
        get: fixtureReply(() => {
          controller.abort();
          return { hostId: "host_a", id: "env_missing" };
        }),
        list: () => Promise.resolve([]),
      },
      threads: {
        list: fixtureReply(() => [
          makeThreadResponse({ environmentId: "env_missing", id: "thr_a", providerId: "pi" }),
        ]),
      },
    },
  });
  const discovery = createIdentityDiscovery(host.bb.sdk, () => db);
  await expect(discovery.next("host_a", controller.signal)).rejects.toThrow();
  expect(db.prepare("SELECT reason FROM discovery_ownership").get()).toEqual({ reason: "pending" });
  expect(db.prepare("SELECT * FROM discovery_environments").all()).toEqual([]);
  await host.harness.lifecycle.dispose();
});
it("refreshes B despite an unfinished A delivery and resumes unchanged A after cache expiry", async () => {
  const db = await fixture();
  let now = 1;
  let conflict = false;
  let calls = 0;
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: {
        list: fixtureReply(() => {
          calls += 1;
          return [
            { hostId: "host_a", id: "env_a" },
            { hostId: "host_b", id: "env_b" },
          ];
        }),
      },
      threads: {
        events: {
          list: fixtureReply((args) => {
            calls += 1;
            const rows = Array.from({ length: args.threadId === "thr_a" ? 101 : 1 }, (_, n) => ({
              createdAt: 1,
              data: { providerThreadId: args.threadId === "thr_a" ? `a${n}` : "b0" },
              id: `e${n}`,
              scope: { kind: "thread" },
              seq: n + 1,
              threadId: args.threadId,
              type: "thread/identity",
            }));
            return rows.filter((r) => r.seq > Number(args.afterSeq)).slice(0, Number(args.limit));
          }),
        },
        list: fixtureReply((args = {}) => {
          calls += 1;
          return args.archived
            ? []
            : [
                makeThreadResponse({ environmentId: "env_a", id: "thr_a", providerId: "pi" }),
                makeThreadResponse({ environmentId: "env_b", id: "thr_b", providerId: "pi" }),
                ...(conflict
                  ? [
                      makeThreadResponse({
                        environmentId: "env_b",
                        id: "thr_conflict",
                        providerId: "pi",
                      }),
                    ]
                  : []),
              ];
        }),
      },
    },
  });
  const discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => now,
  );
  const complete = async (hostId: string) => {
    let result = await discovery.next(hostId, new AbortController().signal);
    const readUntilReady = async function readUntilReady(remaining: number): Promise<void> {
      if (remaining === 0 || result.total !== null) {
        return;
      }
      result = await discovery.next(hostId, new AbortController().signal);
      await readUntilReady(remaining - 1);
    };
    await readUntilReady(30);
    expect(result.total).not.toBeNull();
    return result;
  };
  const a = await complete("host_a");
  expect(a.rows).toHaveLength(100);
  expect(a.total).toBe(102);
  discovery.delivered(a);
  const b = await complete("host_b");
  discovery.delivered(b);
  const before = calls;
  conflict = true;
  now = 120_001;
  const changed = await complete("host_b");
  expect(calls).toBeGreaterThan(before);
  expect(changed.generation).toBeGreaterThan(b.generation);
  expect(
    changed.rows.some((r) => r.threadId === "thr_conflict" && r.providerIdentity === "b0"),
  ).toBe(true);
  discovery.delivered(changed);
  const rest = await complete("host_a");
  expect(rest.generation).toBe(a.generation);
  expect(rest.offset).toBe(100);
  expect(rest.rows).toHaveLength(2);
  discovery.delivered(rest);
  await host.harness.lifecycle.dispose();
});

it("bounds source rows even when the whole previous uncertainty catalog is now resolved", async () => {
  const db = await fixture();
  const host = createFakePluginHost({
    pluginId: "identity-test",
    sdk: {
      environments: { list: () => Promise.resolve([]) },
      threads: { list: () => Promise.resolve([]) },
    },
  });
  const discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => 1,
  );
  // Initialize the public module, then exercise recovery from durable carry state.
  await Array.from({ length: 5 }).reduce(async (previous) => {
    await previous;
    await discovery.next("host_a", new AbortController().signal);
  }, Promise.resolve());
  const state = JSON.parse(
    (db.prepare("SELECT value FROM discovery_state").get() as { value: string }).value,
  );
  state.generation = 2;
  state.phase = "uncertainty";
  db.transaction(() => {
    for (let n = 0; n < 1000; n += 1) {
      const id = `thr_${String(n).padStart(4, "0")}`;
      db.prepare(
        "INSERT INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (1,'',?,'unknown',NULL,'archived')",
      ).run(id);
      db.prepare("INSERT INTO discovery_threads VALUES (2,?,'host_a',NULL,'archived',1)").run(id);
    }
    db.prepare("UPDATE discovery_state SET value=?").run(JSON.stringify(state));
  });
  const first = await discovery.next("host_a", new AbortController().signal);
  expect(first.total).toBeNull();
  expect(
    JSON.parse((db.prepare("SELECT value FROM discovery_state").get() as { value: string }).value),
  ).toMatchObject({
    phase: "uncertainty",
    uncertaintyProvider: "unknown",
    uncertaintyThread: "thr_0199",
  });
  expect(db.prepare("SELECT count(*) AS n FROM discovery_rows WHERE generation=2").get()).toEqual({
    n: 0,
  });
  let result = first;
  const readUntilReady = async function readUntilReady(remaining: number): Promise<void> {
    if (remaining === 0 || result.total !== null) {
      return;
    }
    result = await discovery.next("host_a", new AbortController().signal);
    await readUntilReady(remaining - 1);
  };
  await readUntilReady(10);
  expect(result.total).toBe(0);
  await host.harness.lifecycle.dispose();
});

it.each(["pi", "codex"])(
  "bounds %s provider snapshots across eight completed refreshes and preserves active delivery",
  async (providerId) => {
    const db = await fixture();
    let now = 1;
    const host = createFakePluginHost({
      pluginId: "identity-test",
      sdk: {
        environments: { list: () => Promise.resolve([{ hostId: "host_a", id: "env_a" }]) },
        threads: {
          events: {
            list: () =>
              Promise.resolve([
                {
                  data: { providerThreadId: "source-A" },
                  seq: 1,
                  threadId: "thr_a",
                  type: "thread/identity",
                },
              ]),
          },
          list: fixtureReply((args = {}) =>
            args.archived
              ? []
              : [
                  makeThreadResponse({
                    environmentId: "env_a",
                    id: "thr_a",
                    providerId,
                    title: "Retained fixture",
                  }),
                ],
          ),
        },
      },
    });
    const discovery = createIdentityDiscovery(
      host.bb.sdk,
      () => db,
      () => now,
    );
    const { signal } = new AbortController();
    const complete = async () => {
      let batch = await discovery.next("host_a", signal);
      const readUntilReady = async function readUntilReady(remaining: number): Promise<void> {
        if (remaining === 0 || batch.total !== null) {
          return;
        }
        batch = await discovery.next("host_a", signal);
        await readUntilReady(remaining - 1);
      };
      await readUntilReady(20);
      expect(batch.total).toBe(2);
      return batch;
    };
    try {
      const first = await complete();
      const expected = [
        {
          providerIdentity: null,
          state: "available",
          threadId: "thr_a",
          title: "Retained fixture",
        },
        {
          providerIdentity: "source-A",
          state: "available",
          threadId: "thr_a",
          title: "Retained fixture",
          ...(providerId === "codex" ? { provider: "codex-native" } : {}),
        },
      ];
      expect(first).toEqual({
        generation: 1,
        hostId: "host_a",
        offset: 0,
        rows: expected,
        total: 2,
      });
      discovery.delivered(first);
      await Array.from({ length: 7 }, (_, index) => index + 2).reduce(
        async (previous, generation) => {
          await previous;
          now = (generation - 1) * 60_000 + 1;
          expect(await complete()).toEqual({
            generation: 1,
            hostId: "host_a",
            offset: 2,
            rows: [],
            total: 2,
          });
        },
        Promise.resolve(),
      );
      expect(db.prepare("SELECT host_id,generation FROM discovery_targets").all()).toEqual([
        { generation: 1, host_id: "host_a" },
      ]);
      const retained = db
        .prepare("SELECT DISTINCT generation FROM discovery_threads ORDER BY generation")
        .all();
      expect(retained).toEqual([{ generation: 1 }, { generation: 7 }, { generation: 8 }]);
      expect(
        db.prepare("SELECT DISTINCT generation FROM discovery_providers ORDER BY generation").all(),
      ).toEqual(retained);
      discovery.resetDelivery(first);
      expect(await discovery.next("host_a", signal, false)).toEqual({
        generation: 1,
        hostId: "host_a",
        offset: 0,
        rows: expected,
        total: 2,
      });
    } finally {
      await host.harness.lifecycle.dispose();
    }
  },
);
