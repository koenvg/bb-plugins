// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeTask, rpcInput } from "../test-fixtures.js";
import { EMPTY_FILTERS } from "../views/list/filter-bar.js";
import { storeListPreference } from "../views/list/list-preference.js";
import type { ListPreference } from "../views/list/list-preference.js";
import { storeExpandedTasks } from "../views/list/expanded-tasks.js";
import {
  acceptNavigation,
  deferred,
  Panel,
  project,
  row,
  setup,
  registerWorkspaceTestLifecycle,
} from "./browse-workspace.test-support.js";

registerWorkspaceTestLifecycle();
const priorityByNumber: Readonly<Record<number, "urgent" | "high">> = {
  2: "high",
  3: "urgent",
  4: "urgent",
  5: "high",
};
const records = [1, 2, 3, 4, 5, 6].map((n) =>
  makeTask({
    description: `Description ${n}`,
    id: `task-${n}`,
    key: `TSK-${n}`,
    number: n,
    parentTaskId: n === 3 ? "task-2" : null,
    position: n * 1024,
    priority: priorityByNumber[n] ?? "low",
    projectId: project.id,
    status: n === 5 ? "done" : "todo",
    title: `Title ${n}`,
  }),
);
const fixture = function fixture(
  subPath: string,
  overrides: Record<string, (raw: unknown) => unknown> = {},
) {
  return setup(subPath, {
    getTaskByKey: (raw) => ({ task: records.find((t) => t.key === rpcInput(raw).taskKey) ?? null }),
    listTasks: (raw) => ({ nextCursor: null, tasks: rpcInput(raw).parentTaskId ? [] : records }),
    ...overrides,
  });
};
const keysRead = (slot: ReturnType<typeof setup>) =>
  slot.inspection.rpcCalls
    .filter((call) => call.method === "getTaskByKey")
    .map((call) => rpcInput(call.input).taskKey);
const preference = (patch: Partial<ListPreference> = {}): ListPreference => ({
  collapsedStatuses: [],
  filters: EMPTY_FILTERS,
  sort: "manual",
  ...patch,
});

