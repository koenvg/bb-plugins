// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { makeAttachment, makeTask, rpcInput } from "../../test-fixtures.js";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Task } from "../../shared/contract.js";

const app = await loadPluginApp(() => import("../../app"));
const Panel = (app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")).component;
afterEach(cleanup);
const tasks = [1, 2, 3].map((n) =>
  makeTask({
    description: `Description ${n}`,
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${n}`,
    key: `TSK-${n}`,
    number: n,
    title: `Title ${n}`,
  }),
);
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
const setup = function setup(overrides: Record<string, (raw: unknown) => unknown> = {}) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "task/TSK-1" },
    {
      rpc: {
        getTask: () => ({ task: null }),
        getTaskByKey: (raw) => ({
          task: tasks.find((t) => t.key === rpcInput(raw).taskKey),
        }),
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [] }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) => ({
          nextCursor: null,
          tasks: rpcInput(raw).parentTaskId ? [] : tasks,
        }),
        ...overrides,
      },
    },
  );
};
const changeDescription = async function changeDescription(
  slot: ReturnType<typeof setup>,
  text: string,
) {
  await act(() =>
    Promise.try(() => {
      const editor =
        slot.container.querySelector<HTMLElement>(".tiptap") ??
        missingValue("Expected a non-null value");
      editor.innerHTML = `<p>${text}</p>`;
      fireEvent.input(editor);
    }),
  );
};

describe("safe standalone detail navigation", () => {
  it("flushes debounced description before pager navigation, retains failure and retries the latest draft", async () => {
    const reply = deferred<unknown>();
    let attempt = 0;
    const writes: Record<string, unknown>[] = [];
    const slot = setup({
      updateTask: (raw) => {
        writes.push(rpcInput(raw));
        attempt += 1;
        return attempt === 1 ? reply.promise : { ok: true, task: tasks[0] };
      },
    });
    await slot.findByRole("textbox", { name: "Task title" });
    await slot.findByText("1 / 3");
    await changeDescription(slot, "Draft A");
    fireEvent.keyDown(window, { key: "]" });
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(slot.inspection.navigateCalls).toEqual([]);
    await changeDescription(slot, "Latest A");
    await act(() =>
      Promise.try(() => reply.resolve({ error: { message: "Cannot save" }, ok: false })),
    );
    const byRole = await slot.findByRole("alert");
    expect(byRole.textContent).toContain("Cannot save");
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.container.querySelector(".tiptap")?.textContent).toContain("Latest A");
    fireEvent.click(slot.getByRole("button", { name: "Retry save" }));
    await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(1));
    expect(writes[1]).toMatchObject({
      description: "Latest A",
      taskId: (tasks[0] ?? missingValue("Expected tasks[0]")).id,
    });
  });

  it("keeps a newer realtime snapshot when an older save response arrives later", async () => {
    const reply = deferred<unknown>();
    const saved = {
      ...(tasks[0] ?? missingValue("Expected tasks[0]")),
      title: "My title",
      updatedAt: "2026-10-02T12:00:00.000Z",
    };
    let current = tasks[0] ?? missingValue("Expected tasks[0]");
    const slot = setup({
      getTaskByKey: () => ({ task: current }),
      updateTask: () => reply.promise,
    });
    const title = await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.change(title, { target: { value: "My title" } });
    fireEvent.blur(title);
    current = {
      ...saved,
      description: "Newer server content",
      updatedAt: "2026-10-02T12:00:01.000Z",
    };
    await slot.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() =>
      expect(slot.container.querySelector(".tiptap")?.textContent).toBe("Newer server content"),
    );
    await act(() => Promise.try(() => reply.resolve({ ok: true, task: saved })));
    expect(slot.container.querySelector(".tiptap")?.textContent).toBe("Newer server content");
  });
  it("waits for a property write, then accepts later server edits rather than freezing the local value", async () => {
    const reply = deferred<unknown>();
    let current = tasks[0] ?? missingValue("Expected tasks[0]");
    const slot = setup({
      getTaskByKey: () => ({ task: current }),
      updateTask: () => reply.promise,
    });
    await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.keyDown(window, { key: "p" });
    fireEvent.click(await slot.findByRole("menuitem", { name: /High/u }));
    fireEvent.keyDown(window, { key: "]" });
    expect(slot.inspection.navigateCalls).toEqual([]);
    current = {
      ...current,
      priority: "high",
      updatedAt: "2026-10-02T12:00:00.000Z",
    };
    await act(() => Promise.try(() => reply.resolve({ ok: true, task: current })));
    await waitFor(() => expect(slot.inspection.navigateCalls).toHaveLength(1));
    // The fake host records navigation without changing props, so the editor stays mounted.
    current = {
      ...current,
      priority: "urgent",
      updatedAt: "2026-10-02T12:00:01.000Z",
    };
    await slot.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() =>
      expect(slot.getAllByRole("button", { name: /Urgent/u }).length).toBeGreaterThan(0),
    );
  });
  it("preserves saved descriptions and task files through A-B-A navigation", async () => {
    const records = tasks.map((task) => ({ ...task }));
    const file = makeAttachment((records[0] ?? missingValue("Expected records[0]")).id);
    const writes: Record<string, unknown>[] = [];
    const slot = setup({
      getTaskByKey: (raw) => ({ task: records.find((t) => t.key === rpcInput(raw).taskKey) }),
      listAttachments: (raw) => ({
        attachments: rpcInput(raw).taskId === file.taskId ? [file] : [],
      }),
      updateTask: (raw) => {
        const input = rpcInput(raw);
        writes.push(input);
        const task =
          records.find((t) => t.id === input.taskId) ?? missingValue("Expected a non-null value");
        Object.assign(task, input);
        return { ok: true, task };
      },
    });
    await slot.findByRole("textbox", { name: "Task title" });
    const origin = slot.container.querySelector(".tiptap");
    await changeDescription(slot, "Saved A");
    slot.lifecycle.rerender(<Panel subPath="task/TSK-2" />);
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 2"),
    );
    expect(slot.queryByText("a.txt")).toBeNull();
    expect(slot.container.textContent).not.toContain("Saved A");
    slot.lifecycle.rerender(<Panel subPath="task/TSK-1" />);
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 1"),
    );
    expect(slot.container.querySelector(".tiptap")).not.toBe(origin);
    expect(slot.container.querySelector(".tiptap")?.textContent).toBe("Saved A");
    expect(slot.getByText("a.txt")).toBeTruthy();
    expect(writes).toMatchObject([
      { description: "Saved A", taskId: (records[0] ?? missingValue("Expected records[0]")).id },
    ]);
    expect(
      slot.inspection.rpcCalls.filter((c) => ["createComment", "delegate"].includes(c.method)),
    ).toEqual([]);
  });
  it("captures an unblurred title and holds external route changes until confirmation", async () => {
    const reply = deferred<unknown>();
    const writes: Record<string, unknown>[] = [];
    const slot = setup({
      updateTask: (raw) => {
        writes.push(rpcInput(raw));
        return reply.promise;
      },
    });
    const title = await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.change(title, { target: { value: "Unblurred title" } });
    slot.lifecycle.rerender(<Panel subPath="task/TSK-2" />);
    slot.lifecycle.rerender(<Panel subPath="task/TSK-3" />);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(
      (slot.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).value,
    ).toContain("Unblurred title");
    expect(writes[0]).toMatchObject({
      taskId: (tasks[0] ?? missingValue("Expected tasks[0]")).id,
      title: "Unblurred title",
    });
    await act(() => Promise.try(() => reply.resolve({ ok: true, task: tasks[0] })));
    await waitFor(() =>
      expect(
        (slot.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).value,
      ).toContain("Title 3"),
    );
    expect(
      slot.inspection.rpcCalls.some(
        (call) => call.method === "getTaskByKey" && rpcInput(call.input).taskKey === "TSK-2",
      ),
    ).toBe(false);
  });

  it("shows a retryable lookup error for B without reusing A content", async () => {
    let fail = true;
    const slot = setup({
      getTaskByKey: (raw) => {
        if (rpcInput(raw).taskKey === "TSK-1") {
          return { task: tasks[0] };
        }
        if (fail) {
          throw new Error("B unavailable");
        }
        return { task: tasks[1] };
      },
    });
    await slot.findByRole("textbox", { name: "Task title" });
    slot.lifecycle.rerender(<Panel subPath="task/TSK-2" />);
    await slot.findByText("B unavailable");
    expect(slot.queryByRole("textbox", { name: "Task title" })).toBeNull();
    expect(slot.container.textContent).not.toContain("Description 1");
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 2"),
    );
  });
  it("never renders late A data or A's local subtask form under B", async () => {
    const late = deferred<{ task: Task }>();
    let first = true;
    const slot = setup({
      getTaskByKey: (raw) => {
        if (rpcInput(raw).taskKey === "TSK-1") {
          if (first) {
            first = false;
            return { task: tasks[0] };
          }
          return late.promise;
        }
        return { task: tasks[1] };
      },
    });
    await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.click(slot.getByRole("button", { name: "Add sub-task" }));
    fireEvent.change(slot.getByPlaceholderText("Sub-task of TSK-1…"), {
      target: { value: "Only A" },
    });
    await slot.behavior.emitRealtime("tasks:changed", {});
    slot.lifecycle.rerender(<Panel subPath="task/TSK-2" />);
    await waitFor(() =>
      expect(
        (slot.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).value,
      ).toContain("Title 2"),
    );
    expect(slot.queryByDisplayValue("Only A")).toBeNull();
    await act(() =>
      Promise.try(() => late.resolve({ task: tasks[0] ?? missingValue("Expected tasks[0]") })),
    );
    expect(
      (slot.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).value,
    ).toContain("Title 2");
  });
});
