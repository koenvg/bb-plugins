import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";
import { createHostHistory } from "./history-host.js";
import { openHistoryDatabase } from "./storage/history-storage.js";

const roots: string[] = [];
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp17-history-"));
  roots.push(root);
  const paths = { dataDir: join(root, "data"), tempDir: join(root, "temp") };
  const history = createHostHistory({ agentDir: () => join(root, "agent") });
  return {
    context: { dataDir: paths.dataDir, signal: new AbortController().signal },
    history,
    paths,
    root,
  };
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("host-local readiness", () => {
  it("does not create storage, install an extension, use auth, or fetch on a quota-only read", async () => {
    const { root, paths, history } = await fixture();
    const entry = createQuotaHostEntry({
      auth: async () => {
        throw new Error("must not authenticate");
      },
      history,
      read: async () => {
        throw new Error("must not fetch");
      },
    });
    const harness = experimental_createHostEntryHarness(entry, { experimental_paths: paths });
    expect(await harness.experimental_call("historyReadiness", null)).toEqual({
      collector: "missing",
      reason: "not-configured",
      state: "not-configured",
      storage: "unconfigured",
      writer: "unconfirmed",
    });
    expect(await readdir(root)).toEqual([]);
    expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await harness.experimental_dispose();
  });

  it("uses fixed missing-capability diagnostics and leaves quota independently callable", async () => {
    const { paths } = await fixture();
    const history = createHostHistory({ agentDir: () => "/not-used", storage: async () => null });
    const entry = createQuotaHostEntry({
      auth: async () => ({ status: "auth-required" }),
      history,
      read: async () => {
        throw new Error("not called");
      },
    });
    const harness = experimental_createHostEntryHarness(entry, { experimental_paths: paths });
    expect(await harness.experimental_call("historyReadiness", null)).toEqual({
      collector: "unchecked",
      reason: "storage-unavailable",
      state: "unavailable",
      storage: "unavailable",
      writer: "unconfirmed",
    });
    expect(await harness.experimental_call("quota", {})).toEqual({
      reason: "auth-required",
      snapshot: null,
      state: "unavailable",
    });
    await harness.experimental_dispose();
  });

  it("rejects canceled reads before touching storage", async () => {
    const { history, context } = await fixture();
    expect(await history.read({ ...context, signal: AbortSignal.abort() })).toMatchObject({
      reason: "selection-changed",
      state: "unavailable",
    });
  });

  it("keeps a newer database byte-for-byte unchanged", async () => {
    const { paths, context, history } = await fixture();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(paths.dataDir, "history"), { recursive: true });
    const path = join(paths.dataDir, "history/usage-v1.sqlite");
    const db = await openHistoryDatabase(path);
    if (!db) {
      throw new Error("test SQLite required");
    }
    db.exec("PRAGMA user_version = 99");
    db.close();
    const bytes = await readFile(path);
    expect(await history.read(context)).toMatchObject({
      reason: "storage-incompatible",
      storage: "incompatible",
    });
    expect(await readFile(path)).toEqual(bytes);
  });

  it("reports collector runtime incompatibility without hiding compatible storage", async () => {
    const { context } = await fixture();
    const history = createHostHistory({ collector: async () => "incompatible" });
    expect(await history.read(context)).toEqual({
      collector: "incompatible",
      reason: "collector-incompatible",
      state: "unavailable",
      storage: "unconfigured",
      writer: "unconfirmed",
    });
  });
  it("discards a late capability result after host lifecycle cancellation", async () => {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { paths } = await fixture();
    const history = createHostHistory({
      storage: async () => {
        await delayed;
        return null;
      },
    });
    const entry = createQuotaHostEntry({
      auth: async () => ({ status: "auth-required" }),
      history,
      read: async () => {
        throw new Error("not called");
      },
    });
    const harness = experimental_createHostEntryHarness(entry, { experimental_paths: paths });
    const pending = harness.experimental_call("historyReadiness", null);
    await harness.experimental_dispose();
    release();
    expect(await pending).toMatchObject({ reason: "selection-changed" });
  });
});
