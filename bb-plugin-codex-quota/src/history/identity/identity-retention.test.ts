import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createIdentityDiscovery } from "./identity-discovery.js";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory } from "../storage/history-projection.js";
import { initializeIdentityStorage, acceptIdentityBatch } from "./identity-storage.js";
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
  const root = await mkdtemp(join(tmpdir(), "bbp147-retention-"));
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "discovery.sqlite")));
  fixtures.push({ db, root });
  return db;
};

it.each([101, 501])(
  "bounds snapshots with %i identities while retaining receipts and resumed delivery",
  async (identities) => {
    const db = await fixture();
    let now = 1;
    let title = "Initial";
    const host = createFakePluginHost({
      pluginId: "identity-retention-test",
      sdk: {
        environments: {
          list: () =>
            Promise.resolve([
              { hostId: "host_a", id: "env_a" },
              { hostId: "host_b", id: "env_b" },
            ]),
        },
        threads: {
          events: {
            list: fixtureReply((args) =>
              Array.from({ length: args.threadId === "thr_a" ? identities : 1 }, (_, n) => ({
                data: { providerThreadId: `${args.threadId}_${n}` },
                seq: n + 1,
                threadId: args.threadId,
                type: "thread/identity",
              }))
                .filter((r) => r.seq > Number(args.afterSeq))
                .slice(0, Number(args.limit)),
            ),
          },
          list: fixtureReply((args = {}) =>
            args.archived
              ? []
              : [
                  makeThreadResponse({ environmentId: "env_a", id: "thr_a", providerId: "pi" }),
                  makeThreadResponse({
                    environmentId: "env_b",
                    id: "thr_b",
                    providerId: "pi",
                    title,
                  }),
                ],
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
    const complete = async (
      hostId: string,
      remaining = 100,
    ): Promise<Awaited<ReturnType<typeof discovery.next>>> => {
      if (remaining === 0) {
        throw new Error("Discovery did not complete");
      }
      const batch = await discovery.next(hostId, new AbortController().signal);
      if (batch.total !== null) {
        return batch;
      }
      discovery = restart();
      return complete(hostId, remaining - 1);
    };
    const a = await complete("host_a");
    discovery.delivered(a);
    const staleB = await complete("host_b");
    await Array.from({ length: 40 }).reduce(async (previous, _, n) => {
      await previous;
      now += 60_000;
      if (n >= 20) {
        title = `Changed ${n}`;
      }
      const b = await complete("host_b");
      discovery.delivered(b);
      if (n >= 20) {
        discovery.resetDelivery(staleB);
        discovery.delivered(staleB);
        const acknowledged = await complete("host_b");
        expect(acknowledged.offset).toBe(2);
        expect(acknowledged.rows).toEqual([]);
      }
      const resumed = await complete("host_a");
      expect(resumed.generation).toBe(a.generation);
      expect(resumed.offset).toBe(100);
      expect(resumed.rows).toHaveLength(Math.min(100, identities - 99));
      // Each target and receipt must still have a complete source snapshot.
      expect(
        db
          .prepare(`SELECT count(*) AS n FROM discovery_receipts d WHERE total !=
      (SELECT count(*) FROM discovery_rows r WHERE r.generation=d.generation AND r.host_id IN (d.host_id,''))`)
          .get(),
      ).toEqual({ n: 0 });
      const generations = db
        .prepare("SELECT count(DISTINCT generation) AS n FROM discovery_rows WHERE generation>0")
        .get() as { n: number };
      expect(generations.n).toBeLessThanOrEqual(4);
      expect(
        (db.prepare("SELECT count(*) AS n FROM discovery_receipts").get() as { n: number }).n,
      ).toBeLessThanOrEqual(2);
      const bytes = db
        .prepare(
          "SELECT sum(length(host_id)+length(thread_id)+coalesce(length(provider_identity),0)+coalesce(length(title),0)+length(state)) AS n FROM discovery_rows",
        )
        .get() as { n: number };
      expect(bytes.n).toBeLessThan(100_000);
      for (const table of ["discovery_environments", "discovery_threads", "discovery_catalogs"]) {
        expect(
          (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
        ).toBeLessThanOrEqual(8);
      }
      const pages = db.prepare("PRAGMA page_count").get() as { page_count: number };
      const size = db.prepare("PRAGMA page_size").get() as { page_size: number };
      expect(pages.page_count * size.page_size).toBeLessThan(512_000);
    }, Promise.resolve());
    const remaining = await complete("host_a");
    discovery.resetDelivery(remaining);
    const replay = await complete("host_a");
    expect(replay.offset).toBe(0);
    expect(replay.rows).toEqual(a.rows);
    discovery.delivered(replay);
    const deliverRemaining = async function deliverRemaining(limit: number): Promise<void> {
      if (limit === 0) {
        return;
      }
      const rest = await complete("host_a");
      discovery.delivered(rest);
      if (rest.offset + rest.rows.length === rest.total) {
        return;
      }
      await deliverRemaining(limit - 1);
    };
    await deliverRemaining(10);
    const result = await complete("host_a");
    expect(result.offset).toBe(identities + 1);
    await host.harness.lifecycle.dispose();
  },
  // Forty real SQLite generations can exceed the default five-second budget on CI.
  20_000,
);

it("retains canonical evidence and ownership resolution for hosts that miss many generations", async () => {
  const db = await fixture();
  const offline = await fixture();
  initializeHistory(offline, "2026-10-01T00:00:00.000Z");
  initializeIdentityStorage(offline);
  let now = 1;
  let stage: "unknown" | "absent" | "resolved" | "gone" = "unknown";
  const host = createFakePluginHost({
    pluginId: "identity-retention-evidence-test",
    sdk: {
      environments: {
        list: () =>
          Promise.resolve([
            { hostId: "host_a", id: "env_a" },
            { hostId: "host_b", id: "env_b" },
          ]),
      },
      threads: {
        events: {
          list: fixtureReply((args) => [
            {
              data: { providerThreadId: args.threadId === "thr_known" ? "known" : "unknown" },
              seq: 1,
              threadId: args.threadId,
              type: "thread/identity",
            },
          ]),
        },
        list: fixtureReply((args = {}) =>
          args.archived || stage === "absent" || stage === "gone"
            ? []
            : [
                makeThreadResponse({
                  environmentId: "env_a",
                  id: "thr_known",
                  providerId: "pi",
                  title: "Known title",
                }),
                makeThreadResponse({
                  environmentId: stage === "resolved" ? "env_b" : null,
                  id: "thr_unknown",
                  providerId: "pi",
                  title: "Private unknown title",
                }),
              ],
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
  const complete = async (
    hostId: string,
    remaining = 100,
  ): Promise<Awaited<ReturnType<typeof discovery.next>>> => {
    if (remaining === 0) {
      throw new Error("Discovery did not complete");
    }
    const batch = await discovery.next(hostId, new AbortController().signal);
    if (batch.total !== null) {
      return batch;
    }
    discovery = restart();
    return complete(hostId, remaining - 1);
  };
  const original = await complete("host_a");
  discovery.delivered(original);
  const oldOffline = await complete("host_offline");
  acceptIdentityBatch(offline, oldOffline);
  discovery.delivered(oldOffline);
  stage = "absent";
  await Array.from({ length: 12 }).reduce(async (previous) => {
    await previous;
    now += 60_000;
    const batch = await complete("host_driver");
    discovery.delivered(batch);
  }, Promise.resolve());
  // A new delivery recipient still receives uncertainty after metadata disappears.
  const uncertain = await complete("host_new");
  expect(uncertain.rows).toEqual(oldOffline.rows);
  const replay = await complete("host_a");
  discovery.resetDelivery(replay);
  const retained = await complete("host_a");
  expect(retained.rows).toEqual(original.rows);
  stage = "resolved";
  now += 60_000;
  discovery.delivered(await complete("host_driver"));
  stage = "gone";
  await Array.from({ length: 12 }).reduce(async (previous) => {
    await previous;
    now += 60_000;
    discovery.delivered(await complete("host_driver"));
  }, Promise.resolve());
  const resolution = await complete("host_offline");
  expect(resolution.generation).toBeGreaterThan(oldOffline.generation);
  expect(resolution.rows).toEqual([
    {
      ownershipUnknown: false,
      providerIdentity: null,
      state: "available",
      threadId: "thr_unknown",
      title: null,
    },
  ]);
  acceptIdentityBatch(offline, resolution);
  expect(offline.prepare("SELECT count(*) AS n FROM identity_uncertain").get()).toEqual({ n: 0 });
  const owner = await complete("host_b");
  expect(owner.rows).toContainEqual({
    providerIdentity: "unknown",
    state: "available",
    threadId: "thr_unknown",
    title: "Private unknown title",
  });
  expect(JSON.stringify(resolution)).not.toContain("Private unknown title");
  expect(
    db
      .prepare("SELECT count(DISTINCT generation) AS n FROM discovery_rows WHERE generation>0")
      .get(),
  ).toEqual({ n: 5 });
  await host.harness.lifecycle.dispose();
});

it.each(["complete", "uncertainty", "fingerprint"])(
  "recovers legacy %s evidence in bounded pages before retiring old snapshots",
  async (phase) => {
    const db = await fixture();
    const host = createFakePluginHost({
      pluginId: "identity-retention-upgrade",
      sdk: {
        environments: { list: () => Promise.resolve([]) },
        threads: { list: () => Promise.resolve([]) },
      },
    });
    let now = 1;
    let discovery = createIdentityDiscovery(
      host.bb.sdk,
      () => db,
      () => now,
    );
    await Array.from({ length: 6 }).reduce(async (previous) => {
      await previous;
      await discovery.next("host_a", new AbortController().signal);
    }, Promise.resolve());
    // A pre-retention installation has many snapshots and an old completed state.
    const state = JSON.parse(
      (db.prepare("SELECT value FROM discovery_state").get() as { value: string }).value,
    );
    state.generation = 20;
    state.phase = phase;
    state.finishedAt = 1;
    delete state.evidenceAll;
    delete state.retained;
    db.transaction(() => {
      db.exec("DELETE FROM discovery_receipts; DELETE FROM discovery_targets");
      for (let generation = 1; generation <= 20; generation += 1) {
        for (let n = 0; n < 120; n += 1) {
          db.prepare(
            "INSERT INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (?,'host_a','thr_a',?,?,'archived')",
          ).run(generation, `provider_${n}`, `Title ${generation}`);
        }
      }
      db.prepare(
        "INSERT INTO discovery_rows(generation,host_id,thread_id,provider_identity,title,state) VALUES (1,'host_a','thr_a','legacy-only','Title 1','archived')",
      ).run();
      db.prepare("UPDATE discovery_state SET value=?").run(JSON.stringify(state));
    });
    now = 60_001;
    let batch = await discovery.next("host_a", new AbortController().signal);
    expect(batch.total).toBeNull();
    expect(db.prepare("SELECT count(DISTINCT generation) AS n FROM discovery_rows").get()).toEqual({
      n: 20,
    });
    const restartUntilReady = async function restartUntilReady(remaining: number): Promise<void> {
      if (remaining === 0 || batch.total !== null) {
        return;
      }
      discovery = createIdentityDiscovery(
        host.bb.sdk,
        () => db,
        () => now,
      );
      batch = await discovery.next("host_a", new AbortController().signal);
      await restartUntilReady(remaining - 1);
    };
    await restartUntilReady(100);
    expect(batch.total).toBe(121);
    const received = [...batch.rows];
    discovery.delivered(batch);
    const rest = await discovery.next("host_a", new AbortController().signal);
    received.push(...rest.rows);
    expect(received).toContainEqual({
      providerIdentity: "legacy-only",
      state: "archived",
      threadId: "thr_a",
      title: "Title 1",
    });
    expect(received.find((r) => r.providerIdentity === "provider_0")?.title).toBe("Title 20");
    discovery.delivered(rest);
    await Array.from({ length: 20 }).reduce(async (previous) => {
      await previous;
      await discovery.next("host_a", new AbortController().signal, false);
    }, Promise.resolve());
    expect(db.prepare("SELECT count(*) AS n FROM discovery_rows").get()).toEqual({ n: 241 });
    expect(db.prepare("SELECT count(DISTINCT generation) AS n FROM discovery_rows").get()).toEqual({
      n: 2,
    });
    await host.harness.lifecycle.dispose();
  },
);

it("rolls back canceled cleanup and leaves usage and public metadata unchanged", async () => {
  const db = await fixture();
  const host = createFakePluginHost({
    pluginId: "identity-retention-cancellation",
    sdk: {
      environments: { list: () => Promise.resolve([]) },
      threads: { list: () => Promise.resolve([]) },
    },
  });
  let now = 1;
  let discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => now,
  );
  const complete = async (remaining = 10): Promise<Awaited<ReturnType<typeof discovery.next>>> => {
    if (remaining === 0) {
      throw new Error("Discovery did not complete");
    }
    const batch = await discovery.next("host_a", new AbortController().signal);
    if (batch.total !== null) {
      return batch;
    }
    return complete(remaining - 1);
  };
  await complete();
  now += 60_000;
  await complete();
  now += 60_000;
  await complete();
  now += 60_000;
  await complete();
  db.exec(`INSERT INTO discovery_receipts VALUES (2,'host_retired',0,0,0);
    INSERT INTO discovery_environments VALUES (2,'env_obsolete','host_a');
    CREATE TABLE usage_records (value TEXT);
    INSERT INTO usage_records VALUES ('Retained usage');`);
  const snapshot = () =>
    JSON.stringify([
      db.prepare("SELECT * FROM discovery_receipts ORDER BY generation,host_id").all(),
      db.prepare("SELECT * FROM discovery_environments ORDER BY generation,environment_id").all(),
      db.prepare("SELECT value FROM discovery_state").get(),
    ]);
  const before = snapshot();
  const controller = new AbortController();
  const guarded: HistoryDatabase = {
    ...db,
    exec(sql) {
      db.exec(sql);
      if (sql.startsWith("DELETE FROM discovery_receipts")) {
        controller.abort();
      }
    },
  };
  discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => guarded,
    () => now,
  );
  await expect(discovery.next("host_a", controller.signal, false)).rejects.toThrow();
  expect(snapshot()).toBe(before);
  // A canceled call must not start the next scan or retire a receipt.
  now += 60_000;
  await expect(discovery.next("host_a", controller.signal)).rejects.toThrow();
  expect(snapshot()).toBe(before);
  discovery = createIdentityDiscovery(
    host.bb.sdk,
    () => db,
    () => now,
  );
  await discovery.next("host_a", new AbortController().signal, false);
  expect(db.prepare("SELECT * FROM discovery_receipts WHERE host_id='host_retired'").all()).toEqual(
    [],
  );
  expect(db.prepare("SELECT * FROM discovery_environments").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM usage_records").all()).toEqual([{ value: "Retained usage" }]);
  expect(
    host.harness.inspection.sdk.calls.every((c) =>
      ["environments.list", "threads.list"].includes(c.path),
    ),
  ).toBe(true);
  await host.harness.lifecycle.dispose();
});
