import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  readdir,
  symlink,
  rename,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostHistory } from "../history-host.js";
import { openHistoryDatabase, loadHistoryStorage } from "./history-storage.js";
import { readCalendarTotals } from "./history-retention.js";
import { controlCollector } from "../collection/collector-control.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const roots: string[] = [];
afterEach(async () => {
  await roots.splice(0).reduce(async (previous, root) => {
    await previous;
    await rm(root, { force: true, recursive: true });
  }, Promise.resolve());
});
const at = Date.parse("2026-10-01T12:00:00.000Z");
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp23-recovery-"));
  roots.push(root);
  const dataDir = join(root, "data");
  const agent = join(root, "agent");
  const context = { dataDir, signal: new AbortController().signal };
  const history = createHostHistory({ agentDir: () => agent, now: () => at });
  await history.control("install", context);
  return {
    agent,
    context,
    dataDir,
    directory: join(dataDir, "history"),
    history,
    path: join(dataDir, "history/usage-v1.sqlite"),
    root,
  };
};
const value = {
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
  providerSessionKey: null,
  reasoningTokens: 1,
  sessionId: "session",
  totalTokens: 5,
  version: 1,
  workspace: "/kept",
};
it("quarantines only confirmed corrupt owned storage, preserves sidecars and reconstructs retained sources with a lost interval", async () => {
  const f = await fixture();
  await writeFile(join(f.directory, "events-v1-2026-09-30.jsonl"), `${JSON.stringify(value)}\n`);
  await f.history.read(f.context);
  const originalOwner = JSON.parse(
    await readFile(join(f.directory, "retention-boundary-v2.json"), "utf-8"),
  ).hostKey;
  await writeFile(join(f.root, "unrelated.sqlite"), "unrelated");
  await writeFile(f.path, "confirmed-not-a-database");
  await writeFile(`${f.path}-wal`, "retained-sidecar");
  await writeFile(`${f.path}-shm`, "retained-shm");
  const view = await f.history.read(f.context);
  expect(view.health).toMatchObject({
    recoveryGaps: [{ end: "2026-10-01T12:00:00.000Z", start: "2026-06-22T00:00:00.000Z" }],
    state: "recovered",
  });
  expect(requireFixtureValue(view.collection).workspaces).toEqual([
    { events: 1, totalTokens: 5, workspace: "/kept" },
  ]);
  const directoryEntries = await readdir(f.directory);
  const quarantine = requireFixtureValue(directoryEntries.find((n) => n.startsWith("quarantine-")));
  expect(await readFile(join(f.directory, quarantine, "usage-v1.sqlite"), "utf-8")).toBe(
    "confirmed-not-a-database",
  );
  expect(await readFile(join(f.directory, quarantine, "usage-v1.sqlite-wal"), "utf-8")).toBe(
    "retained-sidecar",
  );
  expect(await readFile(join(f.root, "unrelated.sqlite"), "utf-8")).toBe("unrelated");
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  try {
    expect(db.prepare("SELECT recorded_host FROM usage_compact").get()).toMatchObject({
      recorded_host: originalOwner,
    });
    const totals = await readCalendarTotals(db, {
      end: "2026-10-01T00:00:00.000Z",
      start: "2026-09-30T00:00:00.000Z",
      timezone: "UTC",
      workspace: "/kept",
    });
    expect(totals.coverage).toMatchObject({ recoveryGap: true, state: "incomplete", zero: false });
  } finally {
    db.close();
  }
  const reload = createHostHistory({ agentDir: () => f.agent, now: () => at });
  const storedValue = await reload.read(f.context);
  expect(requireFixtureValue(storedValue.collection).workspaces[0].totalTokens).toBe(5);
});
it("does not quarantine permission/IO/capability failures or raw error messages", async () => {
  const f = await fixture();
  const bytes = await readFile(f.path);
  await ["EACCES", "EIO", "SQLITE_BUSY", "SQLITE_CANTOPEN"].reduce(async (previous, code) => {
    await previous;
    const failing = createHostHistory({
      agentDir: () => f.agent,
      storage: () =>
        Promise.resolve(() => {
          throw Object.assign(new Error("credential-secret"), { code });
        }),
    });
    const view = await failing.read(f.context);
    expect(view.reason).toBe("storage-unavailable");
    expect(JSON.stringify(view)).not.toContain("secret");
  }, Promise.resolve());
  expect(await readFile(f.path)).toEqual(bytes);
  const directoryEntries = await readdir(f.directory);
  expect(directoryEntries.some((n) => n.startsWith("quarantine-"))).toBe(false);
});
it("leaves a newer schema and all sidecars untouched even with a saved unfinished recovery receipt", async () => {
  const f = await fixture();
  const db = requireFixtureValue(await openHistoryDatabase(f.path));
  db.exec("PRAGMA user_version=99");
  db.close();
  await writeFile(`${f.path}-wal`, "private-newer-wal");
  await writeFile(`${f.path}-shm`, "private-newer-shm");
  await writeFile(join(f.directory, "recovery-v2.json"), "not-even-readable");
  const before = await Promise.all(
    [f.path, `${f.path}-wal`, `${f.path}-shm`].map((p) => readFile(p)),
  );
  let calls = 0;
  const factory = requireFixtureValue(await loadHistoryStorage());
  const history = createHostHistory({
    agentDir: () => f.agent,
    storage: () =>
      Promise.resolve((p, r) => {
        calls += 1;
        return factory(p, r);
      }),
  });
  await ([undefined, "repair", "install"] as const).reduce(async (previous, action) => {
    await previous;
    expect(
      await (action ? history.control(action, f.context) : history.read(f.context)),
    ).toMatchObject({ reason: "storage-incompatible" });
  }, Promise.resolve());
  expect(calls).toBe(0);
  expect(
    await Promise.all([f.path, `${f.path}-wal`, `${f.path}-shm`].map((p) => readFile(p))),
  ).toEqual(before);
});
it("does not follow a sidecar symlink or recreate missing control", async () => {
  const f = await fixture();
  await writeFile(f.path, "confirmed-corruption");
  const target = join(f.root, "foreign");
  await writeFile(target, "safe");
  await symlink(target, `${f.path}-wal`);
  expect(await f.history.read(f.context)).toMatchObject({ state: "unavailable" });
  expect(await readFile(target, "utf-8")).toBe("safe");
  const directoryEntries = await readdir(f.directory);
  expect(directoryEntries.some((n) => n.startsWith("quarantine-"))).toBe(false);
  await rm(`${f.path}-wal`);
  await rm(join(f.directory, "collector-control-v1.json"));
  expect(await f.history.read(f.context)).toMatchObject({ state: "unavailable" });
  expect(await readFile(f.path, "utf-8")).toBe("confirmed-corruption");
});
it("resumes durable quarantine after the database move without touching unrelated files", async () => {
  const f = await fixture();
  const boundary = JSON.parse(
    await readFile(join(f.directory, "retention-boundary-v2.json"), "utf-8"),
  );
  const directory = "quarantine-00000000-0000-4000-8000-000000000099";
  const { mkdir: makeDirectory } = await import("node:fs/promises");
  await makeDirectory(join(f.directory, directory));
  await rename(f.path, join(f.directory, directory, "usage-v1.sqlite"));
  await writeFile(`${f.path}-wal`, "late-sidecar");
  await writeFile(
    join(f.directory, "recovery-v2.json"),
    JSON.stringify({
      boundary,
      directory,
      end: new Date(at).toISOString(),
      phase: "quarantine",
      start: boundary.compact,
    }),
  );
  const storedValue = await f.history.read(f.context);
  expect(storedValue.health).toMatchObject({ state: "recovered" });
  expect(await readFile(join(f.directory, directory, "usage-v1.sqlite-wal"), "utf-8")).toBe(
    "late-sidecar",
  );
});

