// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Project } from "../shared/contract.js";
import { makeTask, rpcInput } from "../test-fixtures.js";
import {
  BROWSE_PREFERENCE_STORAGE_KEY,
  browsePreference,
  resetBrowsePreferenceStateForTest,
} from "./browse-preference.js";
import { storeViewMode } from "./view-preference.js";

const app = await loadPluginApp(() => import("../app"));
const panel = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
const Panel = panel.component;
const rememberedProject: Project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: "01HZZZZZZZZZZZZZZZZZZZZZP1",
  linkedBbProjectId: null,
  name: "Tenet",
  nextTaskNumber: 2,
  prefix: "TEN",
};
const taskProject: Project = {
  ...rememberedProject,
  id: "01HZZZZZZZZZZZZZZZZZZZZZP2",
  name: "ClassSpotter",
  prefix: "CS",
};
const task = makeTask({
  description: "Original description",
  key: "CS-1",
  projectId: taskProject.id,
  title: "Keep editing this ticket",
});

beforeEach(resetBrowsePreferenceStateForTest);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

const editDescription = async function editDescription(container: HTMLElement, value: string) {
  await act(() =>
    Promise.try(() => {
      const editor =
        container.querySelector<HTMLElement>(".tiptap") ??
        missingValue("Expected a non-null value");
      editor.innerHTML = `<p>${value}</p>`;
      fireEvent.input(editor);
    }),
  );
};

describe("save-before-switch with remembered browse scope", () => {
  it.each([
    { destination: "project", source: "host" },
    { destination: "all", source: "host" },
    { destination: "project", source: "internal" },
    { destination: "all", source: "internal" },
    { destination: "all", source: "menu" },
  ] as const)(
    "keeps the committed task and scope through a failed $source request to $destination, then retries",
    async ({ source, destination }) => {
      const originalScope = {
        kind: "project",
        projectId: rememberedProject.id,
      } as const;
      browsePreference().store(originalScope);
      storeViewMode(taskProject.id, "board");
      const storedBefore = window.localStorage.getItem(BROWSE_PREFERENCE_STORAGE_KEY);
      const storageWrites = vi.spyOn(Storage.prototype, "setItem");
      const firstSave = deferred<unknown>();
      const retrySave = deferred<unknown>();
      const writes: Record<string, unknown>[] = [];
      const slot = renderSlot(
        panel,
        { subPath: `task/${task.key}` },
        {
          rpc: {
            getTask: () => ({ task: null }),
            getTaskByKey: () => ({ task }),
            listAttachments: () => ({ attachments: [] }),
            listFolders: () => ({ folders: [] }),
            listLabels: () => ({ labels: [] }),
            listPresets: () => ({ presets: [] }),
            listProjects: () => ({
              projects: [rememberedProject, taskProject],
            }),
            listTaskDependencies: () => ({ blockers: [], blocking: [] }),
            listTaskPullRequests: () => ({
              pullRequests: [],
              unavailableThreadIds: [],
            }),
            listTaskThreads: () => ({ taskThreads: [] }),
            listTasks: (raw) => ({
              nextCursor: null,
              tasks: rpcInput(raw).parentTaskId ? [] : [task],
            }),
            updateTask: (raw) => {
              writes.push(rpcInput(raw));
              return writes.length === 1 ? firstSave.promise : retrySave.promise;
            },
          },
        },
      );
      await slot.findByRole("textbox", { name: "Task title" });
      await slot.findByRole("button", { name: taskProject.name });
      await editDescription(slot.container, "Pending description");
      const target = destination === "all" ? "all" : taskProject.id;
      const assertOrigin = (draft: string) => {
        expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
          "value",
          task.title,
        );
        expect(slot.container.querySelector("header")?.textContent).toContain(task.key);
        expect(slot.container.querySelector(".tiptap")?.textContent).toBe(draft);
        expect(window.localStorage.getItem(BROWSE_PREFERENCE_STORAGE_KEY)).toBe(storedBefore);
        expect(browsePreference().load()).toEqual(originalScope);
        expect(
          storageWrites.mock.calls.filter(([key]) => key === BROWSE_PREFERENCE_STORAGE_KEY),
        ).toEqual([]);
      };
      if (source === "host") {
        // Host URLs may already have changed before props arrive. The rendered
        // origin and remembered scope must still wait. All also coalesces a
        // pending project request without ever remembering that intermediate scope.
        if (destination === "all") {
          slot.lifecycle.rerender(<Panel subPath={taskProject.id} />);
        }
        slot.lifecycle.rerender(<Panel subPath={target} />);
      } else if (source === "menu") {
        fireEvent.keyDown(slot.getByRole("button", { name: "Tasks navigation" }), {
          key: "ArrowDown",
        });
        fireEvent.click(await slot.findByRole("menuitem", { name: "All projects" }));
      } else {
        fireEvent.click(
          slot.getByRole("button", {
            name: destination === "all" ? "Back (Esc)" : taskProject.name,
          }),
        );
      }
      await waitFor(() => expect(writes).toHaveLength(1));
      assertOrigin("Pending description");
      expect(slot.inspection.navigateCalls).toEqual([]);
      await act(() =>
        Promise.try(() => firstSave.resolve({ error: { message: "Save refused" }, ok: false })),
      );
      const byRole = await slot.findByRole("alert");
      expect(byRole.textContent).toContain("Save refused");
      await editDescription(slot.container, "Retained latest description");
      assertOrigin("Retained latest description");
      expect(slot.inspection.navigateCalls).toEqual([]);

      fireEvent.click(slot.getByRole("button", { name: "Retry save" }));
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]).toMatchObject({
        description: "Retained latest description",
        taskId: task.id,
      });
      assertOrigin("Retained latest description");
      expect(slot.inspection.navigateCalls).toEqual([]);
      await act(() =>
        Promise.try(() =>
          retrySave.resolve({
            ok: true,
            task: { ...task, description: "Retained latest description" },
          }),
        ),
      );
      if (source !== "host") {
        expect(slot.inspection.navigateCalls).toEqual([
          {
            method: "toPluginPanel",
            options: { subPath: target },
            path: "tasks",
          },
        ]);
        // The SDK harness records navigation, but does not deliver host props.
        // Even a successful navigation request must not write scope prematurely.
        expect(window.localStorage.getItem(BROWSE_PREFERENCE_STORAGE_KEY)).toBe(storedBefore);
        slot.lifecycle.rerender(<Panel subPath={target} />);
      } else {
        expect(slot.inspection.navigateCalls).toEqual([]);
      }
      await slot.findByRole("button", { name: "New task" });
      expect(slot.queryByRole("textbox", { name: "Task title" })).toBeNull();
      const expectedScope =
        destination === "all" ? { kind: "all" } : { kind: "project", projectId: taskProject.id };
      expect(browsePreference().load()).toEqual(expectedScope);
      expect(
        JSON.parse(
          window.localStorage.getItem(BROWSE_PREFERENCE_STORAGE_KEY) ??
            missingValue("Expected a non-null value"),
        ),
      ).toEqual({
        scope: expectedScope,
        version: 1,
      });
      const committedWrites = storageWrites.mock.calls.filter(
        ([key]) => key === BROWSE_PREFERENCE_STORAGE_KEY,
      );
      expect(committedWrites.length).toBeGreaterThan(0);
      for (const [, value] of committedWrites) {
        expect(JSON.parse(value).scope).toEqual(expectedScope);
      }
      if (destination === "all") {
        expect(slot.getByText("All projects")).toBeTruthy();
      } else {
        expect(slot.getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe(
          "true",
        );
      }
    },
  );
});
