import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { expect, it } from "vitest";
import { openHistoryDatabase } from "../storage/history-storage.js";
import type { HistoryDatabase } from "../storage/history-storage.js";
import { initializeHistory } from "../storage/history-projection.js";
import { acceptIdentityBatch } from "../identity/identity-storage.js";
import { executeImport } from "./import-engine.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

it.each([false, true])(
  "commits missing headers atomically and yields to cancellation=%s",
  async (cancel) => {
    const root = await mkdtemp(join(tmpdir(), "quota-missing-headers-"));
    const path = join(root, "usage.sqlite");
    let db: HistoryDatabase | undefined;
    let observer: HistoryDatabase | undefined;
    try {
      const source = join(root, "source");
      const workspace = join(root, "workspace");
      await mkdir(source);
      await mkdir(workspace);
      db = requireFixtureValue(await openHistoryDatabase(path));
      initializeHistory(db, "2026-10-01T00:00:00Z", false);
      acceptIdentityBatch(db, {
        generation: 1,
        hostId: "host-a",
        offset: 0,
        rows: Array.from({ length: 50 }, (_, n) => ({
          providerIdentity: `missing-${n}`,
          state: "available" as const,
          threadId: `thr_missing_${n}`,
          title: null,
        })),
        total: 50,
      });
      const controller = new AbortController();
      const options = { now: () => Date.parse("2026-10-01T12:00:00Z"), signal: controller.signal };
      await executeImport(
        db,
        "host-a",
        {
          action: "configure",
          configuration: { bbRoot: source, ordinaryRoots: [], workspaces: [workspace] },
        },
        [workspace],
        options,
      );
      const started = await executeImport(db, "host-a", { action: "start" }, [workspace], options);
      expect(started.generation).toMatchObject({ candidates: 50, finished: 0, state: "stopped" });
      // A second connection observes real commits. SQLite can elide unchanged
      // UPDATEs, so counting statements alone overstates durable disk work.
      observer = requireFixtureValue(await openHistoryDatabase(path, true));
      const dataVersion = () =>
        (
          requireFixtureValue(observer).prepare("PRAGMA data_version").get() as {
            data_version: number;
          }
        ).data_version;
      let version = dataVersion();
      let durableCommits = 0;
      const observeCommit = () => {
        const next = dataVersion();
        if (next !== version) {
          durableCommits += 1;
        }
        version = next;
      };

      let depth = 0;
      let commits = 0;
      let standalone = 0;
      const storage = db;
      const measured: HistoryDatabase = {
        close: () => storage.close(),
        exec: (sql) => storage.exec(sql),
        prepare(sql) {
          const statement = storage.prepare(sql);
          return {
            all: (...args) => statement.all(...args),
            get: (...args) => statement.get(...args),
            run(...args) {
              const result = statement.run(...args);
              if (!depth) {
                standalone += 1;
                observeCommit();
              }
              if (cancel) {
                setImmediate(() => controller.abort());
              }
              return result;
            },
          };
        },
        transaction(work) {
          const result = storage.transaction(() => {
            depth += 1;
            try {
              const value = work();
              expect(value).not.toBeInstanceOf(Promise);
              return value;
            } finally {
              depth -= 1;
            }
          });
          commits += 1;
          observeCommit();
          return result;
        },
      };
      const resumed = await executeImport(
        measured,
        "host-a",
        { action: "resume" },
        [workspace],
        options,
      );
      expect(durableCommits).toBe(cancel ? 2 : 32);
      expect(resumed.reason).toBe(cancel ? "selection-changed" : "ok");
      expect(resumed.generation).toMatchObject({
        bytes: 0,
        candidates: 50,
        finished: cancel ? 1 : 32,
        omissions: cancel ? 1 : 32,
        state: "stopped",
      });
      expect(commits).toBe(cancel ? 1 : 32);
      // Only the interruption diagnostic may write outside the per-header transaction.
      expect(standalone).toBe(cancel ? 1 : 0);
      db.close();
      db = undefined;
      db = requireFixtureValue(await openHistoryDatabase(path));
      expect(
        db
          .prepare(
            "SELECT state,count(*) AS n FROM import_candidates GROUP BY state ORDER BY state",
          )
          .all(),
      ).toEqual([
        { n: cancel ? 1 : 32, state: "omitted" },
        { n: cancel ? 49 : 18, state: "pending" },
      ]);
      expect(db.prepare("SELECT bytes,omissions FROM import_generations").get()).toEqual({
        bytes: 0,
        omissions: cancel ? 1 : 32,
      });
      const canceled = await executeImport(db, "host-a", { action: "cancel" }, [workspace], {
        ...options,
        signal: new AbortController().signal,
      });
      expect(canceled.generation).toMatchObject({
        finished: cancel ? 1 : 32,
        omissions: cancel ? 1 : 32,
        state: "canceled",
      });
    } finally {
      observer?.close();
      db?.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);
