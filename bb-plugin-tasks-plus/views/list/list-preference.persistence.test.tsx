// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import type { Task } from "../../shared/contract.js";
import { LIST_PREFERENCE_STORAGE_KEY } from "./list-preference.js";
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

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROJECT_A = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const PROJECT_B = "01HZZZZZZZZZZZZZZZZZZZZZP2";

const projectA = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_A,
  linkedBbProjectId: null,
  name: "Alpha",
  nextTaskNumber: 5,
  prefix: "ALP",
};

const projectB = {
  color: "green",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_B,
  linkedBbProjectId: null,
  name: "Beta",
  nextTaskNumber: 5,
  prefix: "BET",
};

const task = function task(
  projectId: string,
  number: number,
  status: Task["status"],
  priority: Task["priority"] = "none",
): Task {
  const prefix = projectId === PROJECT_A ? "ALP" : "BET";
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZT${projectId.slice(-2)}${number}`,
    key: `${prefix}-${number}`,
    number,
    position: number,
    priority,
    projectId,
    status,
    title: `Task ${number}`,
  });
};

const tasksA = [
  task(PROJECT_A, 1, "todo", "none"),
  task(PROJECT_A, 2, "todo", "urgent"),
  task(PROJECT_A, 3, "done", "low"),
];

const tasksB = [task(PROJECT_B, 1, "todo"), task(PROJECT_B, 2, "in_progress")];

const applyListFilters = function applyListFilters(
  tasks: Task[],
  input: Record<string, unknown>,
): Task[] {
  let next = tasks;
  if (Array.isArray(input.statuses) && input.statuses.length > 0) {
    const allowed = new Set(input.statuses);
    next = next.filter((item) => allowed.has(item.status));
  }
  if (Array.isArray(input.priorities) && input.priorities.length > 0) {
    const allowed = new Set(input.priorities);
    next = next.filter((item) => allowed.has(item.priority));
  }
  return next;
};

const LABEL_BUG = "01HZZZZZZZZZZZZZZZZZZZZLB1";
const LABEL_UX = "01HZZZZZZZZZZZZZZZZZZZZLB2";

const labelsA = [
  {
    color: "#ef4444",
    id: LABEL_BUG,
    name: "Bug",
    projectId: PROJECT_A,
  },
  {
    color: "#3b82f6",
    id: LABEL_UX,
    name: "UX",
    projectId: PROJECT_A,
  },
];

const baseRpc = function baseRpc(
  overrides: Record<string, unknown> = {},
  listTasksCalls: Record<string, unknown>[] = [],
) {
  return {
    listAttachments: () => ({ attachments: [] }),
    listFolders: () => ({ folders: [] }),
    listLabels: (input: unknown) => ({
      labels: rpcInput(input).projectId === PROJECT_A ? labelsA : [],
    }),
    listPresets: () => ({ presets: [] }),
    listProjects: () => ({ projects: [projectA, projectB] }),
    listTaskThreads: () => ({ taskThreads: [] }),
    listTasks: (raw: unknown) => {
      const input = rpcInput(raw);
      listTasksCalls.push(input);
      let tasks: Task[];
      if (input.activeOnly) {
        tasks = [
          task(PROJECT_A, 9, "in_progress", "high"),
          task(PROJECT_B, 9, "in_progress", "high"),
        ];
      } else if (input.projectId === PROJECT_A) {
        tasks = tasksA.map((item, index) => {
          if (index === 0) {
            return { ...item, labelIds: [LABEL_BUG] };
          }
          if (index === 1) {
            return { ...item, labelIds: [LABEL_UX] };
          }
          return item;
        });
      } else if (input.projectId === PROJECT_B) {
        tasks = tasksB;
      } else {
        tasks = [...tasksA, ...tasksB];
      }
      let next = applyListFilters(tasks, input);
      const { labelIds } = input;
      if (Array.isArray(labelIds)) {
        if (labelIds.length === 0) {
          next = [];
        } else {
          const allowed = new Set(labelIds);
          next = next.filter((item) => item.labelIds.some((id) => allowed.has(id)));
        }
      }
      return { tasks: next };
    },
    sidebarSummary: () => ({ projects: [] }),
    ...overrides,
  };
};

const renderProject = function renderProject(projectId: string) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: projectId },
    { rpc: baseRpc() },
  );
};

const selectSort = async function selectSort(
  slot: ReturnType<typeof renderProject>,
  label: string,
) {
  fireEvent.click(slot.getByRole("button", { name: /Sort/u }));
  const drawer = await slot.findByRole("dialog", { name: "Sort tasks" });
  fireEvent.click(await within(drawer).findByRole("menuitemcheckbox", { name: label }));
};

const pageKeyboardEscape = function pageKeyboardEscape(
  slot: ReturnType<typeof renderProject>,
): void {
  fireEvent.keyDown(slot.container.ownerDocument, { key: "Escape" });
};

it("preserves All tasks section choices through sort, filter, clear and navigation return", async () => {
  const slot = renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "all" },
    { rpc: baseRpc() },
  );
  await slot.findByText("ALP-1");
  fireEvent.click(slot.getByRole("button", { name: "Todo" }));
  await selectSort(slot, "Priority");
  pageKeyboardEscape(slot);
  fireEvent.click(slot.getByRole("button", { name: /^Status/u }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Done/u }));
  pageKeyboardEscape(slot);
  await slot.findByText("ALP-3");
  fireEvent.click(slot.getByRole("button", { name: /Clear/u }));
  const header = await slot.findByRole("button", { name: "Todo" });
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText("ALP-1")).toBeNull();
  const saved = JSON.parse(
    window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY) ??
      missingValue("Expected a non-null value"),
  ).scopes.all;
  expect(saved.collapsedStatuses).toEqual(["todo"]);
  expect(saved.sort).toBe("priority");
  expect(saved.filters.statuses).toEqual([]);
  slot.lifecycle.unmount();
  const remount = renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "all" },
    { rpc: baseRpc() },
  );
  const byRole = await remount.findByRole("button", { name: "Todo" });
  expect(byRole.getAttribute("aria-expanded")).toBe("false");
  expect(remount.queryByText("ALP-1")).toBeNull();
  expect(remount.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority");
});

describe("list filter/sort preference persistence", () => {
  it("restores sort and filters after unmount (navigation / remount)", async () => {
    const registration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
    const slot = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await slot.findByText("ALP-1");

    await selectSort(slot, "Priority");
    await waitFor(() =>
      expect(slot.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority"),
    );

    fireEvent.click(slot.getByRole("button", { name: /^Status/u }));
    const doneOption = await slot.findByRole("menuitemcheckbox", {
      name: /Done/u,
    });
    fireEvent.click(doneOption);

    await waitFor(() => {
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).not.toBeNull();
    });

    slot.lifecycle.unmount();

    const remounted = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await remounted.findByText("ALP-3");
    expect(remounted.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority");
    expect(remounted.getByRole("button", { name: /^Status/u }).textContent).toContain("Done");
    expect(remounted.queryByText("ALP-1")).toBeNull();
    expect(remounted.queryByText("ALP-2")).toBeNull();
    expect(remounted.getByText("ALP-3")).toBeDefined();
  });

  it("keeps project A and project B preferences independent", async () => {
    const registration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
    const slotA = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await slotA.findByText("ALP-1");
    await selectSort(slotA, "Priority");
    await waitFor(() =>
      expect(slotA.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority"),
    );
    slotA.lifecycle.unmount();

    const slotB = renderSlot(registration, { subPath: PROJECT_B }, { rpc: baseRpc() });
    await slotB.findByText("BET-1");
    expect(slotB.getByRole("button", { name: /Sort/u }).textContent).not.toContain("Priority");
    await selectSort(slotB, "Due date");
    await waitFor(() =>
      expect(slotB.getByRole("button", { name: /Sort/u }).textContent).toContain("Due date"),
    );
    slotB.lifecycle.unmount();

    const backToA = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await backToA.findByText("ALP-1");
    expect(backToA.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority");
    expect(backToA.getByRole("button", { name: /Sort/u }).textContent).not.toContain("Due date");
  });

  it("remembers an explicit clear across remount", async () => {
    const registration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        scopes: {
          [`project:${PROJECT_A}`]: {
            filters: {
              labelNames: [],
              priorities: [],
              statuses: ["done"],
            },
            sort: "priority",
          },
        },
        version: 1,
      }),
    );

    const slot = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await slot.findByText("ALP-3");
    fireEvent.click(slot.getByRole("button", { name: /Clear/u }));
    await waitFor(() => {
      expect(slot.queryByText("ALP-1")).not.toBeNull();
    });
    expect(slot.queryByRole("button", { name: /Clear/u })).toBeNull();

    slot.lifecycle.unmount();
    const remounted = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await remounted.findByText("ALP-1");
    expect(remounted.queryByRole("button", { name: /Clear/u })).toBeNull();
    expect(remounted.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority");
    expect(remounted.getByText("ALP-2")).toBeDefined();
  });

  it("keeps filtering usable when storage rejects writes", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    const slot = renderProject(PROJECT_A);
    await slot.findByText("ALP-1");
    await selectSort(slot, "Priority");
    await waitFor(() =>
      expect(slot.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority"),
    );
    expect(slot.getByText("ALP-2")).toBeDefined();
  });

  it("isolates All tasks preference from Active", async () => {
    const registration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
    const allSlot = renderSlot(registration, { subPath: "all" }, { rpc: baseRpc() });
    await allSlot.findByText("ALP-1");
    await selectSort(allSlot, "Priority");
    allSlot.lifecycle.unmount();

    const activeSlot = renderSlot(
      registration,
      { subPath: "active" },
      {
        rpc: baseRpc({
          listTasks: () => ({
            tasks: [task(PROJECT_A, 9, "in_progress", "high")],
          }),
        }),
      },
    );
    await activeSlot.findByText("ALP-9");
    expect(activeSlot.getByRole("button", { name: /Sort/u }).textContent).not.toContain("Priority");
  });

  it("persists priority and label filters and sends resolved label ids", async () => {
    const registration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");
    const listTasksCalls: Record<string, unknown>[] = [];
    const rpc = baseRpc({}, listTasksCalls);
    const slot = renderSlot(registration, { subPath: PROJECT_A }, { rpc });
    await slot.findByText("ALP-1");
    expect(slot.container.querySelector('[data-task-key="ALP-1"]')?.textContent).not.toContain(
      "Bug",
    );

    fireEvent.click(slot.getByRole("button", { name: /^Priority/u }));
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Urgent/u }));
    pageKeyboardEscape(slot);

    fireEvent.click(slot.getByRole("button", { name: /^Label/u }));
    fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Bug/u }));
    pageKeyboardEscape(slot);

    await waitFor(() => {
      const stored = JSON.parse(
        window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY) ??
          missingValue("Expected a non-null value"),
      );
      expect(stored.scopes[`project:${PROJECT_A}`].filters.priorities).toEqual(["urgent"]);
      expect(stored.scopes[`project:${PROJECT_A}`].filters.labelNames).toEqual(["Bug"]);
    });

    await waitFor(() => {
      expect(
        listTasksCalls.some(
          (call) =>
            Array.isArray(call.labelIds) &&
            call.labelIds.includes(LABEL_BUG) &&
            Array.isArray(call.priorities) &&
            call.priorities.includes("urgent"),
        ),
      ).toBe(true);
    });

    slot.lifecycle.unmount();
    const remounted = renderSlot(registration, { subPath: PROJECT_A }, { rpc: baseRpc() });
    await remounted.findByRole("button", { name: /Priority/u });
    expect(remounted.getByRole("button", { name: /^Priority/u }).textContent).toContain("Urgent");
    expect(remounted.getByRole("button", { name: /^Label/u }).textContent).toContain("Bug");
  });

  it("matches nothing for stale label names once the catalog is loaded", async () => {
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        scopes: {
          [`project:${PROJECT_A}`]: {
            filters: {
              labelNames: ["DeletedLabel"],
              priorities: [],
              statuses: [],
            },
            sort: "manual",
          },
        },
        version: 1,
      }),
    );
    const listTasksCalls: Record<string, unknown>[] = [];
    const rpc = baseRpc({}, listTasksCalls);
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: PROJECT_A },
      { rpc },
    );
    await slot.findByRole("button", { name: /^Label/u });
    expect(slot.getByRole("button", { name: /^Label/u }).textContent).toContain("DeletedLabel");
    await waitFor(() => {
      expect(
        listTasksCalls.some((call) => Array.isArray(call.labelIds) && call.labelIds.length === 0),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(slot.queryByText("ALP-1")).toBeNull();
      expect(slot.queryByText("ALP-2")).toBeNull();
    });
  });
});

describe("mounted section storage recovery", () => {
  it.each(["getItem", "setItem"] as const)(
    "keeps section toggles and counts usable when storage %s throws",
    async (method) => {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException("Storage is disabled", "SecurityError");
      });
      const slot = renderSlot(
        app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
        { subPath: "all" },
        { rpc: baseRpc() },
      );
      await slot.findByText("ALP-1");
      const header = slot.getByRole("button", { name: "Todo" });
      const count = header.textContent;
      fireEvent.click(header);
      await waitFor(() => expect(header.getAttribute("aria-expanded")).toBe("false"));
      expect(slot.queryByText("ALP-1")).toBeNull();
      expect(slot.queryByText("BET-1")).toBeNull();
      expect(header.textContent).toBe(count);
      expect(slot.getByText("5 tasks")).toBeDefined();
      fireEvent.click(header);
      await slot.findByText("ALP-1");
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(slot.getByText("BET-1")).toBeDefined();
    },
  );

  it.each([
    {
      doneExpanded: "false",
      name: "recognized scopes",
      scopes: {
        all: {
          collapsedStatuses: ["done"],
          filters: { labelNames: [], priorities: [], statuses: [] },
          futureField: true,
          sort: "due",
        },
      },
    },
    { doneExpanded: "true", name: "new scope encoding", scopes: "new-format" },
  ])(
    "protects future documents with $name during section, filter, clear and sort interactions",
    async ({ scopes, doneExpanded }) => {
      const future = JSON.stringify({ futureField: { keep: true }, scopes, version: 99 });
      window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, future);
      const slot = renderSlot(
        app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
        { subPath: "all" },
        { rpc: baseRpc() },
      );
      await slot.findByText("ALP-1");
      expect(slot.getByRole("button", { name: "Done" }).getAttribute("aria-expanded")).toBe(
        doneExpanded,
      );
      fireEvent.click(slot.getByRole("button", { name: "Todo" }));
      expect(slot.queryByText("ALP-1")).toBeNull();
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
      await selectSort(slot, "Priority");
      pageKeyboardEscape(slot);
      expect(slot.getByRole("button", { name: /Sort/u }).textContent).toContain("Priority");
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
      fireEvent.click(slot.getByRole("button", { name: /^Status/u }));
      fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Todo/u }));
      pageKeyboardEscape(slot);
      await slot.findByRole("button", { name: "Clear" });
      expect(slot.getByRole("button", { name: "Todo" }).getAttribute("aria-expanded")).toBe(
        "false",
      );
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
      fireEvent.click(slot.getByRole("button", { name: "Clear" }));
      await slot.findByRole("button", { name: "Done" });
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
      fireEvent.click(slot.getByRole("button", { name: "Todo" }));
      await slot.findByText("ALP-1");
      slot.lifecycle.unmount();
      const restored = renderSlot(
        app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
        { subPath: "all" },
        { rpc: baseRpc() },
      );
      await restored.findByText("ALP-1");
      expect(restored.getByRole("button", { name: "Todo" }).getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(restored.getByRole("button", { name: "Done" }).getAttribute("aria-expanded")).toBe(
        doneExpanded,
      );
      expect(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)).toBe(future);
    },
  );
});

it("restores complete section, filter and sort preferences for all four scopes from storage on fresh mounts", async () => {
  const scopes = [
    {
      count: "3",
      key: "all",
      name: "Todo",
      path: "all",
      row: "ALP-1",
      sort: "priority",
      sortName: "Priority",
      status: "todo",
    },
    {
      count: "2",
      key: "active",
      name: "In Progress",
      path: "active",
      row: "ALP-9",
      sort: "due",
      sortName: "Due date",
      status: "in_progress",
    },
    {
      count: "1",
      key: `project:${PROJECT_A}`,
      name: "Done",
      path: PROJECT_A,
      row: "ALP-3",
      sort: "due",
      sortName: "Due date",
      status: "done",
    },
    {
      count: "1",
      key: `project:${PROJECT_B}`,
      name: "Todo",
      path: PROJECT_B,
      row: "BET-1",
      sort: "priority",
      sortName: "Priority",
      status: "todo",
    },
  ];
  await Array.fromAsync(scopes, async (scope) => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: scope.path },
      { rpc: baseRpc() },
    );
    await slot.findByText(scope.row);
    await selectSort(slot, scope.sortName);
    pageKeyboardEscape(slot);
    fireEvent.click(slot.getByRole("button", { name: /^Status/u }));
    fireEvent.click(
      await slot.findByRole("menuitemcheckbox", { name: new RegExp(scope.name, "u") }),
    );
    pageKeyboardEscape(slot);
    fireEvent.click(await slot.findByRole("button", { name: scope.name }));
    await waitFor(() => expect(slot.queryByText(scope.row)).toBeNull());
    slot.lifecycle.unmount();
  });
  const saved = window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY);
  expect(
    Object.keys(JSON.parse(saved ?? missingValue("Expected saved")).scopes).toSorted(),
  ).toEqual(scopes.map((scope) => scope.key).toSorted());
  await Array.fromAsync(scopes, async (scope) => {
    const restored = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: scope.path },
      { rpc: baseRpc() },
    );
    const header = await restored.findByRole("button", { name: scope.name });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(header.textContent).toContain(scope.count);
    expect(restored.queryByText(scope.row)).toBeNull();
    expect(restored.getByRole("button", { name: /Sort/u }).textContent).toContain(scope.sortName);
    expect(restored.getByRole("button", { name: /^Status/u }).textContent).toContain(scope.name);
    expect(
      JSON.parse(
        window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY) ??
          missingValue("Expected a non-null value"),
      ).scopes[scope.key],
    ).toEqual({
      collapsedStatuses: [scope.status],
      filters: { labelNames: [], priorities: [], statuses: [scope.status] },
      sort: scope.sort,
    });
    fireEvent.click(header);
    await restored.findByText(scope.row);
    restored.lifecycle.unmount();
  });
});
