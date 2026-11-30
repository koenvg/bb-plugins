// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../../api";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { rpcInput } from "../../test-fixtures.js";
import { app, createdTask, PROJECT_ID, project } from "./manage.test-support.js";

afterEach(cleanup);

describe("NewTaskDialog", () => {
  it("creates todo through the actual dialog with null attribution", async () => {
    const host = createFakePluginHost({ pluginId: "new-task-attribution" });
    try {
      const store = createStore(host.bb);
      const savedProject = store.tasks.createProject({
        color: project.color,
        id: PROJECT_ID,
        name: project.name,
        prefix: project.prefix,
      });
      registerTasksApi(host.bb, store);
      const calls: Record<string, unknown>[] = [];
      const slot = renderSlot(
        app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
        { subPath: PROJECT_ID },
        {
          rpc: {
            createTask: (raw) =>
              Promise.try(() => {
                calls.push(rpcInput(raw));
                return host.harness.callRpc("createTask", rpcInput(raw));
              }),
            listFolders: () => ({ folders: [] }),
            listLabels: () => ({ labels: [] }),
            listPresets: () => ({ presets: [] }),
            listProjects: () => ({ projects: [savedProject] }),
            listTasks: () => ({ nextCursor: null, tasks: [] }),
            sidebarSummary: () => ({ projects: [] }),
          },
        },
      );
      fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
      fireEvent.change(await slot.findByLabelText("Task title"), {
        target: { value: "Ready from dialog" },
      });
      fireEvent.click(slot.getByRole("button", { name: "Create task" }));
      await waitFor(() =>
        expect(store.tasks.listTasks()).toMatchObject([
          { createdByThreadId: null, status: "todo", title: "Ready from dialog" },
        ]),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.createdByThreadId ?? null).toBeNull();
      await waitFor(() => expect(slot.navigateCalls).toHaveLength(1));
      expect(host.harness.sdk.callsTo("threads.get")).toEqual([]);
    } finally {
      await host.harness.dispose();
    }
  });
  it.each([
    {
      ctrlKey: true,
      field: "Task title",
      metaKey: false,
      name: "Ctrl+Enter in title",
    },
    {
      ctrlKey: false,
      field: "Task title",
      metaKey: true,
      name: "Meta+Enter in title",
    },
    {
      ctrlKey: false,
      field: "Task title",
      metaKey: false,
      name: "Enter in title",
    },
    {
      ctrlKey: true,
      field: "Due date",
      metaKey: false,
      name: "Ctrl+Enter in due date",
    },
  ])("submits exactly once for $name", async ({ field, ctrlKey, metaKey }) => {
    const createCalls: Record<string, unknown>[] = [];
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_ID },
      {
        rpc: {
          createTask: (raw: unknown) => {
            const input = rpcInput(raw);
            createCalls.push(input);
            return { ok: true, task: createdTask(input) };
          },
          listFolders: () => ({ folders: [] }),
          listLabels: () => ({ labels: [] }),
          listPresets: () => ({ presets: [] }),
          listProjects: () => ({ projects: [project] }),
          listTasks: () => ({ tasks: [] }),
          sidebarSummary: () => ({ projects: [] }),
        },
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
    fireEvent.change(await slot.findByLabelText("Task title"), {
      target: { value: "Keyboard submission" },
    });
    fireEvent.keyDown(slot.getByLabelText(field), {
      ctrlKey,
      key: "Enter",
      metaKey,
    });
    await waitFor(() => expect(slot.navigateCalls).not.toHaveLength(0));
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({ title: "Keyboard submission" });
  });

  it("creates a task in the route's project with column defaults and navigates to it", async () => {
    const createCalls: Record<string, unknown>[] = [];
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_ID },
      {
        rpc: {
          createTask: (raw: unknown) => {
            const input = rpcInput(raw);
            createCalls.push(input);
            return { ok: true, task: createdTask(input) };
          },
          listFolders: () => ({ folders: [] }),
          listLabels: () => ({ labels: [] }),
          listPresets: () => ({ presets: [] }),
          listProjects: () => ({ projects: [project] }),
          listTasks: () => ({ tasks: [] }),
          sidebarSummary: () => ({ projects: [] }),
        },
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
    const title = await slot.findByLabelText("Task title");
    fireEvent.change(title, { target: { value: "  Ship the dialog  " } });
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]).toMatchObject({
      dueDate: null,
      labelIds: [],
      parentTaskId: null,
      priority: "none",
      projectId: PROJECT_ID,
      status: "todo",
      title: "Ship the dialog",
    });
    await waitFor(() =>
      expect(slot.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        options: { subPath: "task/TSK-5" },
        path: "tasks",
      }),
    );
  });

  it("keeps the dialog open and clears the draft when Create more is on", async () => {
    const createCalls: Record<string, unknown>[] = [];
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_ID },
      {
        rpc: {
          createTask: (raw: unknown) => {
            const input = rpcInput(raw);
            createCalls.push(input);
            return { ok: true, task: createdTask(input) };
          },
          listFolders: () => ({ folders: [] }),
          listLabels: () => ({ labels: [] }),
          listPresets: () => ({ presets: [] }),
          listProjects: () => ({ projects: [project] }),
          listTasks: () => ({ tasks: [] }),
          sidebarSummary: () => ({ projects: [] }),
        },
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
    fireEvent.click(await slot.findByRole("checkbox", { name: "Create more" }));
    const title = await slot.findByLabelText("Task title");
    fireEvent.change(title, { target: { value: "First" } });
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect((slot.getByLabelText("Task title") as HTMLInputElement).value).toBe("");
    expect(slot.navigateCalls).toEqual([]);
  });

  it("surfaces domain errors returned by createTask", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_ID },
      {
        rpc: {
          createTask: () => ({
            error: {
              code: "subtask_depth_exceeded",
              message: "Sub-tasks cannot have their own sub-tasks",
            },
            ok: false,
          }),
          listFolders: () => ({ folders: [] }),
          listLabels: () => ({ labels: [] }),
          listPresets: () => ({ presets: [] }),
          listProjects: () => ({ projects: [project] }),
          listTasks: () => ({ tasks: [] }),
          sidebarSummary: () => ({ projects: [] }),
        },
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
    fireEvent.change(await slot.findByLabelText("Task title"), {
      target: { value: "Nested" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));
    await slot.findByText("Sub-tasks cannot have their own sub-tasks");
    expect(slot.getByLabelText("Task title")).toBeDefined();
  });

  it("offers a compact create-label action when the query matches no label", async () => {
    const createLabelCalls: Record<string, unknown>[] = [];
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_ID },
      {
        rpc: {
          createLabel: (raw: unknown) => {
            const input = rpcInput(raw);
            createLabelCalls.push(input);
            return {
              label: {
                color: input.color,
                id: "01HLABELNEW00000000000000",
                name: input.name,
                projectId: PROJECT_ID,
              },
            };
          },
          listFolders: () => ({ folders: [] }),
          listLabels: () => ({
            labels: [
              {
                color: "#888",
                id: "01HLABELDOCS0000000000000",
                name: "docs",
                projectId: PROJECT_ID,
              },
            ],
          }),
          listPresets: () => ({ presets: [] }),
          listProjects: () => ({ projects: [project] }),
          listTasks: () => ({ tasks: [] }),
          sidebarSummary: () => ({ projects: [] }),
        },
      },
    );
    fireEvent.click(await slot.findByRole("button", { name: /New task/u }));
    fireEvent.click(await slot.findByRole("button", { name: /Labels/u }));
    const search = await slot.findByPlaceholderText("Add labels…");
    fireEvent.change(search, { target: { value: "  dank  " } });

    const createBtn = await slot.findByRole("button", {
      name: /Create .*dank/u,
    });
    const emptyContainer = createBtn.closest("[cmdk-empty]");
    expect(emptyContainer).not.toBeNull();

    fireEvent.click(createBtn);
    await waitFor(() => expect(createLabelCalls).toHaveLength(1));
    expect(createLabelCalls[0]).toMatchObject({
      name: "dank",
      projectId: PROJECT_ID,
    });
  });
});
