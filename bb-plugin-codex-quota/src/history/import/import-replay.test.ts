import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { expect, it } from "vitest";
import { openHistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory, projectCompactRecord } from "../storage/history-projection.js";
import { acceptIdentityBatch } from "../identity/identity-storage.js";
import { importedUsage } from "./import-parser.js";
import { executeImport } from "./import-engine.js";
import type { ImportCommand } from "./import-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const at = "2026-10-01T00:00:00.000Z";
const message = (id: string, parentId: string | null = null) => ({
  id,
  message: {
    model: "synthetic",
    provider: "openai-codex",
    role: "assistant",
    timestamp: Date.parse(at),
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { total: 0.02 },
      input: 2,
      output: 3,
      totalTokens: 5,
    },
  },
  parentId,
  type: "message",
});
const contextEntry = { id: "context", parentId: null, type: "custom" };

const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp177-replay-"));
  const sources = join(root, "sources");
  const ordinary = join(root, "ordinary");
  const workspace = join(root, "workspace");
  await Promise.all([sources, ordinary, workspace].map((p) => mkdir(p)));
  const path = join(root, "usage.sqlite");
  let db = requireFixtureValue(await openHistoryDatabase(path));
  initializeHistory(db, at, false);
  acceptIdentityBatch(db, {
    generation: 1,
    hostId: "host-synthetic",
    offset: 0,
    rows: [
      {
        providerIdentity: "provider-a",
        state: "available",
        threadId: "thr_synthetic",
        title: null,
      },
    ],
    total: 1,
  });
  const parent = join(sources, "provider-a.jsonl");
  const child = join(ordinary, "child.jsonl");
  const chained = join(ordinary, "chained.jsonl");
  const write = (directory: string, session: string, entries: unknown[], parentSession?: string) =>
    writeFile(
      directory,
      `${[
        {
          cwd: workspace,
          id: session,
          type: "session",
          version: 3,
          ...(parentSession ? { parentSession } : {}),
        },
        ...entries,
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
  const shared = [contextEntry, message("entry-a", "context")];
  const branch = [...shared, message("child-entry", "entry-a")];
  await write(parent, "pi-parent", shared);
  await write(child, "pi-child", branch, parent);
  await write(chained, "pi-chained", [...branch, message("chained-entry", "child-entry")], child);
  const run = (command: ImportCommand) =>
    executeImport(db, "host-synthetic", command, [workspace], {
      now: () => Date.parse("2026-10-03T00:00:00Z"),
      signal: new AbortController().signal,
    });
  const result2 = await run({
    action: "configure",
    configuration: { bbRoot: sources, ordinaryRoots: [ordinary], workspaces: [workspace] },
  });
  expect(result2.reason).toBe("ok");
  return {
    branch,
    chained,
    child,
    async completeImport(includeUncertain = false) {
      let result = await run({
        action: "start",
        ...(includeUncertain ? { includeUncertain } : {}),
      });
      const resumeImport = async function resumeImport(remaining: number): Promise<void> {
        if (remaining === 0 || result.generation?.state !== "stopped") {
          return;
        }
        result = await run({ action: "resume" });
        await resumeImport(remaining - 1);
      };
      await resumeImport(30);
      expect(result.generation?.state, JSON.stringify(result)).toBe("completed");
      return requireFixtureValue(result.generation);
    },
    get db() {
      return db;
    },
    async dispose() {
      db.close();
      await rm(root, { force: true, recursive: true });
    },
    ordinary,
    parent,
    async reopen() {
      db.close();
      db = requireFixtureValue(await openHistoryDatabase(path));
    },
    shared,
    workspace,
    write,
  };
};

const snapshot = function snapshot(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    compact: f.db.prepare("SELECT * FROM usage_compact ORDER BY event_id").all(),
    confirmations: f.db.prepare("SELECT * FROM usage_confirmations ORDER BY event_id").all(),
    events: f.db.prepare("SELECT * FROM usage_events ORDER BY event_id").all(),
    owners: f.db.prepare("SELECT * FROM usage_entry_owners ORDER BY session_id,entry_id").all(),
    totals: f.db.prepare("SELECT * FROM workspace_totals ORDER BY workspace").all(),
  };
};

it.each([false, true])(
  "preserves confirmed chained forks after reopen and normal/estimate reimports, live=%s",
  async (liveOverlap) => {
    const f = await fixture();
    try {
      let liveId: string | undefined;
      if (liveOverlap) {
        const usage = importedUsage(
          message("entry-a", "context"),
          "pi-parent",
          f.workspace,
          "provider-a.jsonl",
        );
        if (usage.kind !== "usage") {
          throw new Error("Invalid synthetic fixture");
        }
        liveId = "00000000-0000-4000-8000-000000000001";
        projectCompactRecord(f.db, { ...usage.record, eventId: liveId, provenance: "observed" });
        projectCompactRecord(f.db, {
          entryId: "entry-a",
          eventId: liveId,
          sessionId: "pi-parent",
          version: 1,
        });
      }
      const first = await f.completeImport();
      expect(first).toMatchObject({ diagnostics: [], omissions: 0, replayed: 3 });
      const original = snapshot(f);
      expect(original.totals).toEqual([{ events: 3, total_tokens: 15, workspace: f.workspace }]);
      expect(
        f.db
          .prepare(
            "SELECT session_id,entry_id,conflicted FROM usage_entry_owners ORDER BY session_id",
          )
          .all(),
      ).toEqual([
        { conflicted: 0, entry_id: "chained-entry", session_id: "pi-chained" },
        { conflicted: 0, entry_id: "child-entry", session_id: "pi-child" },
        { conflicted: 0, entry_id: "entry-a", session_id: "pi-parent" },
      ]);
      const inherited = f.db
        .prepare("SELECT path,entry,parent_entry,event_id FROM import_entries ORDER BY path,entry")
        .all();
      if (liveId) {
        expect(
          f.db.prepare("SELECT DISTINCT event_id FROM import_entries WHERE entry='entry-a'").all(),
        ).toEqual([{ event_id: liveId }]);
      }
      expect(
        f.db
          .prepare("SELECT captured_cost FROM usage_compact WHERE accepted=1 ORDER BY event_id")
          .all(),
      ).toEqual(Array.from({ length: 3 }, () => ({ captured_cost: 0.02 })));
      const estimates = [false, false, true];
      const runRepeat = async (index: number): Promise<void> => {
        const estimate = estimates[index];
        if (estimate === undefined) {
          return;
        }
        await f.reopen();
        const repeat = await f.completeImport(estimate);
        expect(repeat.id).not.toBe(first.id);
        expect(repeat).toMatchObject({ diagnostics: [], omissions: 0, replayed: 3 });
        expect(snapshot(f)).toEqual(original);
        expect(
          f.db
            .prepare(
              "SELECT path,entry,parent_entry,event_id FROM import_entries WHERE generation=? ORDER BY path,entry",
            )
            .all(repeat.id),
        ).toEqual(inherited);
        expect(f.db.prepare("SELECT * FROM usage_uncertain").all()).toEqual([]);
        await runRepeat(index + 1);
      };
      await runRepeat(0);
    } finally {
      await f.dispose();
    }
  },
);

it.each(["session", "parent-entry", "usage"])(
  "fails closed for changed %s evidence after a confirmed generation",
  async (kind) => {
    const f = await fixture();
    try {
      await f.completeImport();
      const changed = message("entry-a", kind === "parent-entry" ? "wrong-parent" : "context");
      if (kind === "usage") {
        changed.message.usage.cost.total = 0.03;
      }
      await f.write(
        f.child,
        kind === "session" ? "unrelated" : "pi-child",
        [contextEntry, changed],
        kind === "session" ? undefined : f.parent,
      );
      await f.reopen();
      const repeat = await f.completeImport();
      expect(repeat.diagnostics).toContain("unresolved-ancestry");
      expect(f.db.prepare("SELECT count(*) AS n FROM usage_entry_owners").get()).toEqual({ n: 3 });
      expect(
        f.db.prepare("SELECT * FROM usage_entry_owners WHERE session_id='unrelated'").all(),
      ).toEqual([]);
      expect(
        f.db
          .prepare(
            "SELECT event_id FROM import_entries WHERE generation=? AND path=? AND entry='entry-a'",
          )
          .all(repeat.id, f.child),
      ).toEqual([]);
      expect(
        f.db
          .prepare(
            "SELECT captured_cost FROM usage_compact WHERE session_id='pi-parent' AND accepted=1",
          )
          .get(),
      ).toEqual({ captured_cost: 0.02 });
    } finally {
      await f.dispose();
    }
  },
);

it("rejects unrelated historical entry/session evidence instead of trusting a parent path", async () => {
  const f = await fixture();
  try {
    await f.write(f.parent, "unrelated", f.shared);
    await f.completeImport();
    await f.write(f.parent, "pi-parent", f.shared);
    await f.reopen();
    const repeat = await f.completeImport();
    expect(repeat.diagnostics).toContain("unresolved-ancestry");
    expect(
      f.db.prepare("SELECT * FROM usage_entry_owners WHERE session_id='pi-parent'").all(),
    ).toEqual([]);
    expect(
      f.db
        .prepare("SELECT accepted,captured_cost FROM usage_compact WHERE session_id='unrelated'")
        .get(),
    ).toEqual({ accepted: 1, captured_cost: 0.02 });
  } finally {
    await f.dispose();
  }
});

it("rejects a novel child entry that collides with an unrelated first owner", async () => {
  const f = await fixture();
  try {
    await f.write(join(f.ordinary, "unrelated.jsonl"), "unrelated", [message("collision")]);
    await f.completeImport();
    const original = snapshot(f);
    expect(original.totals).toEqual([{ events: 4, total_tokens: 20, workspace: f.workspace }]);
    await f.write(
      f.child,
      "pi-child",
      [...f.branch, message("collision", "child-entry")],
      f.parent,
    );
    await f.reopen();
    const repeat = await f.completeImport();
    expect(repeat).toMatchObject({ diagnostics: ["unresolved-ancestry"], omissions: 1 });
    expect(snapshot(f)).toEqual(original);
    expect(
      f.db
        .prepare(
          "SELECT * FROM usage_entry_owners WHERE session_id='pi-child' AND entry_id='collision'",
        )
        .all(),
    ).toEqual([]);
    expect(
      f.db
        .prepare("SELECT * FROM import_entries WHERE generation=? AND path=? AND entry='collision'")
        .all(repeat.id, f.child),
    ).toEqual([]);
  } finally {
    await f.dispose();
  }
});