describe("prefetch from the rendered visible order", () => {
  it.each([
    {
      expanded: true,
      expected: ["TSK-2", "TSK-1", "TSK-3"],
      name: "expanded manual order",
      patch: {},
      selected: 2,
    },
    {
      expanded: false,
      expected: ["TSK-2", "TSK-1", "TSK-4"],
      name: "collapsed child order",
      patch: {},
      selected: 2,
    },
    {
      expanded: true,
      expected: ["TSK-2", "TSK-4", "TSK-3"],
      name: "priority sorted order",
      patch: { sort: "priority" as const },
      selected: 2,
    },
    {
      expanded: true,
      expected: ["TSK-3", "TSK-2", "TSK-4"],
      name: "filtered child with dimmed parent",
      patch: { filters: { ...EMPTY_FILTERS, priorities: ["urgent" as const] } },
      selected: 3,
    },
    {
      expanded: true,
      expected: ["TSK-5"],
      name: "collapsed status order",
      patch: { collapsedStatuses: ["todo" as const] },
      selected: 5,
    },
  ])("warms only immediate neighbors in $name", async ({ expanded, selected, patch, expected }) => {
    storeListPreference("all", preference(patch));
    storeExpandedTasks("all", new Set(expanded ? ["task-2"] : []), new Set(["task-2"]));
    const slot = fixture(`all?task=TSK-${selected}`);
    await slot.findByRole("textbox", { name: "Task title" });
    await waitFor(() => expect(keysRead(slot)).toEqual(expected));
    await act(async () => {});
    expect(keysRead(slot)).toEqual(expected);
    expect(slot.inspection.navigateCalls).toEqual([]);
    for (const method of ["listAttachments", "listTaskThreads", "listTaskPullRequests"]) {
      const calls = slot.inspection.rpcCalls.filter((call) => call.method === method);
      expect(calls, method).toHaveLength(1);
      expect(rpcInput((calls[0] ?? missingValue("Expected calls[0]")).input).taskId, method).toBe(
        `task-${selected}`,
      );
    }
  });

  it("uses only the new scope after an unsettled scope change", async () => {
    const previous = deferred<unknown>();
    const nextList = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      getTaskByKey: (raw) =>
        ["TSK-1", "TSK-4"].includes(String(rpcInput(raw).taskKey))
          ? previous.promise
          : { task: records.find((task) => task.key === rpcInput(raw).taskKey) },
      listTasks: (raw) =>
        rpcInput(raw).activeOnly
          ? nextList.promise
          : { nextCursor: null, tasks: rpcInput(raw).parentTaskId ? [] : records },
    });
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]));
    slot.lifecycle.rerender(<Panel subPath="active?task=TSK-2" />);
    await act(async () => {});
    expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]);
    // Both old transports finish with unusable keys, but must not schedule the old order.
    await act(() => Promise.try(() => previous.resolve({ task: null })));
    expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]);
    await act(() =>
      Promise.try(() => nextList.resolve({ nextCursor: null, tasks: [records[1], records[5]] })),
    );
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4", "TSK-6"]));
    expect(slot.queryByRole("button", { name: "Open TSK-1: Title 1" })).toBeNull();
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 2");
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("replaces neighbors when a filter hides a task and expands its matching sibling", async () => {
    const old = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      getTaskByKey: (raw) =>
        ["TSK-1", "TSK-4"].includes(String(rpcInput(raw).taskKey))
          ? old.promise
          : { task: records.find((task) => task.key === rpcInput(raw).taskKey) },
    });
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]));
    fireEvent.pointerDown(slot.getByRole("button", { name: "Priority" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Urgent/u }));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(slot.queryByRole("button", { name: "Open TSK-1: Title 1" })).toBeNull(),
    );
    await slot.findByRole("button", { name: "Open TSK-3: Title 3" });
    await act(() => Promise.try(() => old.resolve({ task: null })));
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4", "TSK-3"]));
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 2");
  });

  it("does not issue reads from an unsettled or failed initial list", async () => {
    const pending = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      listTasks: async () => {
        await pending.promise;
        throw new Error("List offline");
      },
    });
    await act(async () => {});
    expect(keysRead(slot)).toEqual([]);
    await act(() => Promise.try(() => pending.resolve({})));
    await slot.findByText("List offline");
    expect(keysRead(slot)).toEqual([]);
  });

  it("shows an adjacent task on its first visit without a loading gap or repeated lookup", async () => {
    const slot = fixture("all?task=TSK-2");
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]));
    await act(async () => {});
    fireEvent.click(row(slot, 4));
    await acceptNavigation(slot);
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 4");
    expect(slot.container.querySelector('[data-detail-key="TSK-4"]')?.textContent).toContain(
      "Description 4",
    );
    expect(slot.queryByText("Loading TSK-4…")).toBeNull();
    expect(keysRead(slot).filter((key) => key === "TSK-4")).toHaveLength(1);
  });

  it("waits for selected success and lets navigation share an issued adjacent read", async () => {
    const selected = deferred<unknown>();
    const next = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      getTaskByKey: (raw) => {
        const { taskKey } = rpcInput(raw);
        if (taskKey === "TSK-2") {
          return selected.promise;
        }
        if (taskKey === "TSK-4") {
          return next.promise;
        }
        return { task: records.find((task) => task.key === taskKey) };
      },
    });
    await slot.findByText("Loading TSK-2…");
    expect(keysRead(slot)).toEqual(["TSK-2"]);
    await act(() => Promise.try(() => selected.resolve({ task: records[1] })));
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]));
    fireEvent.click(row(slot, 4));
    await acceptNavigation(slot);
    expect(slot.getByText("Loading TSK-4…")).toBeTruthy();
    expect(keysRead(slot).filter((key) => key === "TSK-4")).toHaveLength(1);
    await act(() => Promise.try(() => next.resolve({ task: records[3] })));
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 4");
  });

  it("replaces collapse speculation and late hidden responses cannot navigate or steal focus", async () => {
    storeExpandedTasks("all", new Set(["task-2"]), new Set(["task-2"]));
    const hidden = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      getTaskByKey: (raw) =>
        rpcInput(raw).taskKey === "TSK-3"
          ? hidden.promise
          : { task: records.find((task) => task.key === rpcInput(raw).taskKey) },
    });
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-3"]));
    fireEvent.click(slot.getByRole("button", { name: "Collapse subtasks of TSK-2" }));
    await waitFor(() =>
      expect(slot.queryByRole("button", { name: "Open TSK-3: Title 3" })).toBeNull(),
    );
    await waitFor(() => expect(keysRead(slot)).toContain("TSK-4"));
    row(slot, 2).focus();
    const focused = document.activeElement;
    const calls = slot.inspection.rpcCalls.length;
    const opens = slot.inspection.experimental_panelCalls.length;
    await act(() => Promise.try(() => hidden.resolve({ task: records[2] })));
    expect(document.activeElement).toBe(focused);
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(slot.inspection.experimental_panelCalls).toHaveLength(opens);
    expect(slot.inspection.rpcCalls).toHaveLength(calls);
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty("value", "Title 2");
  });

  it("does not reopen a parked native tab when speculation completes, and stops on unmount", async () => {
    const next = deferred<unknown>();
    const slot = fixture("all?task=TSK-2", {
      getTaskByKey: (raw) =>
        rpcInput(raw).taskKey === "TSK-4"
          ? next.promise
          : { task: records.find((task) => task.key === rpcInput(raw).taskKey) },
    });
    await waitFor(() => expect(keysRead(slot)).toEqual(["TSK-2", "TSK-1", "TSK-4"]));
    slot.lifecycle.rerender(<Panel subPath="all?task=TSK-2" ticketVisible={false} />);
    const opens = slot.inspection.experimental_panelCalls.length;
    await act(() => Promise.try(() => next.resolve({ task: records[3] })));
    expect(slot.inspection.experimental_panelCalls).toHaveLength(opens);
    expect(slot.inspection.navigateCalls).toEqual([]);
    slot.lifecycle.unmount();
    await act(async () => {});
    const count = slot.inspection.rpcCalls.length;
    await slot.behavior.emitRealtime("tasks:changed", {});
    expect(slot.inspection.rpcCalls).toHaveLength(count);
  });
});
