import { fail as missingValue } from "node:assert/strict";
import type * as Attachments from "../attachments";
import { isUtf8 } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path2 from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";

import { createStore } from "../api";
import plugin from "../server";
import { registerTasksCli } from "./index";
import { mockPrStatusRpc } from "../test-fixtures.js";

const { dirname, join } = path2;

type FileReadFixture = Pick<
  Awaited<ReturnType<BbPluginApi["sdk"]["files"]["read"]>>,
  "content" | "contentEncoding" | "path" | "sizeBytes"
>;
type FileWriteEncoding = Pick<
  Parameters<BbPluginApi["sdk"]["files"]["write"]>[0],
  "contentEncoding"
>;

vi.mock("../attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof Attachments>();
  const saveAttachmentFromBytes: typeof actual.saveAttachmentFromBytes = (store, bytes, options) =>
    Promise.try(() => {
      if (options.fileName === "boom.bin") {
        throw new Error("simulated blob write failure");
      }
      return actual.saveAttachmentFromBytes(store, bytes, options);
    });
  return { ...actual, saveAttachmentFromBytes };
});

const localFilesSdk = function localFilesSdk() {
  return {
    read: async ({ path }: { path: string }) => {
      const stats = await stat(path).catch(() => null);
      if (!stats?.isFile()) {
        throw new Error(`Path does not exist: ${path}`);
      }
      if (stats.size > 25 * 1024 * 1024) {
        throw new Error(`File size ${stats.size} bytes exceeds the 25 MB limit`);
      }
      const contents = await readFile(path);
      const contentEncoding: FileReadFixture["contentEncoding"] = isUtf8(contents)
        ? "utf8"
        : "base64";
      return {
        content: contents.toString(contentEncoding),
        contentEncoding,
        path,
        sizeBytes: stats.size,
      };
    },
    write: async ({
      path,
      content,
      contentEncoding,
      createParents,
    }: FileWriteEncoding & {
      path: string;
      content: string;
      contentEncoding?: "utf8" | "base64";
      createParents?: boolean;
    }) => {
      if (createParents) {
        await mkdir(dirname(path), { recursive: true });
      }
      await writeFile(path, Buffer.from(content, contentEncoding ?? "utf-8"));
      return { outcome: "written", path };
    },
  };
};

const stdout = function stdout(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): string {
  expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
  return result.stdout;
};