it.each([false, true])(
  "preserves recovery ownership between quarantine move and phase publication with native preparation=%s",
  async (prepare) => {
    const f = await fixture();
    const db = requireFixtureValue(await openHistoryDatabase(f.path));
    try {
      await controlCollector(
        "pause",
        db,
        f.dataDir,
        f.agent,
        new Date(at).toISOString(),
        f.context.signal,
        false,
      );
    } finally {
      db.close();
    }
    const boundary = JSON.parse(
      await readFile(join(f.directory, "retention-boundary-v2.json"), "utf-8"),
    );
    const directory = "quarantine-00000000-0000-4000-8000-000000000099";
    const receiptPath = join(f.directory, "recovery-v2.json");
    await writeFile(
      receiptPath,
      JSON.stringify({
        boundary,
        directory,
        end: new Date(at).toISOString(),
        phase: "quarantine",
        start: boundary.compact,
      }),
    );
    await mkdir(join(f.directory, directory));
    await rename(f.path, join(f.directory, directory, "usage-v1.sqlite"));
    const receipt = await readFile(receiptPath);
    const control = await readFile(join(f.directory, "collector-control-v1.json"));
    const quarantined = await readFile(join(f.directory, directory, "usage-v1.sqlite"));
    const names = await readdir(f.directory);
    const home = join(f.root, "codex");
    await mkdir(join(home, "sessions"), { recursive: true });
    await writeFile(
      join(home, "sessions", "rollout.jsonl"),
      `${JSON.stringify({
        payload: { cwd: "/fixture", id: "native-A" },
        type: "session_meta",
      })}\n`,
    );
    const history = createHostHistory({
      agentDir: () => f.agent,
      codexHome: () => home,
      now: () => at,
    });
    try {
      const preparation = prepare
        ? await requireFixtureValue(history.prepare)({
            ...f.context,
            identities: {
              generation: 1,
              hostId: "host_fixture",
              offset: 0,
              rows: [],
              total: 0,
            },
          })
        : null;
      const afterPreparation = {
        control: await readFile(join(f.directory, "collector-control-v1.json")),
        names: await readdir(f.directory),
        quarantined: await readFile(join(f.directory, directory, "usage-v1.sqlite")),
        receipt: await readFile(receiptPath),
      };
      const readiness = await history.read(f.context);
      expect({
        phase: JSON.parse(await readFile(receiptPath, "utf-8")).phase,
        reason: readiness.reason,
        state: readiness.state,
      }).toEqual({ phase: "complete", reason: "ok", state: "available" });
      expect(readiness.health).toMatchObject({ state: "recovered" });
      if (prepare) {
        expect(preparation).toEqual({ reason: "storage-unavailable", state: "unavailable" });
      }
      expect(afterPreparation).toEqual({ control, names, quarantined, receipt });
      expect(await readFile(join(f.directory, directory, "usage-v1.sqlite"))).toEqual(quarantined);
      expect(await readFile(join(f.directory, "collector-control-v1.json"))).toEqual(control);
    } finally {
      history.dispose();
      f.history.dispose();
    }
  },
);

