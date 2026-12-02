import { fail as missingValue } from "node:assert/strict";
import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createTasksStore, TasksPageCursorError } from "./db";
import type { CreatePresetInput } from "./db";

const setup = function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks-db-test" });
  const db = bb.storage.database();
  return { db, harness, store: createTasksStore(db) };
};

const createProject = function createProject(
  store: ReturnType<typeof createTasksStore>,
  prefix: string,
) {
  return store.createProject({
    color: "blue",
    name: `${prefix} project`,
    prefix,
  });
};

const cursorForEmptyArrayFilter = function cursorForEmptyArrayFilter(
  cursor: string,
  projectId: string,
  filter: "statuses" | "priorities" | "labelIds",
): string {
  const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8"));
  if (typeof decoded !== "object" || decoded === null) {
    throw new Error("expected an object cursor fixture");
  }
  const normalized = `{"projectId":${JSON.stringify(projectId)},"statuses":${filter === "statuses" ? "[]" : "null"},"priorities":${filter === "priorities" ? "[]" : "null"},"labelIds":${filter === "labelIds" ? "[]" : "null"},"activeOnly":false,"parentTaskId":{"specified":false,"value":null},"search":null,"sort":"manual"}`;
  const query = createHash("sha256").update(normalized).digest("base64url");
  return Buffer.from(JSON.stringify({ ...decoded, query }), "utf-8").toString("base64url");
};

