import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";
import { createHostHistory } from "./history-host.js";
import { openHistoryDatabase } from "./storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "./storage/history-projection.js";
import { usageRecordSchema } from "./collection/usage-record.js";
import type { z } from "zod";
import type { hostPreparationSchema } from "./report-preparation-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const { join } = nodePath;

const roots: string[] = [];
const now = Date.parse("2026-10-01T12:00:00Z");
afterEach(async () => {
  await roots.splice(0).reduce(async (previous, root) => {
    await previous;
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
it("prepares multiple host batches without reading bodies, maintaining history, or changing controls and assets", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "bbp143-host-"));
  roots.push(dataDir);
  const directory = join(dataDir, "history");
  await mkdir(directory);
  const path = join(directory, "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(now).toISOString());
  const control = JSON.stringify({
    enabled: false,
    protocol: 2,
    revision: "00000000-0000-4000-8000-000000000000",
  });
  await writeFile(join(directory, "collector-control-v1.json"), control);
  const body = "must not read transcript or collector data";
  await writeFile(join(directory, "usage-v1.jsonl"), body);
  db.transaction(() => {
    for (let n = 0; n < 801; n += 1) {
      projectCompactRecord(
        db,
        usageRecordSchema.parse({
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          capturedCost: null,
          claimedThreadId: null,
          eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          inputTokens: 1,
          model: "synthetic",
          occurredAt: "2026-09-15T12:00:00.000Z",
          outputTokens: 2,
          provenance: "observed",
          provider: "openai-codex",
          providerSessionKey: "provider.jsonl",
          reasoningTokens: 0,
          sessionId: "pi-original",
          totalTokens: 3,
          version: 1,
          workspace: "/original",
        }),
      );
    }
  });
  const retention = db.prepare("SELECT * FROM history_retention").all();
  const original = db
    .prepare(
      "SELECT event_id,total,workspace,session_id,occurred_at,provider_key FROM usage_compact ORDER BY event_id",
    )
    .all();
  db.close();
  const bodyRead = vi.fn();
  const history = createHostHistory({
    bodyRead,
    collector: () => Promise.reject(new Error("no asset checks")),
    now: () => now,
  });
  const harness = experimental_createHostEntryHarness(
    createQuotaHostEntry({
      auth: () => Promise.reject(new Error("no account")),
      history,
      read: () => Promise.reject(new Error("no quota")),
    }),
    { experimental_paths: { dataDir, tempDir: join(dataDir, "temp") } },
  );
  try {
    const progress = new Set<string>();
    let calls = 0;
    async function readPreparation(): Promise<z.infer<typeof hostPreparationSchema>> {
      const result = await harness.experimental_call("reportPreparation", {
        identities: {
          generation: 1,
          hostId: "host_a",
          offset: 0,
          rows: [
            {
              providerIdentity: "provider",
              state: "available",
              threadId: "thr_verified",
              title: null,
            },
          ],
          total: 1,
        },
      });
      expect(result.state).toBe("available");
      if (result.state !== "available") {
        throw new Error(JSON.stringify(result));
      }
      progress.add(result.progress);
      if (result.attribution.backlog && (calls += 1) < 20) {
        return readPreparation();
      }
      return result;
    }
    const result = await readPreparation();
    expect(calls).toBe(4);
    expect(progress.size).toBe(5);
    if (result.state !== "available") {
      throw new Error("Preparation unavailable");
    }
    expect(result.attribution).toMatchObject({
      backlog: false,
      discovery: "complete",
      threads: [{ threadId: "thr_verified", totalTokens: 2403 }],
    });
    expect(bodyRead).not.toHaveBeenCalled();
    expect(await readFile(join(directory, "collector-control-v1.json"), "utf-8")).toBe(control);
    expect(await readFile(join(directory, "usage-v1.jsonl"), "utf-8")).toBe(body);
    const after = requireFixtureValue(await openHistoryDatabase(path));
    try {
      expect(after.prepare("SELECT * FROM history_retention").all()).toEqual(retention);
      expect(
        after
          .prepare(
            "SELECT event_id,total,workspace,session_id,occurred_at,provider_key FROM usage_compact ORDER BY event_id",
          )
          .all(),
      ).toEqual(original);
    } finally {
      after.close();
    }
  } finally {
    await harness.experimental_dispose();
  }
});

it("rejects unsafe control before opening the index for writes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "bbp143-unsafe-"));
  roots.push(dataDir);
  const directory = join(dataDir, "history");
  await mkdir(directory);
  const path = join(directory, "usage-v1.sqlite");
  const db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, new Date(now).toISOString());
  db.close();
  await writeFile(join(directory, "collector-control-v1.json"), "invalid");
  const before = await readFile(path);
  const history = createHostHistory();
  try {
    expect(
      await requireFixtureValue(history.prepare)({
        dataDir,
        identities: { generation: 1, hostId: "host_a", offset: 0, rows: [], total: 0 },
        signal: new AbortController().signal,
      }),
    ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
    expect(await readFile(path)).toEqual(before);
  } finally {
    history.dispose();
  }
});