it.each([
  "collector-control-v1.json",
  "recovery-v2.json",
  "retention-boundary-v2.json",
  "quarantine-00000000-0000-4000-8000-000000000099",
])("native preparation cannot create an index beside established %s evidence", async (evidence) => {
  const f = await fixture();
  await rm(f.path);
  const names = await readdir(f.directory);
  await names.reduce(async (previous, name) => {
    await previous;
    await rm(join(f.directory, name), { recursive: true });
  }, Promise.resolve());
  const evidencePath = join(f.directory, evidence);
  const contents =
    evidence === "collector-control-v1.json"
      ? JSON.stringify({
          enabled: false,
          protocol: 2,
          revision: "00000000-0000-4000-8000-000000000099",
        })
      : "retained-evidence";
  await (evidence.startsWith("quarantine-")
    ? mkdir(evidencePath)
    : writeFile(evidencePath, contents));
  const home = join(f.root, "codex");
  await mkdir(join(home, "sessions"), { recursive: true });
  const history = createHostHistory({ codexHome: () => home, now: () => at });
  try {
    expect(
      await requireFixtureValue(history.prepare)({
        ...f.context,
        identities: {
          generation: 1,
          hostId: "host_fixture",
          offset: 0,
          rows: [],
          total: 0,
        },
      }),
    ).toEqual({ reason: "storage-unavailable", state: "unavailable" });
    expect(await readdir(f.directory)).toEqual([evidence]);
  } finally {
    history.dispose();
    f.history.dispose();
  }
});
