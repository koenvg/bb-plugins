// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../../api/index.js";
import { createTasksStore } from "../../db/index.js";
import { TASK_STATUSES, tasksRpcContract } from "../../shared/contract.js";
import { app } from "./manage.test-support.js";

const { join } = nodePath;

describe("production project table persistence and consumer refresh", () => {
  it("deletes every task and owned record from a linked project, refreshes choices and leaves BB resources intact", async () => {
    const workspace = { color: "red", id: "proj_fixture", name: "Unchanged BB workspace" };
    const thread = makeThreadResponse({ id: "thr_fixture_keep", projectId: workspace.id });
    const workspaceDirectory = await mkdtemp(join(tmpdir(), "tasks-project-delete-workspace-"));
    const workspaceFile = join(workspaceDirectory, "keep.txt");
    await writeFile(workspaceFile, "Workspace file is not a Tasks attachment.");
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks-project-deletion-integration",
      sdk: {
        projects: { get: () => Promise.try(() => ({ ...workspace })) },
        threads: { get: () => Promise.try(() => ({ ...thread })) },
      },
    });
    const slots: RenderedSlot[] = [];
    try {
      const store = createStore(bb);
      registerTasksApi(bb, store);
      const folder = store.tasks.createFolder({ name: "Shared folder" });
      const target = store.tasks.createProject({
        color: "blue",
        folderId: folder.id,
        linkedBbProjectId: workspace.id,
        name: "Home Lab",
        prefix: "HOME",
      });
      const survivor = store.tasks.createProject({
        color: "red",
        folderId: folder.id,
        name: "Work",
        prefix: "WORK",
      });
      const survivingTask = store.tasks.createTask({
        projectId: survivor.id,
        title: "Keep this task",
      });
      const roots = TASK_STATUSES.map((status) =>
        store.tasks.createTask({ projectId: target.id, status, title: `Root ${status}` }),
      );
      const children = TASK_STATUSES.map((status) =>
        store.tasks.createTask({
          parentTaskId: (roots[0] ?? missingValue("Expected a non-null value")).id,
          projectId: target.id,
          status,
          title: `Child ${status}`,
        }),
      );
      const ownedTasks = [...roots, ...children];
      const taskThread = store.tasks.upsertTaskThread({
        liveStatus: "idle",
        presetName: "Fixture",
        taskId: (roots[0] ?? missingValue("Expected a non-null value")).id,
        threadId: thread.id,
        title: "Retained BB worker",
      });
      const rpc = Object.fromEntries(
        Object.keys(tasksRpcContract).map((method) => [
          method,
          async (raw: unknown) => {
            const before = harness.inspection.realtimeSignals.length;
            const result = await harness.behavior.callRpc(method, raw ?? null);
            await Array.fromAsync(
              harness.inspection.realtimeSignals.slice(before),
              async (event) => {
                if (event.channel === "projects:changed") {
                  await Array.fromAsync(slots, (slot) =>
                    slot.behavior.emitRealtime(event.channel, event.payload),
                  );
                }
              },
            );
            return result;
          },
        ]),
      );
      const editor = renderSlot(
        app.navPanels[0] ?? missingValue("Expected a non-null value"),
        { subPath: "manage" },
        { context: { projectId: workspace.id }, rpc },
      );
      slots.push(editor);
      const browse = renderSlot(
        app.navPanels[0] ?? missingValue("Expected a non-null value"),
        { subPath: `${survivor.id}?view=list` },
        { rpc },
      );
      slots.push(browse);
      await browse.findByRole("button", { name: "Project: Work" });
      fireEvent.pointerDown(browse.getByRole("button", { name: "Project: Work" }), {
        button: 0,
        ctrlKey: false,
      });
      const initialPicker = await within(document.body).findByRole("menu");
      expect(within(initialPicker).getByRole("menuitemradio", { name: "Home Lab" })).toBeDefined();
      fireEvent.keyDown(initialPicker, { key: "Escape" });
      await waitFor(() => expect(within(document.body).queryByRole("menu")).toBeNull());
      fireEvent.mouseDown(editor.getByRole("tab", { name: "Projects" }));
      await editor.findByRole("textbox", { name: "Project name for HOME" });
      fireEvent.click(editor.getByRole("button", { name: "Delete HOME" }));
      const dialog = await within(document.body).findByRole("dialog", {
        name: "Delete Home Lab (HOME)?",
      });
      await within(dialog).findByText(
        "Delete this project and all 12 tasks? This cannot be undone.",
      );
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Type HOME to confirm" }), {
        target: { value: "HOME" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete project and tasks" }));
      await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
      await editor.findByText("Deleted Home Lab (HOME) and all its tasks.");
      expect(editor.inspection.rpcCalls.filter((call) => call.method === "deleteProject")).toEqual([
        { input: { force: true, projectId: target.id }, method: "deleteProject" },
      ]);
      const persisted = createTasksStore(bb.storage.database());
      expect(persisted.getProject(target.id)).toBeUndefined();
      expect(persisted.listTasks({ projectId: target.id })).toEqual([]);
      for (const task of ownedTasks) {
        expect(persisted.getTask(task.id)).toBeUndefined();
      }
      expect(persisted.getTaskThread(taskThread.id)).toBeUndefined();
      expect(persisted.getProject(survivor.id)).toEqual(store.tasks.getProject(survivor.id));
      expect(persisted.getTask(survivingTask.id)).toEqual(survivingTask);
      expect(persisted.getFolder(folder.id)).toEqual(folder);
      expect(await bb.sdk.projects.get({ projectId: workspace.id })).toEqual(workspace);
      expect(await bb.sdk.threads.get({ threadId: thread.id })).toEqual(thread);
      expect(await readFile(workspaceFile, "utf-8")).toBe(
        "Workspace file is not a Tasks attachment.",
      );
      expect(
        harness.inspection.sdk.calls.filter((call) =>
          /^(?:projects\.(?:create|update|delete)|threads\.(?:delete|archive|stop)|files\.)/u.test(
            call.path,
          ),
        ),
      ).toEqual([]);
      expect(
        harness.inspection.realtimeSignals.filter((event) => event.channel === "projects:changed"),
      ).toHaveLength(1);
      expect(editor.queryByRole("textbox", { name: "Project name for HOME" })).toBeNull();
      fireEvent.pointerDown(browse.getByRole("button", { name: "Project: Work" }), {
        button: 0,
        ctrlKey: false,
      });
      const picker = await within(document.body).findByRole("menu");
      expect(within(picker).queryByRole("menuitemradio", { name: "Home Lab" })).toBeNull();
      expect(within(picker).getByRole("menuitemradio", { name: /^Work$/u })).toBeDefined();
      for (const slot of slots) {
        expect(slot.inspection.navigateCalls).toEqual([]);
        expect(
          slot.inspection.sdkCalls.filter((call) =>
            /^(?:projects\.(?:create|update|delete)|threads\.(?:delete|archive|stop)|files\.)/u.test(
              call.method,
            ),
          ),
        ).toEqual([]);
      }
    } finally {
      cleanup();
      await harness.lifecycle.dispose();
      await rm(workspaceDirectory, { force: true, recursive: true });
    }
  });

  it.each([null, "Purple"])(
    "persists and refreshes project name/color with palette choice %s without changing routes, identity or BB workspace",
    async (choice) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks-project-settings-integration",
      });
      const slots: RenderedSlot[] = [];
      const workspace = { color: "red", id: "proj_fixture", name: "Unchanged BB workspace" };
      const originalWorkspace = { ...workspace };
      try {
        const store = createStore(bb);
        registerTasksApi(bb, store);
        const folder = store.tasks.createFolder({ name: "Fixture folder" });
        const project = store.tasks.createProject({
          color: "#aBbCcD",
          folderId: folder.id,
          linkedBbProjectId: workspace.id,
          name: "Home Lab",
          prefix: "HOME",
        });
        const task = store.tasks.createTask({ projectId: project.id, title: "Fixture task" });
        const original =
          store.tasks.getProject(project.id) ?? missingValue("Expected a non-null value");
        const expectedColor = choice === null ? original.color : "mediumpurple";
        const rpc = Object.fromEntries(
          Object.keys(tasksRpcContract).map((method) => [
            method,
            async (raw: unknown) => {
              const before = harness.inspection.realtimeSignals.length;
              const result = await harness.behavior.callRpc(method, raw ?? null);
              // Deliver only real backend publications, before returning the response,
              // to exercise the supported event-before-response ordering.
              const events = harness.inspection.realtimeSignals.slice(before);
              await Array.fromAsync(events, async (event) => {
                if (event.channel === "projects:changed") {
                  await Array.fromAsync(slots, (slot) =>
                    slot.behavior.emitRealtime(event.channel, event.payload),
                  );
                }
              });
              return result;
            },
          ]),
        );
        const options = { context: { projectId: workspace.id }, rpc };
        const editor = renderSlot(
          app.navPanels[0] ?? missingValue("Expected a non-null value"),
          { subPath: "manage" },
          options,
        );
        slots.push(editor);
        const browse = renderSlot(
          app.navPanels[0] ?? missingValue("Expected a non-null value"),
          { subPath: `${project.id}?view=list` },
          options,
        );
        slots.push(browse);
        await browse.findByRole("button", { name: "Project: Home Lab" });
        await browse.findByRole("button", { name: `Open ${task.key}: Fixture task` });
        fireEvent.mouseDown(editor.getByRole("tab", { name: "Projects" }));
        const input = await editor.findByRole("textbox", { name: "Project name for HOME" });
        if (choice !== null) {
          fireEvent.click(editor.getByRole("button", { name: "Colour for HOME: #aBbCcD" }));
          const palette = await within(document.body).findByRole("radiogroup", { name: "Color" });
          fireEvent.click(within(palette).getByRole("radio", { name: choice }));
        }
        fireEvent.change(input, { target: { value: "  Updated project  " } });
        fireEvent.click(editor.getByRole("button", { name: "Save HOME" }));
        await waitFor(() => expect(input).toHaveProperty("value", "Updated project"));
        const trigger = await browse.findByRole("button", { name: "Project: Updated project" });
        expect(browse.queryByRole("button", { name: "Project: Home Lab" })).toBeNull();
        expect(
          trigger.querySelector('[style*="background-color"]')?.getAttribute("style"),
        ).toContain(choice === null ? "rgb(171, 188, 205)" : "mediumpurple");
        expect(
          editor.inspection.rpcCalls.filter((call) => call.method === "updateProject"),
        ).toEqual([
          {
            input: { color: expectedColor, name: "Updated project", projectId: project.id },
            method: "updateProject",
          },
        ]);
        expect(
          harness.inspection.realtimeSignals.filter(
            (event) => event.channel === "projects:changed",
          ),
        ).toHaveLength(1);
        expect(
          harness.inspection.realtimeSignals.find((event) => event.channel === "projects:changed")
            ?.payload,
        ).toMatchObject({ projectId: project.id });
        // Reconstruct a reader over real temporary SQLite, not the edited React
        // state or a mocked array. It must see the persisted name and identity.
        const persisted = createTasksStore(bb.storage.database());
        expect(persisted.getProject(project.id)).toEqual({
          ...original,
          color: expectedColor,
          name: "Updated project",
        });
        expect(persisted.getTask(task.id)).toEqual(task);
        expect(persisted.getFolder(folder.id)).toEqual(folder);
        expect(workspace).toEqual(originalWorkspace);
        expect(
          harness.inspection.sdk.calls.filter((call) =>
            /^projects\.(?:update|delete|create)/u.test(call.path),
          ),
        ).toEqual([]);
        for (const slot of slots) {
          expect(slot.inspection.navigateCalls).toEqual([]);
          expect(
            slot.inspection.sdkCalls.filter((call) =>
              /^projects\.(?:update|delete|create)/u.test(call.method),
            ),
          ).toEqual([]);
        }
        expect(
          browse.getByRole("button", { name: `Open ${task.key}: Fixture task` }),
        ).toBeDefined();
      } finally {
        cleanup();
        await harness.lifecycle.dispose();
      }
    },
  );
});
