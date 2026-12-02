import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../../plugin/host.js";
import { createHostHistory } from "../history-host.js";
import { openHistoryDatabase } from "./history-storage.js";
import { createIdentityHistoryCall } from "../identity/identity-server.js";
import { historyReadinessSchema } from "../history-contract.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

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

it("redelivers an unchanged cached catalog after host recovery without changing its fingerprint or generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbp16-delivery-"));
  const directory = join(root, "data/history");
  const dataDir = join(root, "data");
  await mkdir(directory, { recursive: true });
  const db = requireFixtureValue(await openHistoryDatabase(join(root, "server.sqlite")));
  let sdkCalls = 0;
  const fake = createFakePluginHost({
    pluginId: "storage-delivery",
    sdk: {
      environments: {
        list: fixtureReply(() => {
          sdkCalls += 1;
          return [{ hostId: "host-one", id: "env_owned" }];
        }),
      },
      threads: {
        events: {
          list: fixtureReply(() => {
            sdkCalls += 1;
            return [
              {
                createdAt: 1,
                data: { providerThreadId: "provider-owned" },
                id: "identity-one",
                scope: { kind: "thread" },
                seq: 1,
                threadId: "thr_owned",
                type: "thread/identity",
              },
            ];
          }),
        },
        list: fixtureReply((args = {}) => {
          sdkCalls += 1;
          return args.archived
            ? []
            : [
                makeThreadResponse({
                  environmentId: "env_owned",
                  id: "thr_owned",
                  providerId: "pi",
                }),
              ];
        }),
      },
    },
  });
  // Public storage adapter, backed entirely by this persistent temporary database.
  const bb = {
    ...fake.bb,
    storage: {
      ...fake.bb.storage,
      database: () => ({
        exec: db.exec,
        prepare: db.prepare,
        transaction: (work: () => unknown) => () => db.transaction(work),
      }),
    },
  } as unknown as BbPluginApi;
  const history = createHostHistory({
    agentDir: () => join(root, "agent"),
    collector: () => Promise.resolve("compatible-v1"),
    now: () => Date.parse("2026-10-01T12:00:00Z"),
  });
  const entry = createQuotaHostEntry({
    auth: () => Promise.resolve({ status: "auth-required" }),
    history,
    read: () => Promise.reject(new Error("No network")),
  });
  const harness = experimental_createHostEntryHarness(entry, {
    experimental_paths: { dataDir, tempDir: join(root, "temp") },
  });
  try {
    // Installation is restricted to this owned temporary fixture; no Pi process runs.
    await harness.experimental_call("collectorControl", { action: "install" });
    await harness.experimental_call("collectorControl", { action: "pause" });
    const r = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      capturedCost: 0.25,
      claimedThreadId: null,
      eventId: "00000000-0000-4000-8000-000000000001",
      inputTokens: 2,
      model: "gpt-5",
      occurredAt: "2026-09-30T00:00:00.000Z",
      outputTokens: 3,
      provenance: "observed",
      provider: "openai-codex",
      providerSessionKey: "provider-owned.jsonl",
      reasoningTokens: 1,
      sessionId: "original-session",
      totalTokens: 5,
      version: 1,
      workspace: "/original",
    };
    await writeFile(join(directory, "events-v1-2026-09-30.jsonl"), `${JSON.stringify(r)}\n`);
    await writeFile(
      join(directory, "confirmations-v1-2026-09-30.jsonl"),
      `${JSON.stringify({
        entryId: "entry-one",
        eventId: r.eventId,
        sessionId: r.sessionId,
        version: 1,
      })}\n`,
    );
    const call = createIdentityHistoryCall(bb, (_host, _signal, input) =>
      harness.experimental_call("historyReadiness", input),
    );
    const read = async () =>
      historyReadinessSchema.parse(await call("host-one", new AbortController().signal));
    let before = await read();
    async function readUntilComplete(remaining: number): Promise<void> {
      if (remaining === 0 || before.collection?.attribution?.discovery === "complete") {
        return;
      }
      before = await read();
      await readUntilComplete(remaining - 1);
    }
    await readUntilComplete(12);
    expect(before.collection?.attribution?.threads).toMatchObject([
      { threadId: "thr_owned", totalTokens: 5 },
    ]);
    const catalog = db
      .prepare("SELECT generation,digest,total FROM discovery_targets WHERE host_id='host-one'")
      .get();
    const calls = sdkCalls;
    await writeFile(join(directory, "usage-v1.sqlite"), "owned-confirmed-corruption");
    let recovered = await read();
    async function readUntilRecovered(remaining: number): Promise<void> {
      if (remaining === 0 || recovered.collection?.attribution?.discovery === "complete") {
        return;
      }
      recovered = await read();
      await readUntilRecovered(remaining - 1);
    }
    await readUntilRecovered(5);
    expect(recovered.health?.state).toBe("recovered");
    expect(recovered.collection?.enabled).toBe(false);
    expect(recovered.collection?.attribution?.threads).toMatchObject([
      { threadId: "thr_owned", totalTokens: 5 },
    ]);
    expect(
      db
        .prepare("SELECT generation,digest,total FROM discovery_targets WHERE host_id='host-one'")
        .get(),
    ).toEqual(catalog);
    expect(sdkCalls).toBe(calls);
    const response = await harness.experimental_call("quota", {});
    expect(response.reason).toBe("auth-required");
  } finally {
    await harness.experimental_dispose();
    await fake.harness.lifecycle.dispose();
    db.close();
    await rm(root, { force: true, recursive: true });
  }
});