describe("bb tasks CLI", () => {
  it("lists seed-demo in help while retaining the explicit confirmation guard", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    expect(stdout(await harness.runCli(["--help"]))).toMatch(
      /bb tasks seed-demo\s+Create sample folders, projects, labels, tasks/u,
    );
    await expect(harness.runCli(["seed-demo"])).resolves.toMatchObject({
      exitCode: 1,
      stderr: "seed-demo creates sample data; re-run with --yes\n",
    });
    expect(stdout(await harness.runCli(["seed-demo", "--help"]))).toContain("--yes");

    await harness.dispose();
  });

  it("reports the blank project name before the blank color", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    try {
      await expect(
        harness.runCli(["project", "create", "--name", " ", "--color", " ", "--prefix", "ABC"]),
      ).resolves.toMatchObject({ exitCode: 1, stderr: "name: must not be blank\n" });
    } finally {
      await harness.dispose();
    }
  });

  it("runs create, list, show, update through case-insensitive key addressing", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        providers: {
          list: () => Promise.resolve([{ displayName: "Codex", id: "codex", logoUrl: null }]),
        },
        threads: {
          get: (input) =>
            Promise.try(
              ({ threadId }) =>
                makeThreadResponse({
                  id: threadId,
                  providerId: "codex",
                  title: "CLI provider worker",
                }),
              input,
            ),
        },
      },
    });
    await plugin(bb);

    const projectResult = await harness.runCli([
      "project",
      "create",
      "--name",
      "CLI Project",
      "--prefix",
      "CLI",
      "--json",
    ]);
    const projectPayload = JSON.parse(stdout(projectResult));
    expect(projectPayload).toMatchObject({
      project: { name: "CLI Project", prefix: "CLI" },
    });

    const labelResult = await harness.runCli([
      "label",
      "create",
      "--project",
      "cli",
      "--name",
      "Backend",
      "--json",
    ]);
    expect(JSON.parse(stdout(labelResult))).toMatchObject({
      label: { name: "Backend", projectId: projectPayload.project.id },
    });

    const createResult = await harness.runCli([
      "create",
      "--project",
      "cli",
      "--title",
      "Ship the canonical CLI",
      "--description",
      "Created from the test harness.",
      "--priority",
      "medium",
      "--label",
      "Backend",
      "--json",
    ]);
    const createPayload = JSON.parse(stdout(createResult));
    expect(createPayload).toMatchObject({
      task: {
        key: "CLI-1",
        priority: "medium",
        title: "Ship the canonical CLI",
      },
    });

    const listResult = await harness.runCli(["list", "--project", "CLI"]);
    expect(stdout(listResult)).toContain(
      "KEY    STATUS   PRIORITY  DUE  TITLE                   LABELS   AGENTS",
    );
    expect(listResult.stdout).toContain(
      "CLI-1  backlog  medium    -    Ship the canonical CLI  Backend  0",
    );

    const showResult = await harness.runCli(["show", "cli-1", "--json"]);
    const showPayload = JSON.parse(stdout(showResult));
    expect(showPayload).toMatchObject({
      attachments: [],
      labels: [{ name: "Backend" }],
      project: { prefix: "CLI" },
      subtasks: [],
      task: { id: createPayload.task.id, key: "CLI-1" },
      taskThreads: [],
    });
    expect(showResult.stdout).toContain(
      `"task":{"id":"${createPayload.task.id}","projectId":"${projectPayload.project.id}","number":1,"key":"CLI-1"`,
    );

    const updateResult = await harness.runCli([
      "update",
      "cli-1",
      "--status",
      "in_progress",
      "--priority",
      "high",
      "--due",
      "2026-07-20",
      "--json",
    ]);
    expect(JSON.parse(stdout(updateResult))).toMatchObject({
      task: {
        dueDate: "2026-07-20",
        id: createPayload.task.id,
        priority: "high",
        status: "in_progress",
      },
    });

    const updatedShow = JSON.parse(
      stdout(await harness.runCli(["show", createPayload.task.id, "--json"])),
    );
    expect(updatedShow).not.toHaveProperty("comments");

    const updatedShowTable = stdout(await harness.runCli(["show", createPayload.task.id]));
    expect(updatedShowTable).not.toContain("Comments");
    await harness.dispose();
  });

  it("assigns and promotes task parents by key or ID with stable JSON output", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    stdout(await harness.runCli(["project", "create", "--name", "Hierarchy", "--prefix", "HIER"]));
    const parent = JSON.parse(
      stdout(await harness.runCli(["create", "--project", "HIER", "--title", "Parent", "--json"])),
    ).task;
    const child = JSON.parse(
      stdout(await harness.runCli(["create", "--project", "HIER", "--title", "Child", "--json"])),
    ).task;

    const assignedByKey = JSON.parse(
      stdout(
        await harness.runCli(["update", child.key, "--parent", parent.key.toLowerCase(), "--json"]),
      ),
    );
    expect(assignedByKey).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: parent.id,
      }),
    });

    const promoted = JSON.parse(
      stdout(await harness.runCli(["update", child.id, "--no-parent", "--json"])),
    );
    expect(promoted).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: null,
      }),
    });

    const assignedById = JSON.parse(
      stdout(await harness.runCli(["update", child.key, "--parent", parent.id, "--json"])),
    );
    expect(assignedById).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: parent.id,
      }),
    });

    await harness.dispose();
  });

  it("rejects conflicting or invalid parent updates without mutation", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    await Array.fromAsync(
      [
        { name: "Relationships", prefix: "REL" },
        { name: "Other project", prefix: "OTH" },
      ],
      async (project) => {
        stdout(
          await harness.runCli([
            "project",
            "create",
            "--name",
            project.name,
            "--prefix",
            project.prefix,
          ]),
        );
      },
    );
    const taskInputs: {
      project: string;
      title: string;
      parent?: string;
    }[] = [
      { project: "REL", title: "Root" },
      { parent: "REL-1", project: "REL", title: "Nested child" },
      { project: "REL", title: "Movable root" },
      { parent: "REL-3", project: "REL", title: "Movable child" },
      { project: "OTH", title: "Other root" },
    ];
    await Array.fromAsync(taskInputs, async (taskInput) => {
      stdout(
        await harness.runCli([
          "create",
          "--project",
          taskInput.project,
          "--title",
          taskInput.title,
          ...(taskInput.parent ? ["--parent", taskInput.parent] : []),
        ]),
      );
    });

    const conflicting = await harness.runCli([
      "update",
      "REL-3",
      "--parent",
      "REL-1",
      "--no-parent",
    ]);
    expect(conflicting).toMatchObject({ exitCode: 1, stdout: "" });
    expect(conflicting.stderr).toContain("--parent and --no-parent cannot be combined");
    expect(conflicting.stderr).toContain("Usage:\n  bb tasks update <key-or-id>");
    await expect(harness.runCli(["update", "REL-3"])).resolves.toEqual({
      exitCode: 1,
      stderr: "no task changes were provided\n",
      stdout: "",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-3"])).resolves.toEqual({
      exitCode: 1,
      stderr: "A task cannot be its own parent\n",
      stdout: "",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "OTH-1"])).resolves.toEqual({
      exitCode: 1,
      stderr: "A sub-task must belong to the same project as its parent\n",
      stdout: "",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-2"])).resolves.toEqual({
      exitCode: 1,
      stderr: "Tasks support at most one level of sub-tasks\n",
      stdout: "",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-1"])).resolves.toEqual({
      exitCode: 1,
      stderr: "A task with sub-tasks cannot itself become a sub-task\n",
      stdout: "",
    });

    const unchanged = JSON.parse(stdout(await harness.runCli(["show", "REL-3", "--json"])));
    expect(unchanged.task).toMatchObject({
      key: "REL-3",
      parentTaskId: null,
    });
    expect(unchanged.subtasks).toEqual([
      expect.objectContaining({
        key: "REL-4",
        parentTaskId: unchanged.task.id,
      }),
    ]);

    await harness.dispose();
  });

  it("sorts list output by priority or due date and rejects unknown sorts", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    stdout(
      await harness.runCli(["project", "create", "--name", "Sorted", "--prefix", "SRT", "--json"]),
    );
    const seed = [
      { args: [], title: "No priority" },
      {
        args: ["--priority", "high", "--due", "2026-08-01"],
        title: "High later",
      },
      {
        args: ["--priority", "high", "--due", "2026-07-20"],
        title: "High soon",
      },
      { args: ["--priority", "urgent"], title: "Urgent undated" },
    ];
    await Array.fromAsync(seed, async (task) => {
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "SRT",
          "--title",
          task.title,
          ...task.args,
          "--json",
        ]),
      );
    });

    const byPriority = JSON.parse(
      stdout(await harness.runCli(["list", "--project", "SRT", "--sort", "priority", "--json"])),
    );
    expect(byPriority.tasks.map((task: { title: string }) => task.title)).toEqual([
      "Urgent undated",
      "High soon",
      "High later",
      "No priority",
    ]);

    const byDue = JSON.parse(
      stdout(await harness.runCli(["list", "--project", "SRT", "--sort", "due", "--json"])),
    );
    expect(byDue.tasks.map((task: { title: string }) => task.title)).toEqual([
      "High soon",
      "High later",
      "Urgent undated",
      "No priority",
    ]);

    const commaFiltered = JSON.parse(
      stdout(
        await harness.runCli([
          "list",
          "--project",
          "SRT",
          "--priority",
          "high,urgent",
          "--status",
          "backlog",
          "--json",
        ]),
      ),
    );
    expect(commaFiltered.tasks.map((task: { title: string }) => task.title).toSorted()).toEqual([
      "High later",
      "High soon",
      "Urgent undated",
    ]);

    const invalid = await harness.runCli(["list", "--sort", "sideways"]);
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr).toContain(
      "invalid value 'sideways' for --sort. Expected one of: manual, priority, due",
    );

    await harness.dispose();
  });

  it("traverses a project whose former single JSON response exceeds 64 KiB", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Large project",
      prefix: "BIG",
    });
    for (let index = 0; index < 180; index += 1) {
      store.tasks.createTask({
        description: `Regression payload ${index} ${"x".repeat(512)}`,
        priority: index % 3 === 0 ? "high" : "none",
        projectId: project.id,
        status: index % 2 === 0 ? "todo" : "in_progress",
        title: `Large task ${String(index + 1).padStart(3, "0")}`,
      });
    }
    expect(
      Buffer.byteLength(
        JSON.stringify({
          tasks: store.tasks.listTasks({ projectId: project.id }),
        }),
        "utf-8",
      ),
    ).toBeGreaterThan(64 * 1024);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pageCount = 0;
    {
      const runStep = async () => {
        const result = await harness.runCli([
          "list",
          "--project",
          "BIG",
          "--sort",
          "priority",
          "--limit",
          "37",
          ...(cursor === null ? [] : ["--cursor", cursor]),
          "--json",
        ]);
        const page = JSON.parse(stdout(result)) as {
          tasks: { id: string }[];
          nextCursor: string | null;
          limit: number;
        };
        expect(page.limit).toBe(37);
        expect(page.tasks.length).toBeLessThanOrEqual(37);
        for (const task of page.tasks) {
          expect(seen.has(task.id)).toBe(false);
          seen.add(task.id);
        }
        cursor = page.nextCursor;
        pageCount += 1;
      };
      for await (const _ of (async function* paginateTasks() {
        for (;;) {
          yield runStep();
          if (cursor === null) {
            return;
          }
        }
      })()) {
        continue;
      }
    }

    expect(pageCount).toBe(5);
    expect(seen.size).toBe(180);

    const human = stdout(await harness.runCli(["list", "--project", "BIG", "--limit", "2"]));
    expect(human).toContain("More results are available.");
    expect(human).toContain("--limit 2 --cursor ");

    const invalidLimit = await harness.runCli(["list", "--project", "BIG", "--limit", "501"]);
    expect(invalidLimit.exitCode).toBe(1);
    expect(invalidLimit.stderr).toContain(
      "invalid value '501' for --limit. Expected an integer between 1 and 500",
    );

    await harness.dispose();
  });

  it("defaults create and list to the tracker project linked to CLI project context", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const context = { projectId: "proj_linked" };

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        context.projectId,
      ]),
    );
    const { task } = JSON.parse(
      stdout(
        await harness.runCli(["create", "--title", "Uses project context", "--json"], context),
      ),
    );
    expect(task).toMatchObject({
      key: "LINK-1",
      title: "Uses project context",
    });

    const listed = JSON.parse(stdout(await harness.runCli(["list", "--json"], context)));
    expect(listed.tasks).toEqual([expect.objectContaining({ agentsWorking: 0, id: task.id })]);

    const missing = await harness.runCli(["create", "--title", "No link"], {
      projectId: "proj_missing",
    });
    expect(missing).toMatchObject({
      exitCode: 1,
      stderr:
        "no tracker project is linked to BB project proj_missing; pass --project or link one with bb tasks project update\n",
      stdout: "",
    });

    await harness.dispose();
  });

  it("returns single-line friendly errors for invalid statuses and unknown keys", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Errors", "--prefix", "ERR"]));
    stdout(await harness.runCli(["create", "--project", "ERR", "--title", "Validate errors"]));

    const invalidStatus = await harness.runCli(["update", "ERR-1", "--status", "almost-done"]);
    expect(invalidStatus).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidStatus.stderr).toContain(
      "invalid value 'almost-done' for --status. Expected one of: backlog, todo, in_progress, in_review, done, canceled",
    );

    const invalidDueDate = await harness.runCli(["update", "ERR-1", "--due", "2026-02-31"]);
    expect(invalidDueDate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidDueDate.stderr).toContain("must be a valid calendar date in YYYY-MM-DD format");
    expect(invalidDueDate.stderr.trimEnd()).not.toContain("\n");

    await expect(harness.runCli(["show", "ERR-404"])).resolves.toEqual({
      exitCode: 1,
      stderr: "task not found: ERR-404\n",
      stdout: "",
    });

    await harness.dispose();
  });

  it("validates combined project and folder updates before mutating", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(
      await harness.runCli(["project", "create", "--name", "Atomic project", "--prefix", "ATOM"]),
    );
    stdout(await harness.runCli(["folder", "create", "--name", "Original folder"]));

    const invalidProjectUpdate = await harness.runCli([
      "project",
      "update",
      "ATOM",
      "--rename-prefix",
      "NEXT",
      "--link-bb-project",
      "not-a-project-id",
    ]);
    expect(invalidProjectUpdate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(
      JSON.parse(stdout(await harness.runCli(["project", "show", "ATOM", "--json"]))).project,
    ).toMatchObject({ linkedBbProjectId: null, prefix: "ATOM" });

    await expect(
      harness.runCli([
        "folder",
        "update",
        "Original folder",
        "--name",
        "Partially renamed",
        "--parent",
        "Missing parent",
      ]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "folder not found: Missing parent\n",
    });
    const { folders } = JSON.parse(stdout(await harness.runCli(["folder", "list", "--json"])));
    expect(folders).toEqual([
      expect.objectContaining({
        name: "Original folder",
        parentFolderId: null,
      }),
    ]);

    await harness.dispose();
  });

  it("deletes a folder by name or id and unfiles its projects and subfolders", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const parent = JSON.parse(
      stdout(await harness.runCli(["folder", "create", "--name", "Parent", "--json"])),
    ).folder;
    const child = JSON.parse(
      stdout(
        await harness.runCli([
          "folder",
          "create",
          "--name",
          "Child",
          "--parent",
          "Parent",
          "--json",
        ]),
      ),
    ).folder;
    const { project } = JSON.parse(
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Filed project",
          "--prefix",
          "FILED",
          "--folder",
          "Parent",
          "--json",
        ]),
      ),
    );
    const { task } = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "FILED",
          "--title",
          "Survives folder delete",
          "--json",
        ]),
      ),
    );

    await expect(harness.runCli(["folder", "delete", "Missing"])).resolves.toEqual({
      exitCode: 1,
      stderr: "folder not found: Missing\n",
      stdout: "",
    });
    await expect(harness.runCli(["folder", "delete"])).resolves.toMatchObject({
      exitCode: 1,
      stdout: "",
    });

    const deleted = JSON.parse(
      stdout(await harness.runCli(["folder", "delete", "parent", "--json"])),
    );
    expect(deleted).toMatchObject({
      deleted: true,
      folder: { id: parent.id, name: "Parent" },
      movedFolderIds: [child.id],
      movedProjectIds: [project.id],
    });

    expect(JSON.parse(stdout(await harness.runCli(["folder", "list", "--json"]))).folders).toEqual([
      expect.objectContaining({ id: child.id, parentFolderId: null }),
    ]);
    const shown = JSON.parse(stdout(await harness.runCli(["project", "show", "FILED", "--json"])));
    expect(Object.keys(shown)).toEqual(["project", "folder"]);
    expect(shown.project).toMatchObject({ folderId: null, id: project.id });
    expect(
      JSON.parse(stdout(await harness.runCli(["show", task.key, "--json"]))).task,
    ).toMatchObject({ id: task.id });

    expect(stdout(await harness.runCli(["folder", "delete", child.id]))).toBe(
      "Deleted folder Child",
    );
    await expect(harness.runCli(["folder", "delete", child.id])).resolves.toMatchObject({
      exitCode: 1,
      stderr: `folder not found: ${child.id}\n`,
    });

    await harness.dispose();
  });

  it("fails folder delete when another client removed the folder first", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    const racingStore = {
      ...store,
      tasks: {
        ...store.tasks,
        deleteFolder(id: string) {
          store.tasks.deleteFolder(id);
          return store.tasks.deleteFolder(id);
        },
      },
    };
    registerTasksCli(bb, racingStore, { name: "tasks", version: "test" });
    const folder = store.tasks.createFolder({ name: "Racing" });

    const plain = await harness.runCli(["folder", "delete", "Racing"]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain("folder not found: Racing");

    store.tasks.createFolder({ name: "Racing" });
    const asJson = await harness.runCli(["folder", "delete", "Racing", "--json"]);
    expect(asJson.exitCode).toBe(1);
    expect(JSON.parse(asJson.stdout)).toEqual({
      error: {
        code: "folder_not_found",
        message: "folder not found: Racing (it was deleted by another client)",
      },
      ok: false,
    });
    expect(asJson.stderr).toContain("folder not found: Racing");
    expect(store.tasks.getFolder(folder.id)).toBeUndefined();

    await harness.dispose();
  });

  it.each(["fast", "priority"])(
    "creates, updates, lists, and deletes presets with tier %s",
    async (serviceTier) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: {
          hosts: {
            list: () =>
              Promise.resolve([
                { id: "host_air", name: "Sawyer Air" },
                { id: "host_box", name: "Build box" },
              ]),
          },
        },
      });
      await plugin(bb);

      const created = JSON.parse(
        stdout(
          await harness.runCli([
            "preset",
            "create",
            "--name",
            "CLI worker",
            "--provider",
            "codex",
            "--model",
            "gpt-5.6-sol",
            "--reasoning",
            "high",
            "--service-tier",
            serviceTier,
            "--permission",
            "accept-edits",
            "--environment",
            "worktree",
            "--base-branch",
            "main",
            "--machine",
            "Sawyer Air",
            "--instructions",
            "Start with the failing test.",
            "--json",
          ]),
        ),
      ).preset;
      expect(created).toMatchObject({
        baseBranch: "main",
        builtin: false,
        environmentKind: "new-worktree",
        machineId: "host_air",
        modelId: "gpt-5.6-sol",
        name: "CLI worker",
        permissionMode: "accept-edits",
        providerId: "codex",
        reasoningLevel: "high",
        serviceTier,
      });
      const shown = stdout(await harness.runCli(["preset", "show", "CLI worker"]));
      expect(shown).toContain("Environment   worktree");
      expect(shown).toContain("Base branch   main");
      expect(shown).toContain("Machine       host_air");
      expect(shown).toContain(`Service tier  ${serviceTier}`);

      const updated = JSON.parse(
        stdout(
          await harness.runCli([
            "preset",
            "update",
            "CLI worker",
            "--reasoning",
            "ultra",
            "--service-tier",
            "none",
            "--name",
            "CLI reviewer",
            "--environment",
            "project-default",
            "--json",
          ]),
        ),
      ).preset;
      expect(updated).toMatchObject({
        baseBranch: null,
        environmentKind: "project-default",
        id: created.id,
        machineId: null,
        name: "CLI reviewer",
        reasoningLevel: "ultra",
        serviceTier: null,
      });

      const listTable = stdout(await harness.runCli(["preset", "list"]));
      expect(listTable).toContain("ENVIRONMENT");
      expect(listTable).toContain("BASE BRANCH");
      expect(listTable).toContain("MACHINE");
      expect(listTable).toContain("SERVICE TIER");

      const listed = JSON.parse(stdout(await harness.runCli(["preset", "list", "--json"]))).presets;
      expect(listed).toEqual([expect.objectContaining({ id: created.id, name: "CLI reviewer" })]);

      expect(
        JSON.parse(stdout(await harness.runCli(["preset", "delete", "CLI reviewer", "--json"]))),
      ).toMatchObject({ deleted: true, preset: { id: created.id } });

      await harness.dispose();
    },
  );

  it("reports friendly preset target validation errors", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const required = [
      "preset",
      "create",
      "--name",
      "Invalid target",
      "--provider",
      "codex",
      "--model",
      "gpt-5.6-sol",
      "--reasoning",
      "high",
      "--permission",
      "full",
    ];

    const invalidEnvironment = await harness.runCli([...required, "--environment", "branch"]);
    expect(invalidEnvironment.exitCode).toBe(1);
    expect(invalidEnvironment.stderr).toContain(
      "invalid value 'branch' for --environment. Expected one of: project-default, worktree",
    );
    await expect(harness.runCli([...required, "--base-branch", "main"])).resolves.toMatchObject({
      exitCode: 1,
      stderr: "--base-branch requires --environment worktree\n",
    });
    await expect(harness.runCli([...required, "--machine", "missing"])).resolves.toMatchObject({
      exitCode: 1,
      stderr: "--machine requires --environment worktree\n",
    });

    await harness.dispose();
  });

  it("self-attaches through BB_THREAD_ID and lists the live thread status", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: () =>
            Promise.resolve({
              id: "thr_cli_self",
              status: "active",
              title: "CLI self attach",
              titleFallback: null,
            }),
          send: () => Promise.try(() => {}),
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Attach", "--prefix", "ATT"]));
    stdout(await harness.runCli(["create", "--project", "ATT", "--title", "Attach this worker"]));

    const previousThreadId = process.env.BB_THREAD_ID;
    process.env.BB_THREAD_ID = "thr_cli_self";
    try {
      expect(JSON.parse(stdout(await harness.runCli(["attach", "ATT-1", "--json"])))).toMatchObject(
        { task: { key: "ATT-1" }, threadId: "thr_cli_self" },
      );
    } finally {
      if (previousThreadId === undefined) {
        delete process.env.BB_THREAD_ID;
      } else {
        process.env.BB_THREAD_ID = previousThreadId;
      }
    }

    const threads = JSON.parse(stdout(await harness.runCli(["threads", "ATT-1", "--json"])));
    expect(threads.taskThreads).toEqual([
      expect.objectContaining({
        liveStatus: "working",
        presetName: "Attached",
        threadId: "thr_cli_self",
      }),
    ]);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    await harness.dispose();
  });

  it("detaches a thread with `bb tasks detach` and lists live threads first", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) => ({
                id: threadId,
                status: threadId === "thr_dead_worker" ? "error" : "idle",
                title: `Worker ${threadId}`,
                titleFallback: null,
              }),
              input,
            ),
          send: () => Promise.try(() => {}),
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Detach", "--prefix", "DET"]));
    stdout(await harness.runCli(["create", "--project", "DET", "--title", "Work"]));

    expect(stdout(await harness.runCli(["--help"]))).toMatch(
      /bb tasks detach\s+Detach an agent thread from a task/u,
    );

    stdout(await harness.runCli(["attach", "DET-1", "--thread", "thr_dead_worker"]));
    stdout(await harness.runCli(["attach", "DET-1", "--thread", "thr_live_worker"]));
    const listed = JSON.parse(stdout(await harness.runCli(["threads", "DET-1", "--json"])));
    expect(listed.taskThreads.map((thread: { threadId: string }) => thread.threadId)).toEqual([
      "thr_live_worker",
      "thr_dead_worker",
    ]);

    expect(stdout(await harness.runCli(["detach", "DET-1", "--thread", "thr_dead_worker"]))).toBe(
      "Detached thr_dead_worker from DET-1",
    );
    await expect(
      harness.runCli(["detach", "DET-1", "--thread", "thr_dead_worker"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "Thread thr_dead_worker is not attached to DET-1\n",
    });

    const previousThreadId = process.env.BB_THREAD_ID;
    process.env.BB_THREAD_ID = "thr_live_worker";
    try {
      expect(JSON.parse(stdout(await harness.runCli(["detach", "DET-1", "--json"])))).toMatchObject(
        { task: { key: "DET-1" }, threadId: "thr_live_worker" },
      );
      delete process.env.BB_THREAD_ID;
      await expect(harness.runCli(["detach", "DET-1"])).resolves.toMatchObject({
        exitCode: 1,
        stderr: "missing --thread and BB_THREAD_ID is not set\n",
      });
    } finally {
      if (previousThreadId === undefined) {
        delete process.env.BB_THREAD_ID;
      } else {
        process.env.BB_THREAD_ID = previousThreadId;
      }
    }
    expect(
      JSON.parse(stdout(await harness.runCli(["threads", "DET-1", "--json"]))).taskThreads,
    ).toEqual([]);

    await harness.dispose();
  });

  it("creates a task with --attach files after validating every source path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const notesPath = join(directory, "notes.txt");
    const pngPath = join(directory, "pixel.png");
    await writeFile(notesPath, "attach me at create\n", "utf-8");
    await writeFile(pngPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Attach", "--prefix", "ATT"]));

      const missing = await harness.runCli([
        "create",
        "--project",
        "att",
        "--title",
        "Broken attach",
        "--attach",
        join(directory, "missing.bin"),
      ]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("attachment source is not a file");

      const hugePath = join(directory, "huge.bin");
      await writeFile(hugePath, "");
      await truncate(hugePath, 25 * 1024 * 1024 + 1);
      const oversized = await harness.runCli([
        "create",
        "--project",
        "att",
        "--title",
        "Oversized attach",
        "--attach",
        hugePath,
      ]);
      expect(oversized.exitCode).toBe(1);
      expect(oversized.stderr).toContain("exceeds the 25 MB limit");

      expect(
        JSON.parse(stdout(await harness.runCli(["list", "--project", "att", "--json"]))).tasks,
      ).toEqual([]);

      const created = JSON.parse(
        stdout(
          await harness.runCli([
            "create",
            "--project",
            "att",
            "--title",
            "Starts with files",
            "--attach",
            notesPath,
            "--attach",
            pngPath,
            "--json",
          ]),
        ),
      );
      expect(created.task).toMatchObject({ key: "ATT-1" });
      expect(created.failedAttachments).toEqual([]);
      expect(created.attachments).toEqual([
        expect.objectContaining({
          fileName: "notes.txt",
          isImage: false,
          taskId: created.task.id,
        }),
        expect.objectContaining({
          fileName: "pixel.png",
          isImage: true,
          mime: "image/png",
          taskId: created.task.id,
        }),
      ]);

      const outputPath = join(directory, "roundtrip.txt");
      stdout(
        await harness.runCli(["attachment", "get", created.attachments[0].id, "--out", outputPath]),
      );
      expect(await readFile(outputPath, "utf-8")).toBe("attach me at create\n");
    } finally {
      await rm(directory, { force: true, recursive: true });
      await harness.dispose();
    }
  });

  it("attempts every --attach file after create and reports failures truthfully", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const firstPath = join(directory, "first.txt");
    const boomPath = join(directory, "boom.bin");
    const lastPath = join(directory, "last.txt");
    await writeFile(firstPath, "first", "utf-8");
    await writeFile(boomPath, "will fail at blob write", "utf-8");
    await writeFile(lastPath, "last", "utf-8");
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Mixed", "--prefix", "MIX"]));

      const mixed = await harness.runCli([
        "create",
        "--project",
        "mix",
        "--title",
        "Mixed outcome",
        "--attach",
        firstPath,
        "--attach",
        boomPath,
        "--attach",
        lastPath,
        "--json",
      ]);
      expect(mixed.exitCode).toBe(1);
      expect(mixed.stderr).toContain("1 of 3 attachments failed");
      const payload = JSON.parse(mixed.stdout);
      expect(payload.task).toMatchObject({ key: "MIX-1" });
      expect(
        payload.attachments.map((attachment: { fileName: string }) => attachment.fileName),
      ).toEqual(["first.txt", "last.txt"]);
      expect(payload.failedAttachments).toEqual([
        { error: "simulated blob write failure", path: boomPath },
      ]);
      const listed = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "MIX-1", "--json"])),
      );
      expect(listed.attachments).toHaveLength(2);

      const human = await harness.runCli([
        "create",
        "--project",
        "mix",
        "--title",
        "Mixed outcome again",
        "--attach",
        firstPath,
        "--attach",
        boomPath,
      ]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain("Created MIX-2");
      expect(human.stdout).toContain("Attached first.txt");
      expect(human.stdout).toContain(`Failed to attach ${boomPath}: simulated blob write failure`);
      expect(human.stdout).toContain(
        `Retry with: bb tasks attachment add MIX-2 --file ${boomPath}`,
      );
    } finally {
      await rm(directory, { force: true, recursive: true });
      await harness.dispose();
    }
  });

  it("shows attached-thread pull requests in show output and JSON", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc((input) =>
            Promise.try(
              ({ environmentId }) =>
                environmentId === "env_absent"
                  ? { outcome: "absent" }
                  : {
                      outcome: "available",
                      pullRequest: {
                        attention: "draft",
                        baseRefName: "main",
                        checks: {
                          failedCount: 0,
                          passedCount: 0,
                          pendingCount: 1,
                          state: "pending",
                          totalCount: 1,
                        },
                        headRefName: "bb/bb-15",
                        mergeability: {
                          mergeStateStatus: null,
                          mergeable: null,
                          state: "draft",
                        },
                        number: 12,
                        review: { reviewRequestCount: 0, state: "none" },
                        state: "draft",
                        title: "BB-15 Show PRs in tasks",
                        updatedAt: "2026-07-16T10:00:00.000Z",
                        url: "https://github.com/acme/bb/pull/12",
                      },
                    },
              input,
            ),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) => ({
                environmentId:
                  new Map([
                    ["thr_pr_worker", "env_pr"],
                    ["thr_absent_pr", "env_absent"],
                  ]).get(threadId) ?? null,
                id: threadId,
                status: "active",
                title: `Worker ${threadId}`,
                titleFallback: null,
              }),
              input,
            ),
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "PRs", "--prefix", "PRS"]));
    stdout(await harness.runCli(["create", "--project", "PRS", "--title", "Ship the pill"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_pr_worker"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_no_env_00"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_absent_pr"]));

    const shown = stdout(await harness.runCli(["show", "PRS-1"]));
    expect(shown).toContain("Pull requests");
    expect(shown).toContain("#12  draft  BB-15 Show PRs in tasks");
    expect(shown).toContain("https://github.com/acme/bb/pull/12");
    expect(shown).not.toContain("PR lookup unavailable");

    const payload = JSON.parse(stdout(await harness.runCli(["show", "PRS-1", "--json"])));
    expect(payload.pullRequests).toEqual([
      {
        number: 12,
        state: "draft",
        threadIds: ["thr_pr_worker"],
        title: "BB-15 Show PRs in tasks",
        updatedAt: "2026-07-16T10:00:00.000Z",
        url: "https://github.com/acme/bb/pull/12",
      },
    ]);
    expect(payload.pullRequestUnavailableThreadIds).toEqual([]);

    await harness.dispose();
  });

  it("flags threads whose PR lookup failed in show output", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc(() =>
            Promise.resolve({
              message: "gh pr view failed: authentication required",
              outcome: "unavailable",
            }),
          ),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) => ({
                environmentId: "env_down",
                id: threadId,
                status: "active",
                title: `Worker ${threadId}`,
                titleFallback: null,
              }),
              input,
            ),
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "PRs", "--prefix", "PRS"]));
    stdout(await harness.runCli(["create", "--project", "PRS", "--title", "Ship the pill"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_down_0000"]));

    const shown = stdout(await harness.runCli(["show", "PRS-1"]));
    expect(shown).toContain("PR lookup unavailable for: thr_down_0000");

    await harness.dispose();
  });

  it("adds and downloads an attachment with an exact file round-trip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const inputPath = join(directory, "input.txt");
    const pngPath = join(directory, "pixel.png");
    const outputPath = join(directory, "nested", "output.txt");
    await writeFile(inputPath, "attachment bytes from CLI\n", "utf-8");
    await writeFile(pngPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Files", "--prefix", "FILE"]));
      stdout(await harness.runCli(["create", "--project", "FILE", "--title", "Round-trip a file"]));

      const { attachment } = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "add",
            "FILE-1",
            "--file",
            inputPath,
            "--name",
            "renamed.txt",
            "--json",
          ]),
        ),
      );
      expect(attachment).toMatchObject({
        fileName: "renamed.txt",
        isImage: false,
        mime: "application/octet-stream",
        sizeBytes: 26,
      });

      const signalsBeforePng = harness.realtimeSignals.length;
      const pngAttachment = JSON.parse(
        stdout(await harness.runCli(["attachment", "add", "FILE-1", "--file", pngPath, "--json"])),
      ).attachment;
      expect(pngAttachment).toMatchObject({
        fileName: "pixel.png",
        isImage: true,
        mime: "image/png",
        sizeBytes: 8,
      });
      expect(harness.realtimeSignals.slice(signalsBeforePng)).toEqual([
        {
          channel: "tasks:changed",
          payload: {
            projectId: expect.any(String),
            resource: "attachments",
            taskId: pngAttachment.taskId,
          },
        },
      ]);

      stdout(
        await harness.runCli([
          "update",
          "FILE-1",
          "--description",
          `![pixel](/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=${pngAttachment.id})`,
        ]),
      );
      const signalsBeforeReferencedRemove = harness.realtimeSignals.length;
      const referencedRemove = await harness.runCli(["attachment", "remove", pngAttachment.id]);
      expect(referencedRemove.exitCode).toBe(1);
      expect(referencedRemove.stderr).toContain("is used in the task description");
      expect(harness.realtimeSignals).toHaveLength(signalsBeforeReferencedRemove);

      const listed = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "FILE-1", "--json"])),
      );
      expect(listed.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: attachment.id }),
          expect.objectContaining({ id: pngAttachment.id }),
        ]),
      );

      stdout(await harness.runCli(["attachment", "get", attachment.id, "--out", outputPath]));
      expect(await readFile(outputPath, "utf-8")).toBe("attachment bytes from CLI\n");

      const removed = JSON.parse(
        stdout(await harness.runCli(["attachment", "remove", attachment.id, "--json"])),
      );
      expect(removed).toMatchObject({
        attachment: { id: attachment.id },
        deleted: true,
      });
      const afterRemove = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "FILE-1", "--json"])),
      );
      expect(afterRemove.attachments.map((entry: { id: string }) => entry.id)).not.toContain(
        attachment.id,
      );

      const removeMissing = await harness.runCli(["attachment", "remove", attachment.id]);
      expect(removeMissing.exitCode).toBe(1);
      expect(removeMissing.stderr).toContain("attachment not found");

      const removedReferenced = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "remove",
            pngAttachment.id,
            "--remove-references",
            "--json",
          ]),
        ),
      );
      expect(removedReferenced).toMatchObject({
        attachment: { id: pngAttachment.id },
        deleted: true,
      });
      const shownAfterReferencedRemove = JSON.parse(
        stdout(await harness.runCli(["show", "FILE-1", "--json"])),
      );
      expect(shownAfterReferencedRemove.task.description).not.toContain(pngAttachment.id);
    } finally {
      await harness.dispose();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it.each([
    ["/dev/stdin", "/"],
    ["/dev/fd/0", "/"],
    ["/proc/self/fd/0", "/"],
    ["/proc/thread-self/fd/0", "/"],
    ["/proc/12345/fd/0", "/"],
    ["/proc/987654/fd/0", "/"],
    ["/dev//./stdin", "/"],
    ["/dev/fd/1/../0", "/"],
    ["/proc/self/./fd//0/", "/"],
    ["/proc/thread-self/fd/../fd/0", "/"],
    ["/proc/12345/fd/1/../0", "/"],
    ["./stdin", "/dev"],
    ["../self/fd/0", "/proc/thread-self"],
  ])(
    "rejects process-local stdin description file %s from cwd %s without mutations",
    async (file, cwd) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: {
          files: {
            read: (input: { path: string }) =>
              Promise.try(
                ({ path }: { path: string }): FileReadFixture => ({
                  content: "",
                  contentEncoding: "utf8",
                  path,
                  sizeBytes: 0,
                }),
                input,
              ),
          },
        },
      });
      await plugin(bb);

      try {
        stdout(await harness.runCli(["project", "create", "--name", "Stdin", "--prefix", "STD"]));
        stdout(
          await harness.runCli([
            "create",
            "--project",
            "STD",
            "--title",
            "Original title",
            "--description",
            "Original description",
          ]),
        );
        const expectedError = `could not read ${file}: stdin paths are not supported because the SDK host process does not read the invoking CLI's stdin. Use a regular UTF-8 file or --description.\n`;
        const created = await harness.runCli(
          [
            "create",
            "--project",
            "STD",
            "--title",
            "Must not be created",
            "--description-file",
            file,
          ],
          { cwd },
        );
        expect.soft(created).toMatchObject({ exitCode: 1, stderr: expectedError, stdout: "" });

        const updated = await harness.runCli(
          [
            "update",
            "STD-1",
            "--title",
            "Must not be saved",
            "--priority",
            "high",
            "--description-file",
            file,
          ],
          { cwd },
        );
        expect.soft(updated).toMatchObject({ exitCode: 1, stderr: expectedError, stdout: "" });
        expect.soft(harness.sdk.callsTo("files.read")).toEqual([]);
        expect.soft(harness.sdk.callsTo("files.write")).toEqual([]);
        const listed = JSON.parse(
          stdout(await harness.runCli(["list", "--project", "STD", "--json"])),
        );
        expect.soft(listed.tasks).toEqual([
          expect.objectContaining({
            description: "Original description",
            key: "STD-1",
            priority: "none",
            title: "Original title",
          }),
        ]);
      } finally {
        await harness.dispose();
      }
    },
  );

  it.each([
    { content: "# Café\n日本語 ✓\n", fileName: "notes.md", name: "relative UTF-8", relative: true },
    {
      content: "# Café\n日本語 ✓\n",
      fileName: "notes.md",
      name: "absolute UTF-8",
      relative: false,
    },
    { content: "", fileName: "empty.md", name: "relative empty", relative: true },
    { content: "", fileName: "empty.md", name: "absolute empty", relative: false },
    { content: "A regular file named dash\n", fileName: "-", name: "literal dash", relative: true },
  ])(
    "reads $name regular description files for create and update",
    async ({ fileName, content, relative }) => {
      const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-description-"));
      const path = join(directory, fileName);
      await writeFile(path, content, "utf-8");
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: { files: localFilesSdk() },
      });
      await plugin(bb);

      try {
        stdout(await harness.runCli(["project", "create", "--name", "Files", "--prefix", "FILE"]));
        const file = relative ? fileName : path;
        const created = JSON.parse(
          stdout(
            await harness.runCli(
              [
                "create",
                "--project",
                "FILE",
                "--title",
                "From file",
                "--description-file",
                file,
                "--json",
              ],
              { cwd: directory },
            ),
          ),
        );
        expect(created.task).toMatchObject({
          description: content,
          key: "FILE-1",
          title: "From file",
        });
        stdout(
          await harness.runCli(["update", "FILE-1", "--description", "Replace this description"]),
        );
        const updated = JSON.parse(
          stdout(
            await harness.runCli(
              [
                "update",
                "FILE-1",
                "--title",
                "Updated from file",
                "--description-file",
                file,
                "--json",
              ],
              { cwd: directory },
            ),
          ),
        );
        expect(updated.task).toMatchObject({
          description: content,
          key: "FILE-1",
          title: "Updated from file",
        });
        const shown = JSON.parse(stdout(await harness.runCli(["show", "FILE-1", "--json"])));
        expect(shown.task).toMatchObject({ description: content, title: "Updated from file" });
        expect(harness.sdk.callsTo("files.read")).toEqual([[{ path }], [{ path }]]);
      } finally {
        await harness.dispose();
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  it("routes file flags to the invoking thread's machine and honors --machine", async () => {
    const remoteFiles = new Map<string, Buffer>([
      ["/remote/notes.md", Buffer.from("remote description\n", "utf-8")],
      ["/remote/shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ]);
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        environments: {
          get: () => Promise.resolve({ hostId: "machine-remote" }),
        },
        files: {
          read: (input: { path: string }) =>
            Promise.try(({ path }: { path: string }) => {
              const contents = remoteFiles.get(path);
              if (!contents) {
                throw new Error(`Path does not exist: ${path}`);
              }
              const contentEncoding: FileReadFixture["contentEncoding"] = isUtf8(contents)
                ? "utf8"
                : "base64";
              return {
                content: contents.toString(contentEncoding),
                contentEncoding,
                path,
                sizeBytes: contents.byteLength,
              };
            }, input),
          write: (
            input: FileWriteEncoding & {
              path: string;
              content: string;
              contentEncoding?: "utf8" | "base64";
            },
          ) =>
            Promise.try(
              ({
                path,
                content,
                contentEncoding,
              }: FileWriteEncoding & {
                path: string;
                content: string;
                contentEncoding?: "utf8" | "base64";
              }) => {
                remoteFiles.set(path, Buffer.from(content, contentEncoding));
                return { outcome: "written", path };
              },
              input,
            ),
        },
        hosts: {
          list: () => Promise.resolve([{ id: "machine-remote", name: "Remote Laptop" }]),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(
              ({ threadId }: { threadId: string }) =>
                makeThreadResponse({ environmentId: "env-remote", id: threadId }),
              input,
            ),
        },
      },
    });
    await plugin(bb);
    const threadCtx = { cwd: "/remote", threadId: "thr_remote_worker" };

    stdout(await harness.runCli(["project", "create", "--name", "Remote", "--prefix", "REM"]));
    const created = JSON.parse(
      stdout(
        await harness.runCli(
          [
            "create",
            "--project",
            "REM",
            "--title",
            "Remote files",
            "--description-file",
            "notes.md",
            "--attach",
            "shot.png",
            "--json",
          ],
          threadCtx,
        ),
      ),
    );
    expect(created.task).toMatchObject({
      description: "remote description\n",
      key: "REM-1",
    });
    expect(created.attachments).toEqual([
      expect.objectContaining({ fileName: "shot.png", mime: "image/png" }),
    ]);
    for (const [args] of harness.sdk.callsTo("files.read")) {
      expect(args).toMatchObject({ hostId: "machine-remote" });
    }

    stdout(
      await harness.runCli(
        ["attachment", "get", created.attachments[0].id, "--out", "fetched/shot.png"],
        threadCtx,
      ),
    );
    expect(harness.sdk.callsTo("files.write")).toEqual([
      [
        expect.objectContaining({
          contentEncoding: "base64",
          createParents: true,
          hostId: "machine-remote",
          path: "/remote/fetched/shot.png",
        }),
      ],
    ]);
    expect(remoteFiles.get("/remote/fetched/shot.png")).toEqual(
      remoteFiles.get("/remote/shot.png"),
    );

    stdout(
      await harness.runCli([
        "attachment",
        "add",
        "REM-1",
        "--file",
        "/remote/notes.md",
        "--machine",
        "Remote Laptop",
      ]),
    );
    const lastRead =
      harness.sdk.callsTo("files.read").at(-1) ?? missingValue("Missing fixture value");
    expect(lastRead[0]).toMatchObject({
      hostId: "machine-remote",
      path: "/remote/notes.md",
    });

    await harness.dispose();
  });

  it("returns a friendly dispatch error when the task project is not linked", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(
      await harness.runCli(["project", "create", "--name", "Unlinked CLI", "--prefix", "UNL"]),
    );
    stdout(await harness.runCli(["create", "--project", "UNL", "--title", "Cannot dispatch yet"]));
    stdout(
      await harness.runCli([
        "preset",
        "create",
        "--name",
        "CLI worker",
        "--provider",
        "codex",
        "--model",
        "gpt-5.6-sol",
        "--reasoning",
        "high",
        "--permission",
        "full",
      ]),
    );

    const result = await harness.runCli(["dispatch", "UNL-1", "--preset", "CLI worker"]);
    expect(result).toEqual({
      exitCode: 1,
      stderr: 'Task project "Unlinked CLI" is not linked to a bb project\n',
      stdout: "",
    });
    const aliased = await harness.runCli(["delegate", "UNL-1", "--preset", "CLI worker"]);
    expect(aliased.stderr).toBe('Task project "Unlinked CLI" is not linked to a bb project\n');
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);

    await harness.dispose();
  });

  it("prints help at every level and never runs a command for it", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    const top = await harness.runCli(["--help"]);
    expect(top).toMatchObject({ exitCode: 0, stderr: "" });
    expect(top.stdout).toMatch(/bb tasks list\s+List and filter/u);

    const statusHelp = stdout(await harness.runCli(["status", "--help"]));
    expect(statusHelp).toContain("Plugin health only");
    expect(statusHelp).toContain("bb tasks list --status <status>");

    const listHelp = stdout(await harness.runCli(["list", "-h"]));
    expect(listHelp).toContain("--limit <1-500>");
    expect(listHelp).toContain("default: 100");
    expect(listHelp).toContain("--status <backlog|todo|in_progress|in_review|done|canceled>");

    const createHelp = stdout(await harness.runCli(["create", "--help"]));
    expect(createHelp).toContain("--title <value>");
    expect(createHelp).toContain("required");
    expect(createHelp).toContain("--description-file <path>");
    expect(createHelp).toContain("At most one of:");

    const groupHelp = stdout(await harness.runCli(["preset", "--help"]));
    expect(groupHelp).toContain("bb tasks preset list");
    expect(groupHelp).toContain("bb tasks preset delete");

    await Array.fromAsync(["project", "folder", "label", "attachment", "preset"], async (group) => {
      const help = await harness.runCli([group, "--help"]);
      expect(help.exitCode, group).toBe(0);
      expect(help.stdout, group).toContain(`bb tasks ${group} `);
    });

    const bareGroup = await harness.runCli(["preset"]);
    expect(bareGroup.exitCode).toBe(1);
    expect(bareGroup.stdout).toContain("bb tasks preset show");

    const unknownSubcommand = await harness.runCli(["preset", "bogus"]);
    expect(unknownSubcommand.exitCode).toBe(1);
    expect(unknownSubcommand.stderr).toContain("unknown command: preset bogus");

    expect(JSON.parse(stdout(await harness.runCli(["preset", "list", "--json"]))).presets).toEqual(
      [],
    );

    await harness.dispose();
  });

  it("rejects unknown flags and stray arguments instead of ignoring them", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Strict", "--prefix", "STR"]));

    const unknownOption = await harness.runCli(["list", "--lim", "5"]);
    expect(unknownOption).toMatchObject({ exitCode: 1, stdout: "" });
    expect(unknownOption.stderr).toContain("unknown option '--lim'");
    expect(unknownOption.stderr).toContain("(Did you mean --limit?)");
    expect(unknownOption.stderr).toContain("Usage:\n  bb tasks list");

    const strayTitle = await harness.runCli([
      "create",
      "--project",
      "STR",
      "Ship the strict parser",
    ]);
    expect(strayTitle).toMatchObject({ exitCode: 1, stdout: "" });
    expect(strayTitle.stderr).toContain("unexpected argument 'Ship the strict parser'");
    expect(strayTitle.stderr).toContain("the task title belongs in --title <title>.");
    expect(JSON.parse(stdout(await harness.runCli(["list", "--json"]))).tasks).toEqual([]);

    const unknownCommand = await harness.runCli(["lst"]);
    expect(unknownCommand.exitCode).toBe(1);
    expect(unknownCommand.stderr).toContain("unknown command 'lst'");
    expect(unknownCommand.stderr).toContain("Did you mean list?");

    await harness.dispose();
  });

  it("reports every missing required value at once, in JSON when asked", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    const missing = await harness.runCli(["preset", "create"]);
    expect(missing).toMatchObject({ exitCode: 1, stdout: "" });
    expect(missing.stderr).toContain(
      "missing required options: --name, --provider, --model, --reasoning, --permission",
    );

    const envelope = await harness.runCli(["preset", "create", "--json"]);
    expect(envelope.exitCode).toBe(1);
    expect(JSON.parse(envelope.stdout)).toMatchObject({
      error: {
        code: "missing_required",
        message: expect.stringContaining("--name, --provider"),
      },
      ok: false,
    });
    expect(envelope.stderr).toContain("missing required options:");

    const missingKey = await harness.runCli(["attach"]);
    expect(missingKey.exitCode).toBe(1);
    expect(missingKey.stderr).toContain("missing required arguments: <key-or-id>");
    expect(missingKey.stderr).toContain("Usage:\n  bb tasks attach <key-or-id>");
    expect(missingKey.stderr).not.toContain("bb tasks project create");

    await harness.dispose();
  });

  it("answers `bb tasks get` and points --project at tracker projects", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        "proj_linked",
      ]),
    );
    const { task } = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "LINK",
          "--title",
          "Addressed by key",
          "--json",
        ]),
      ),
    );

    expect(
      JSON.parse(stdout(await harness.runCli(["get", "link-1", "--json"]))).task,
    ).toMatchObject({ id: task.id, key: "LINK-1" });

    const unknownBbProject = await harness.runCli(["list", "--project", "proj_unknown"]);
    expect(unknownBbProject.exitCode).toBe(1);
    expect(unknownBbProject.stderr).toContain("project not found: proj_unknown");
    expect(unknownBbProject.stderr).toContain("is a bb project id");
    expect(unknownBbProject.stderr).toContain("bb tasks project list");

    const linkedBbProject = await harness.runCli(["list", "--project", "proj_linked", "--json"]);
    expect(linkedBbProject.exitCode).toBe(1);
    expect(JSON.parse(linkedBbProject.stdout)).toMatchObject({
      error: {
        code: "project_not_found",
        hint: "proj_linked is a bb project id; its tracker project is LINK — re-run with --project LINK",
      },
      ok: false,
    });

    const missingProject = await harness.runCli(["label", "list"], {
      projectId: "proj_linked",
    });
    expect(missingProject.exitCode).toBe(1);
    expect(missingProject.stderr).toContain("missing required option --project");
    expect(missingProject.stderr).toContain("re-run with --project LINK");

    await harness.dispose();
  });
});
