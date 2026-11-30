import { fail as missingValue } from "node:assert/strict";
import nodePath from "node:path";
import { readFile, stat } from "node:fs/promises";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "./api";
import { registerAttachments, saveAttachmentFromBytes } from "./attachments";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";

const { dirname, join } = nodePath;

const setup = async function setup(fileCount = 100) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      providers: { list: () => Promise.resolve([]) },
      threads: {
        get: () =>
          Promise.try(() => makeThreadResponse({ id: "thr_attachments", status: "starting" })),
        spawn: () => Promise.resolve({ id: "thr_attachments" }),
      },
    },
  });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerAttachments(bb, store.tasks);
  registerTasksCli(bb, store, { name: "Tasks", version: "0.1.2" });
  registerDelegation(bb, store);
  const project = store.tasks.createProject({
    color: "blue",
    linkedBbProjectId: "proj_attachments",
    name: "Attachments",
    prefix: "ATT",
  });
  const task = store.tasks.createTask({ projectId: project.id, title: "Complete files" });
  const other = store.tasks.createTask({ projectId: project.id, title: "Other task" });
  const foreignProject = store.tasks.createProject({
    color: "red",
    name: "Foreign",
    prefix: "EXT",
  });
  const foreign = store.tasks.createTask({ projectId: foreignProject.id, title: "Foreign task" });
  const preset = store.tasks.createPreset({
    baseBranch: null,
    builtin: false,
    environmentKind: "project-default",
    instructions: "",
    machineId: null,
    modelId: "claude-sonnet-5",
    name: "Worker",
    permissionMode: "full",
    providerId: "claude-code",
    reasoningLevel: "high",
    serviceTier: "fast",
  });
  const add = (owner: { taskId: string }, fileName: string) =>
    Promise.try(() =>
      saveAttachmentFromBytes(store.tasks, Buffer.from(fileName), {
        ...owner,
        fileName,
        mime: "text/plain",
      }),
    );
  await Array.fromAsync(
    Array.from({ length: fileCount }, (_, index) => index),
    async (index) => {
      await add({ taskId: task.id }, `file-${index}.txt`);
      await add({ taskId: task.id }, `file-${index}-second.txt`);
    },
  );
  await add({ taskId: task.id }, "task.txt");
  await add({ taskId: task.id }, "task-second.txt");
  const excluded = await Array.fromAsync([other, foreign], (excludedTask) =>
    add({ taskId: excludedTask.id }, `${excludedTask.key}-task.txt`),
  );
  const expected = store.tasks.listAttachmentsForTask(task.id);
  const metadata = expected.map(({ blobPath: _blobPath, ...attachment }) => attachment);
  return { bb, excluded, expected, harness, metadata, other, preset, project, store, task };
};

const attachmentQueries = function attachmentQueries(prepare: { mock: { calls: unknown[][] } }) {
  return prepare.mock.calls
    .map(([sql]) => String(sql))
    .filter((sql) => /FROM attachments/iu.test(sql));
};

