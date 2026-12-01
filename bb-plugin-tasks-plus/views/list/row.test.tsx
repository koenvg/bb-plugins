// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import type { Task, TaskMutationResult } from "../../shared/contract.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

window.matchMedia = (query: string) => ({
  addEventListener: () => {},
  addListener: () => {},
  dispatchEvent: () => false,
  matches: query === COMPACT_VIEWPORT_QUERY,
  media: query,
  onchange: null,
  removeEventListener: () => {},
  removeListener: () => {},
});
window.ResizeObserver ??= NoopResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 5,
  prefix: "TSK",
};

const label = {
  color: "#e5484d",
  id: "01HZZZZZZZZZZZZZZZZZZZZLBL",
  name: "Bug",
  projectId: PROJECT_ID,
};

const task = function task(overrides: Partial<Task> & Pick<Task, "id" | "number">): Task {
  return makeTask({
    key: `TSK-${overrides.number}`,
    position: overrides.number,
    projectId: PROJECT_ID,
    title: `Task ${overrides.number}`,
    ...overrides,
  });
};

interface Options {
  updateTask?: (input: Record<string, unknown>) => TaskMutationResult;
}

const renderList = function renderList(tasks: Task[], options: Options = {}) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: PROJECT_ID },
    {
      rpc: {
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [label] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [project] }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: () => ({ tasks }),
        sidebarSummary: () => ({ projects: [] }),
        updateTask: (raw) => {
          const input = rpcInput(raw);
          if (options.updateTask) {
            return options.updateTask(input);
          }
          const current =
            tasks.find((entry) => entry.id === input.taskId) ??
            missingValue("Expected a non-null value");
          return { ok: true, task: { ...current, ...input } };
        },
      },
    },
  );
};

const rowFor = async function rowFor(slot: ReturnType<typeof renderList>, key: string) {
  await slot.findByText(key);
  const row = slot.container.querySelector(`[data-task-key="${key}"]`);
  if (row === null) {
    throw new Error(`row ${key} not found`);
  }
  return row as HTMLElement;
};

describe("inline row editing", () => {
  it("keeps labeled parent and subtask rows free of label badges", async () => {
    const parent = task({ id: "01HZPARENT", labelIds: [label.id], number: 1 });
    const child = task({
      id: "01HZCHILD",
      labelIds: [label.id],
      number: 2,
      parentTaskId: parent.id,
    });
    const slot = renderList([parent, child]);
    const parentRow = await rowFor(slot, parent.key);
    fireEvent.click(within(parentRow).getByRole("button", { name: "Expand subtasks of TSK-1" }));
    const childRow = await rowFor(slot, child.key);

    expect(within(parentRow).queryAllByText(label.name)).toHaveLength(0);
    expect(within(childRow).queryAllByText(label.name)).toHaveLength(0);
    expect(parent.labelIds).toEqual([label.id]);
    expect(child.labelIds).toEqual([label.id]);
    expect(slot.rpcCalls.some((call) => call.method === "updateTask")).toBe(false);
  });

  it("edits labels through the row context menu without showing badges", async () => {
    const slot = renderList([task({ id: "01HZT1", number: 1 })]);
    const row = await rowFor(slot, "TSK-1");
    fireEvent.contextMenu(row);
    const labelsMenu = await slot.findByRole("menuitem", { name: "Labels" });
    fireEvent.keyDown(labelsMenu, { key: "ArrowRight" });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: label.name }));
    await waitFor(() =>
      expect(
        slot.rpcCalls.some(
          (call) =>
            call.method === "updateTask" &&
            (call.input as { labelIds?: string[] }).labelIds?.includes(label.id),
        ),
      ).toBe(true),
    );
    fireEvent.keyDown(slot.getByRole("menuitemcheckbox", { name: label.name }), {
      key: "Escape",
    });
    expect(within(row).queryAllByText(label.name)).toHaveLength(0);
  });
  it("optimistically applies a status change and persists it", async () => {
    const slot = renderList([task({ id: "01HZT1", number: 1 })]);
    const row = await rowFor(slot, "TSK-1");

    fireEvent.click(
      within(row).getByRole("button", {
        name: /Change status, currently Todo/u,
      }),
    );
    const drawer = await slot.findByRole("dialog", { name: "Change status" });
    fireEvent.click(await within(drawer).findByRole("menuitem", { name: /Done/u }));

    await waitFor(() =>
      expect(
        slot.rpcCalls.some(
          (call) =>
            call.method === "updateTask" && (call.input as { status?: string }).status === "done",
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(
        within(
          slot.container.querySelector('[data-task-key="TSK-1"]') ??
            missingValue("Expected a non-null value"),
        ).getByRole("button", {
          name: /Change status, currently Done/u,
        }),
      ).toBeTruthy(),
    );
  });

  it("optimistically applies a priority change", async () => {
    const slot = renderList([task({ id: "01HZT1", number: 1 })]);
    const row = await rowFor(slot, "TSK-1");

    fireEvent.click(
      within(row).getByRole("button", {
        name: /Set priority, currently No priority/u,
      }),
    );
    const drawer = await slot.findByRole("dialog", { name: "Set priority" });
    fireEvent.click(await within(drawer).findByRole("menuitem", { name: /Urgent/u }));

    await waitFor(() =>
      expect(
        slot.rpcCalls.some(
          (call) =>
            call.method === "updateTask" &&
            (call.input as { priority?: string }).priority === "urgent",
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(
        within(
          slot.container.querySelector('[data-task-key="TSK-1"]') ??
            missingValue("Expected a non-null value"),
        ).getByRole("button", {
          name: /currently Urgent/u,
        }),
      ).toBeTruthy(),
    );
  });

  it("rolls back and surfaces an error when the mutation fails", async () => {
    const slot = renderList([task({ id: "01HZT1", number: 1 })], {
      updateTask: () => ({
        error: { code: "task_parent_invalid", message: "Server rejected it" },
        ok: false,
      }),
    });
    const row = await rowFor(slot, "TSK-1");

    fireEvent.click(
      within(row).getByRole("button", {
        name: /Change status, currently Todo/u,
      }),
    );
    const drawer = await slot.findByRole("dialog", { name: "Change status" });
    fireEvent.click(await within(drawer).findByRole("menuitem", { name: /Done/u }));

    await slot.findByText("Server rejected it");
    await waitFor(() =>
      expect(
        within(
          slot.container.querySelector('[data-task-key="TSK-1"]') ??
            missingValue("Expected a non-null value"),
        ).getByRole("button", {
          name: /Change status, currently Todo/u,
        }),
      ).toBeTruthy(),
    );
  });

  it("only issues a mutation when the value actually changes", async () => {
    const slot = renderList([task({ id: "01HZT1", number: 1, status: "todo" })]);
    const row = await rowFor(slot, "TSK-1");

    fireEvent.click(
      within(row).getByRole("button", {
        name: /Change status, currently Todo/u,
      }),
    );
    const drawer = await slot.findByRole("dialog", { name: "Change status" });
    fireEvent.click(await within(drawer).findByRole("menuitem", { name: /Todo/u }));

    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.rpcCalls.some((call) => call.method === "updateTask")).toBe(false);
  });
});
