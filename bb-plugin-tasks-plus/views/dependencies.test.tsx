// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Task, TaskDependencyRef } from "../shared/contract.js";
import { makeTask, rpcInput } from "../test-fixtures.js";
import { NoopResizeObserver } from "../test-fixtures/resize-observer.js";

window.matchMedia = (query: string) => ({
  addEventListener: () => {},
  addListener: () => {},
  dispatchEvent: () => false,
  matches: false,
  media: query,
  onchange: null,
  removeEventListener: () => {},
  removeListener: () => {},
});
window.ResizeObserver ??= NoopResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../app"));

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "ABC project",
  nextTaskNumber: 9,
  prefix: "ABC",
};

const ref = function ref(number: number, status: Task["status"] = "todo") {
  return {
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `ABC-${number}`,
    status,
    title: `Task ${number}`,
  } satisfies TaskDependencyRef;
};

const open = (refs: TaskDependencyRef[]) =>
  refs.filter((r) => r.status !== "done" && r.status !== "canceled").length;

const task = function task(
  number: number,
  links: { blockedBy?: TaskDependencyRef[]; blocks?: TaskDependencyRef[] } = {},
): Task {
  const blockedBy = links.blockedBy ?? [];
  const blocks = links.blocks ?? [];
  return makeTask({
    ...ref(number),
    blocked: open(blockedBy) > 0,
    blockedBy,
    blocks,
    number,
    openBlockedCount: open(blocks),
    openBlockerCount: open(blockedBy),
    position: number,
    projectId: PROJECT_ID,
  });
};

const render = function render(tasks: Task[], subPath: string) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath },
    {
      rpc: {
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [project] }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) => {
          const input = rpcInput(raw);
          if (input.activeOnly === true) {
            return { nextCursor: null, tasks: [] };
          }
          const shown = tasks.filter((t) => {
            if (input.dependency === "ready") {
              return !t.blocked;
            }
            if (input.dependency === "blocked") {
              return t.blocked;
            }
            return true;
          });
          return { nextCursor: null, tasks: shown };
        },
        sidebarSummary: () => ({ projects: [] }),
      },
    },
  );
};

const itemFor = async function itemFor(slot: ReturnType<typeof render>, key: string) {
  await slot.findByText(key);
  const item = slot.container.querySelector(`[data-task-key="${key}"]`);
  if (item === null) {
    throw new Error(`${key} not found`);
  }
  return item as HTMLElement;
};

const tasks = [
  task(3, { blocks: [ref(5), ref(6), ref(7)] }),
  task(5, { blockedBy: [ref(3), ref(4), ref(2, "done")] }),
  task(8),
];

describe.each([
  ["list row", PROJECT_ID],
  ["board card", `${PROJECT_ID}?view=board`],
])("dependency badge on a %s", (_name, subPath) => {
  it("shows Blocked by N with the open blocker count", async () => {
    const slot = render(tasks, subPath);

    const item = await itemFor(slot, "ABC-5");

    expect(within(item).getByText("Blocked by 2 tasks")).toBeTruthy();
    expect(within(item).queryByText(/^Blocks/u)).toBeNull();
  });

  it("shows Blocks N for a task that blocks open work", async () => {
    const slot = render(tasks, subPath);

    const item = await itemFor(slot, "ABC-3");

    expect(within(item).getByText("Blocks 3 tasks")).toBeTruthy();
    expect(within(item).queryByText(/^Blocked by/u)).toBeNull();
  });

  it("shows no badge for a task with no links", async () => {
    const slot = render(tasks, subPath);

    const item = await itemFor(slot, "ABC-8");

    expect(within(item).queryByText(/^Blocked by|^Blocks/u)).toBeNull();
  });

  it.each([
    [[ref(3)], "Blocked by 1 task"],
    [[], null],
    [[ref(3), ref(4, "canceled")], "Blocked by 1 task"],
  ] as const)("uses only task blockers with creator attribution", async (refs, label) => {
    const entry = { ...task(5, { blockedBy: [...refs] }), createdByThreadId: "thr_creator" };
    const slot = render([entry], subPath);
    const item = await itemFor(slot, "ABC-5");
    if (label) {
      expect(within(item).getByText(label).textContent).toBe(label);
    } else {
      expect(within(item).queryByText(/^Blocked by/u)).toBeNull();
    }
    expect(slot.inspection.sdkCalls).toEqual([]);
  });
});

const pick = async function pick(slot: ReturnType<typeof render>, option: string) {
  fireEvent.pointerDown(await slot.findByRole("button", { name: /Dependencies/u }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: option }));
};

describe("dependency filter", () => {
  it("shows every task for All", async () => {
    const slot = render(tasks, PROJECT_ID);

    await itemFor(slot, "ABC-8");

    expect(slot.queryByText("ABC-3")).toBeTruthy();
    expect(slot.queryByText("ABC-5")).toBeTruthy();
  });

  it("shows only ready tasks for Ready and keeps the choice", async () => {
    const slot = render(tasks, PROJECT_ID);
    await itemFor(slot, "ABC-5");

    await pick(slot, "Ready");

    await waitFor(() => expect(slot.queryByText("ABC-5")).toBeNull());
    expect(slot.queryByText("ABC-3")).toBeTruthy();
    expect(slot.queryByText("ABC-8")).toBeTruthy();
    expect(
      slot.rpcCalls.some(
        (call) =>
          call.method === "listTasks" &&
          (call.input as { dependency?: string }).dependency === "ready",
      ),
    ).toBe(true);
    expect(window.localStorage.getItem("bb-tasks:list-preferences")).toContain(
      '"dependency":"ready"',
    );
  });

  it("shows only blocked tasks for Blocked", async () => {
    const slot = render(tasks, PROJECT_ID);
    await itemFor(slot, "ABC-5");

    await pick(slot, "Blocked");

    await waitFor(() => expect(slot.queryByText("ABC-3")).toBeNull());
    expect(slot.queryByText("ABC-8")).toBeNull();
    expect(slot.queryByText("ABC-5")).toBeTruthy();
  });

  it("shows only ready or blocked cards on the board", async () => {
    const slot = render(tasks, `${PROJECT_ID}?view=board`);
    await itemFor(slot, "ABC-5");

    await pick(slot, "Ready");

    await waitFor(() => expect(slot.queryByText("ABC-5")).toBeNull());
    expect(slot.queryByText("ABC-3")).toBeTruthy();
    expect(slot.queryByText("ABC-8")).toBeTruthy();

    await pick(slot, "Blocked");

    await waitFor(() => expect(slot.queryByText("ABC-3")).toBeNull());
    expect(slot.queryByText("ABC-8")).toBeNull();
    expect(slot.queryByText("ABC-5")).toBeTruthy();
  });
});