describe("tasks storage", () => {
  it("initializes its versioned schema idempotently", async () => {
    const { db, harness } = setup();
    try {
      createTasksStore(db);
      expect(
        db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM schema_version").get()
          ?.count,
      ).toBe(14);
    } finally {
      await harness.dispose();
    }
  });

  it("migrates existing presets to the project-default environment", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version IN (3, 6, 11);
        DROP TABLE presets;
        CREATE TABLE presets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          reasoning_level TEXT NOT NULL,
          permission_mode TEXT NOT NULL,
          instructions TEXT NOT NULL,
          builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
          created_at TEXT NOT NULL
        );
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES (
          '01J00000000000000000000000', 'Legacy', 'codex', 'gpt-5', 'high',
          'full', '', 0, '2026-07-15T00:00:00.000Z'
        );
      `);

      const migrated = createTasksStore(db).getPreset("01J00000000000000000000000");

      expect(migrated).toMatchObject({
        baseBranch: null,
        environmentKind: "project-default",
        machineId: null,
        serviceTier: null,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("preserves legacy presets while allowing provider-defined service tiers", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version = 11;
        DROP TABLE presets;
        CREATE TABLE presets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          reasoning_level TEXT NOT NULL,
          permission_mode TEXT NOT NULL,
          instructions TEXT NOT NULL,
          builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
          created_at TEXT NOT NULL,
          environment_kind TEXT NOT NULL DEFAULT 'project-default'
            CHECK (environment_kind IN ('project-default', 'new-worktree')),
          base_branch TEXT,
          machine_id TEXT,
          service_tier TEXT CHECK (service_tier IN ('default', 'fast'))
        );
        INSERT INTO presets VALUES
          ('01J00000000000000000000000', 'Legacy fast', 'codex', 'gpt-5', 'high',
           'full', 'Keep instructions', 1, '2026-07-15T00:00:00.000Z',
           'new-worktree', 'main', 'host_1', 'fast'),
          ('01J00000000000000000000001', 'Legacy default', 'codex', 'gpt-5', 'medium',
           'auto', '', 0, '2026-07-15T00:00:00.000Z', 'project-default', NULL, NULL, 'default'),
          ('01J00000000000000000000002', 'Legacy unset', 'codex', 'gpt-5', 'low',
           'accept-edits', '', 0, '2026-07-15T00:00:00.000Z', 'project-default', NULL, NULL, NULL);
      `);
      const before = db.prepare("SELECT * FROM presets ORDER BY id").all();
      const store = createTasksStore(db);
      expect(db.prepare("SELECT * FROM presets ORDER BY id").all()).toEqual(before);
      const preset =
        store.getPreset("01J00000000000000000000000") ?? missingValue("Expected a non-null value");
      expect(store.updatePreset(preset.id, { serviceTier: "priority" })?.serviceTier).toBe(
        "priority",
      );
      createTasksStore(db);
      expect(store.getPreset(preset.id)?.serviceTier).toBe("priority");
      expect(() =>
        db.prepare("UPDATE presets SET service_tier = '' WHERE id = ?").run(preset.id),
      ).toThrow();
      expect(() => store.createPreset({ ...preset, name: "legacy FAST" })).toThrow();
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      await harness.dispose();
    }
  });

  it("migrates retired preset permission modes to Accept Edits", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version = 5;
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES
          (
            '01J00000000000000000000001', 'Legacy readonly', 'codex',
            'gpt-5', 'high', 'readonly', '', 0,
            '2026-07-15T00:00:00.000Z'
          ),
          (
            '01J00000000000000000000002', 'Legacy workspace', 'codex',
            'gpt-5', 'high', 'workspace-write', '', 0,
            '2026-07-15T00:00:00.000Z'
          );
      `);

      const modes = createTasksStore(db)
        .listPresets()
        .filter((preset) => preset.name.startsWith("Legacy "))
        .map((preset) => preset.permissionMode);

      expect(modes).toEqual(["accept-edits", "accept-edits"]);
    } finally {
      await harness.dispose();
    }
  });

  it("normalizes legacy image flags to the safe raster MIME allowlist", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "IMG");
      const task = store.createTask({
        projectId: project.id,
        title: "Legacy attachment",
      });
      const svg = store.createAttachment({
        blobPath: "blobs/svg/active.svg",
        fileName: "active.svg",
        isImage: true,
        mime: "image/svg+xml",
        sizeBytes: 1,
        taskId: task.id,
      });
      const png = store.createAttachment({
        blobPath: "blobs/png/safe.png",
        fileName: "safe.png",
        isImage: false,
        mime: "image/png",
        sizeBytes: 1,
        taskId: task.id,
      });
      db.prepare("DELETE FROM schema_version WHERE version = 2").run();

      createTasksStore(db);

      expect(store.getAttachment(svg.id)?.isImage).toBe(false);
      expect(store.getAttachment(png.id)?.isImage).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it("reports what a folder delete unfiled and nothing for a missing folder", async () => {
    const { harness, store } = setup();
    try {
      const parent = store.createFolder({ name: "Parent" });
      const child = store.createFolder({
        name: "Child",
        parentFolderId: parent.id,
      });
      const other = store.createFolder({ name: "Other" });
      const filed = store.createProject({
        color: "blue",
        folderId: parent.id,
        name: "Filed",
        prefix: "FIL",
      });
      const elsewhere = store.createProject({
        color: "blue",
        folderId: other.id,
        name: "Elsewhere",
        prefix: "ELS",
      });
      const task = store.createTask({
        projectId: filed.id,
        title: "Survives",
      });

      expect(store.deleteFolder(parent.id)).toEqual({
        deleted: true,
        movedFolderIds: [child.id],
        movedProjectIds: [filed.id],
      });
      expect(store.getFolder(child.id)?.parentFolderId).toBeNull();
      expect(store.getProject(filed.id)?.folderId).toBeNull();
      expect(store.getProject(elsewhere.id)?.folderId).toBe(other.id);
      expect(store.getTask(task.id)?.projectId).toBe(filed.id);

      expect(store.deleteFolder(parent.id)).toEqual({
        deleted: false,
        movedFolderIds: [],
        movedProjectIds: [],
      });
    } finally {
      await harness.dispose();
    }
  });

  it("allocates sequential per-project task keys transactionally", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "TSK");
      const first = store.createTask({ projectId: project.id, title: "First" });
      const second = store.createTask({
        projectId: project.id,
        title: "Second",
      });

      expect([first.key, second.key]).toEqual(["TSK-1", "TSK-2"]);
      expect(store.getProject(project.id)?.nextTaskNumber).toBe(3);
    } finally {
      await harness.dispose();
    }
  });

  it("enforces one level of sub-tasks in both directions", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "SUB");
      const root = store.createTask({ projectId: project.id, title: "Root" });
      const child = store.createTask({
        parentTaskId: root.id,
        projectId: project.id,
        title: "Child",
      });

      expect(() =>
        store.createTask({
          parentTaskId: child.id,
          projectId: project.id,
          title: "Grandchild",
        }),
      ).toThrow("Tasks support at most one level of sub-tasks");

      const secondRoot = store.createTask({
        projectId: project.id,
        title: "Second root",
      });
      store.createTask({
        parentTaskId: secondRoot.id,
        projectId: project.id,
        title: "Second child",
      });
      expect(() => store.updateTask(secondRoot.id, { parentTaskId: root.id })).toThrow(
        "A task with sub-tasks cannot itself become a sub-task",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("combines status, label, and active-thread filters in SQL", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "FLT");
      const label = store.createLabel({
        color: "red",
        name: "Bug",
        projectId: project.id,
      });
      const active = store.createTask({
        priority: "high",
        projectId: project.id,
        status: "todo",
        title: "Active match",
      });
      const inactive = store.createTask({
        priority: "high",
        projectId: project.id,
        status: "todo",
        title: "Inactive",
      });
      const wrongStatus = store.createTask({
        priority: "high",
        projectId: project.id,
        status: "done",
        title: "Done active",
      });
      for (const task of [active, inactive, wrongStatus]) {
        store.addTaskLabel(task.id, label.id);
      }
      for (const task of [active, wrongStatus]) {
        store.upsertTaskThread({
          liveStatus: "working",
          presetName: "Default",
          taskId: task.id,
          threadId: `thr_${task.number}`,
          title: task.title,
        });
      }

      expect(
        store.listTasks({
          activeOnly: true,
          labelIds: [label.id],
          priorities: ["high"],
          projectId: project.id,
          statuses: ["todo"],
        }),
      ).toEqual([active]);
    } finally {
      await harness.dispose();
    }
  });

  it("finds all search terms without requiring their input order", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "SRC");
      const matching = store.createTask({
        projectId: project.id,
        title: "Deployment readiness review",
      });
      store.createTask({
        projectId: project.id,
        title: "Deployment schedule",
      });
      store.createTask({
        projectId: project.id,
        title: "Readiness checklist",
      });

      const matchingKeys = (search: string) =>
        store.listTasks({ projectId: project.id, search }).map((task) => task.key);

      expect(matchingKeys("deployment readiness")).toEqual([matching.key]);
      expect(matchingKeys("readiness deployment")).toEqual([matching.key]);
    } finally {
      await harness.dispose();
    }
  });

  it("traverses deterministic filtered and sorted keyset pages without gaps", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "PAG");
      const bug = store.createLabel({
        color: "red",
        name: "Bug",
        projectId: project.id,
      });
      const fixtures = [
        { dueDate: "2026-08-03", priority: "low" as const, title: "Low later" },
        { dueDate: null, priority: "urgent" as const, title: "Urgent undated" },
        {
          dueDate: "2026-08-01",
          priority: "high" as const,
          title: "High soon",
        },
        {
          dueDate: "2026-08-02",
          priority: "high" as const,
          title: "High later",
        },
        {
          dueDate: "2026-07-01",
          priority: "urgent" as const,
          title: "Ignored",
        },
      ].map((fixture, index) =>
        store.createTask({
          dueDate: fixture.dueDate,
          priority: fixture.priority,
          projectId: project.id,
          status: index === 4 ? "done" : "todo",
          title: fixture.title,
        }),
      );
      for (const task of fixtures.slice(0, 4)) {
        store.addTaskLabel(task.id, bug.id);
      }

      const collect = (sort: "manual" | "priority" | "due") => {
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
          const page = store.listTasksPage({
            labelIds: [bug.id],
            limit: 1,
            priorities: ["urgent", "high", "low"],
            projectId: project.id,
            search: "later",
            sort,
            statuses: ["todo"],
            ...(cursor === undefined ? {} : { cursor }),
          });
          keys.push(...page.tasks.map((task) => task.key));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        return keys;
      };

      expect(collect("manual")).toEqual([
        (fixtures[0] ?? missingValue("Expected fixtures[0]")).key,
        (fixtures[3] ?? missingValue("Expected fixtures[3]")).key,
      ]);
      expect(collect("priority")).toEqual([
        (fixtures[3] ?? missingValue("Expected fixtures[3]")).key,
        (fixtures[0] ?? missingValue("Expected fixtures[0]")).key,
      ]);
      expect(collect("due")).toEqual([
        (fixtures[3] ?? missingValue("Expected fixtures[3]")).key,
        (fixtures[0] ?? missingValue("Expected fixtures[0]")).key,
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("invalidates cursors after tasks are added, removed, reordered, or updated", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "MUT");
      const tasks = Array.from({ length: 5 }, (_, index) =>
        store.createTask({
          projectId: project.id,
          status: "todo",
          title: `Task ${index + 1}`,
        }),
      );
      const firstCursor = () => {
        const cursor = store.listTasksPage({
          limit: 2,
          projectId: project.id,
        }).nextCursor;
        expect(cursor).not.toBeNull();
        if (cursor === null) {
          throw new Error("expected another task page");
        }
        return cursor;
      };
      const expectStale = (cursor: string) => {
        try {
          store.listTasksPage({ cursor, limit: 2, projectId: project.id });
          throw new Error("expected stale cursor failure");
        } catch (error) {
          if (!(error instanceof TasksPageCursorError)) {
            throw error;
          }
          expect(error.code).toBe("stale_cursor");
        }
      };

      let cursor = firstCursor();
      store.createTask({
        projectId: project.id,
        status: "todo",
        title: "Added",
      });
      expectStale(cursor);

      cursor = firstCursor();
      store.deleteTask((tasks[4] ?? missingValue("Expected tasks[4]")).id);
      expectStale(cursor);

      cursor = firstCursor();
      store.updatePosition((tasks[3] ?? missingValue("Expected tasks[3]")).id, {
        afterTaskId: null,
        beforeTaskId: null,
        status: "in_progress",
      });
      expectStale(cursor);

      cursor = firstCursor();
      store.updateTask((tasks[2] ?? missingValue("Expected tasks[2]")).id, { title: "Updated" });
      expectStale(cursor);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects cursors reused with different filters or sorting", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "CUR");
      for (let index = 0; index < 3; index += 1) {
        store.createTask({
          projectId: project.id,
          status: "todo",
          title: `Task ${index + 1}`,
        });
      }
      const cursor = store.listTasksPage({
        limit: 1,
        projectId: project.id,
        statuses: ["todo"],
      }).nextCursor;
      if (cursor === null) {
        throw new Error("expected another task page");
      }

      expect(() =>
        store.listTasksPage({
          cursor,
          limit: 1,
          projectId: project.id,
          statuses: ["done"],
        }),
      ).toThrow("does not match the current filters");
      expect(() =>
        store.listTasksPage({
          cursor,
          limit: 1,
          projectId: project.id,
          sort: "due",
          statuses: ["todo"],
        }),
      ).toThrow("does not match --sort");
    } finally {
      await harness.dispose();
    }
  });

  it("validates invalid, mismatched, and stale cursors for empty array filters", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "EMP");
      for (let index = 0; index < 3; index += 1) {
        store.createTask({
          projectId: project.id,
          status: "todo",
          title: `Task ${index + 1}`,
        });
      }
      const cursor = store.listTasksPage({
        limit: 1,
        projectId: project.id,
        statuses: ["todo"],
      }).nextCursor;
      if (cursor === null) {
        throw new Error("expected another task page");
      }

      const filters = ["statuses", "priorities", "labelIds"] as const;
      const matchingCursors = new Map(
        filters.map((filter) => [filter, cursorForEmptyArrayFilter(cursor, project.id, filter)]),
      );
      for (const filter of filters) {
        const emptyFilter = { [filter]: [] };
        expect(
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor: matchingCursors.get(filter),
          }),
        ).toEqual({ nextCursor: null, tasks: [] });
        expect(() =>
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor: "not-a-cursor",
          }),
        ).toThrow("invalid task-list cursor");
        expect(() =>
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor,
          }),
        ).toThrow("does not match the current filters");
      }
      expect(() =>
        store.listTasksPage({
          limit: 0,
          projectId: project.id,
          statuses: [],
        }),
      ).toThrow("Task page limit must be an integer");

      store.createTask({
        projectId: project.id,
        status: "todo",
        title: "Mutation",
      });
      for (const filter of filters) {
        expect(() =>
          store.listTasksPage({
            cursor: matchingCursors.get(filter),
            projectId: project.id,
            [filter]: [],
          }),
        ).toThrow("task-list data changed after this cursor was issued");
      }
    } finally {
      await harness.dispose();
    }
  });

  it("uses fractional midpoints and renormalizes exhausted gaps", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "ORD");
      const first = store.createTask({
        projectId: project.id,
        status: "todo",
        title: "First",
      });
      const second = store.createTask({
        projectId: project.id,
        status: "todo",
        title: "Second",
      });
      const moved = store.createTask({
        projectId: project.id,
        status: "todo",
        title: "Moved",
      });
      const setPosition = db.prepare<[number, string]>(
        "UPDATE tasks SET position = ? WHERE id = ?",
      );
      setPosition.run(1, first.id);
      setPosition.run(1 + 1e-12, second.id);

      const reordered = store.updatePosition(moved.id, {
        afterTaskId: second.id,
        beforeTaskId: first.id,
        status: "todo",
      });
      const tasks = store.listTasks({
        projectId: project.id,
        statuses: ["todo"],
      });

      expect(tasks.map((task) => task.id)).toEqual([first.id, moved.id, second.id]);
      expect(tasks.map((task) => task.position)).toEqual([1024, 1536, 2048]);
      expect(reordered.position).toBe(1536);
    } finally {
      await harness.dispose();
    }
  });

  it("lists live task threads before terminal ones, newest first", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "THR");
      const task = store.createTask({ projectId: project.id, title: "Work" });
      const setAttachedAt = db.prepare<[string, string]>(
        "UPDATE task_threads SET attached_at = ? WHERE id = ?",
      );
      const attach = (
        threadId: string,
        liveStatus: "idle" | "working" | "failed" | "completed",
        attachedAt: string,
      ) => {
        const row = store.upsertTaskThread({
          liveStatus,
          presetName: "Attached",
          taskId: task.id,
          threadId,
          title: threadId,
        });
        setAttachedAt.run(attachedAt, row.id);
      };
      attach("thr_dead_first", "failed", "2026-07-15T09:00:00.000Z");
      attach("thr_live_old", "idle", "2026-07-15T10:00:00.000Z");
      attach("thr_dead_later", "completed", "2026-07-15T11:00:00.000Z");
      attach("thr_live_new", "working", "2026-07-15T12:00:00.000Z");

      expect(store.listTaskThreads(task.id).map((thread) => thread.threadId)).toEqual([
        "thr_live_new",
        "thr_live_old",
        "thr_dead_later",
        "thr_dead_first",
      ]);

      const detached = store.getTaskThreadByThreadId(task.id, "thr_dead_first");
      expect(store.deleteTaskThread((detached ?? missingValue("Expected detached")).id)).toBe(true);
      expect(store.listTaskThreads(task.id).map((thread) => thread.threadId)).toEqual([
        "thr_live_new",
        "thr_live_old",
        "thr_dead_later",
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("lists the tasks linked to a thread, earliest link first", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "LNK");
      const earlier = store.createTask({ projectId: project.id, title: "B" });
      const later = store.createTask({ projectId: project.id, title: "A" });
      const elsewhere = store.createTask({ projectId: project.id, title: "C" });
      const setAttachedAt = db.prepare<[string, string]>(
        "UPDATE task_threads SET attached_at = ? WHERE id = ?",
      );
      const attach = (taskId: string, threadId: string, attachedAt: string) => {
        const row = store.upsertTaskThread({
          liveStatus: "working",
          presetName: "Attached",
          taskId,
          threadId,
          title: threadId,
        });
        setAttachedAt.run(attachedAt, row.id);
      };
      attach(later.id, "thr_shared", "2026-07-15T11:00:00.000Z");
      attach(earlier.id, "thr_shared", "2026-07-15T10:00:00.000Z");
      attach(elsewhere.id, "thr_other", "2026-07-15T09:00:00.000Z");

      expect(store.listTasksForThread("thr_shared")).toEqual([earlier, later]);
      expect(store.listTasksForThread("thr_none")).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects duplicate preset names", async () => {
    const { harness, store } = setup();
    try {
      const preset: CreatePresetInput = {
        baseBranch: null,
        environmentKind: "project-default",
        instructions: "Work the task.",
        machineId: null,
        modelId: "gpt-5",
        name: "Default",
        permissionMode: "accept-edits",
        providerId: "openai",
        reasoningLevel: "high",
        serviceTier: null,
      };
      store.createPreset(preset);
      expect(() => store.createPreset(preset)).toThrow(/UNIQUE constraint failed: presets.name/u);
    } finally {
      await harness.dispose();
    }
  });
});