describe("complete task attachment enumeration", () => {
  it.each([0, 1, 100])("reads %i task files in one query with opt-in blob paths", async (count) => {
    const { bb, harness, store, task, expected, metadata } = await setup(count);
    try {
      const prepare = vi.spyOn(bb.storage.database(), "prepare");
      expect(store.tasks.listTaskAttachments(task.id)).toEqual(metadata);
      const queries = attachmentQueries(prepare);
      expect(queries).toHaveLength(1);
      expect(queries[0]).not.toMatch(/comment/iu);
      expect(queries[0]).not.toMatch(/blob_path|SELECT \*/iu);
      const plan = bb.storage
        .database()
        .prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${queries[0]}`)
        .all(task.id)
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toContain("idx_attachments_task");
      prepare.mockClear();
      expect(store.tasks.listTaskAttachments(task.id, { includeBlobPath: true })).toEqual(expected);
      expect(attachmentQueries(prepare)).toHaveLength(1);
      expect(attachmentQueries(prepare)[0]).toMatch(/blob_path/iu);
      expect(store.tasks.listTaskAttachments("missing")).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it.each(["attachment list", "show"])(
    "preserves %s output without per-comment attachment reads",
    async (command) => {
      const { bb, harness, task, metadata } = await setup();
      try {
        const prepare = vi.spyOn(bb.storage.database(), "prepare");
        const result = await harness.behavior.runCli([...command.split(" "), task.key, "--json"]);
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout).attachments).toEqual(metadata);
        expect(attachmentQueries(prepare)).toHaveLength(1);
        expect(attachmentQueries(prepare)[0]).not.toMatch(/blob_path|SELECT \*/iu);
      } finally {
        await harness.dispose();
      }
    },
  );

  it("preserves delegation attachment context including system-comment files", async () => {
    const { bb, harness, task, preset, expected, excluded } = await setup();
    try {
      const prepare = vi.spyOn(bb.storage.database(), "prepare");
      await harness.behavior.callRpc("delegate", { presetId: preset.id, taskId: task.id });
      const { prompt } = (harness.inspection.sdk.callsTo("threads.spawn")[0] ??
        missingValue("Expected a non-null value"))[0] as {
        prompt: string;
      };
      const section = prompt.split("## Attachments\n\n")[1]?.split("\n\n## ")[0];
      expect(section).toBe(
        expected
          .map(
            (attachment) =>
              `- ${attachment.fileName} · ${attachment.id}\n  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
          )
          .join("\n"),
      );
      for (const attachment of excluded) {
        expect(prompt).not.toContain(attachment.id);
      }
      for (const attachment of expected) {
        expect(prompt).not.toContain(attachment.blobPath);
      }
      expect(attachmentQueries(prepare)).toHaveLength(1);
      expect(attachmentQueries(prepare)[0]).not.toMatch(/blob_path|SELECT \*/iu);
    } finally {
      await harness.dispose();
    }
  });

  it.each(["task", "project"])(
    "removes all %s blobs and leaves unrelated files intact",
    async (scope) => {
      const { bb, harness, store, task, project, other, expected, excluded } = await setup();
      try {
        const database =
          bb.storage
            .database()
            .prepare<[], { name: string; file: string }>("PRAGMA database_list")
            .all()
            .find((entry) => entry.name === "main") ?? missingValue("Expected a non-null value");
        const sameProjectFiles = excluded.filter((file) => file.taskId === other.id);
        const foreignFiles = excluded.filter((file) => file.taskId !== other.id);
        const removed = scope === "task" ? expected : [...expected, ...sameProjectFiles];
        const retained = scope === "task" ? excluded : foreignFiles;
        expect(retained).toHaveLength(scope === "task" ? 2 : 1);
        const prepare = vi.spyOn(bb.storage.database(), "prepare");
        const result =
          scope === "task"
            ? await harness.behavior.callRpc("deleteTask", { taskId: task.id })
            : await harness.behavior.callRpc("deleteProject", {
                force: true,
                projectId: project.id,
              });
        expect(result).toMatchObject({ deleted: true });
        expect(attachmentQueries(prepare)).toHaveLength(scope === "task" ? 1 : 2);
        await Array.fromAsync(removed, async (attachment) => {
          expect(store.tasks.getAttachment(attachment.id)).toBeUndefined();
          await expect(
            stat(dirname(join(dirname(database.file), attachment.blobPath))),
          ).rejects.toMatchObject({ code: "ENOENT" });
        });
        await Array.fromAsync(retained, async (attachment) => {
          expect(store.tasks.getAttachment(attachment.id)).toEqual(attachment);
          const result2 = await stat(join(dirname(database.file), attachment.blobPath));
          expect(result2.isFile()).toBe(true);
          expect(await readFile(join(dirname(database.file), attachment.blobPath), "utf-8")).toBe(
            attachment.fileName,
          );
        });
      } finally {
        await harness.dispose();
      }
    },
  );
});
