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
const PRESET_ID = "01HZZZZZZZZZZZZZZZZZZZZZR1";

const ref = function ref(number: number, status: Task["status"] = "todo") {
  return {
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `ABC-${number}`,
    status,
    title: `Task ${number}`,
  } satisfies TaskDependencyRef;
};

const task = function task(number: number, blockedBy: TaskDependencyRef[] = []): Task {
  const open = blockedBy.filter((r) => r.status !== "done" && r.status !== "canceled").length;
  return makeTask({
    ...ref(number),
    blocked: open > 0,
    blockedBy,
    blocks: [],
    number,
    openBlockedCount: 0,
    openBlockerCount: open,
    position: number,
    projectId: PROJECT_ID,
  });
};

const blocked = task(5, [ref(3), ref(4, "in_review"), ref(2, "done")]);
const ready = task(8, [ref(2, "done")]);

const render = function render(subPath: string, detailTask: Task = blocked) {
  const tasks = [blocked, ready];
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath },
    {
      rpc: {
        boardMove: (raw) => {
          const input = rpcInput(raw);
          const current =
            tasks.find((t) => t.id === input.taskId) ?? missingValue("Expected a non-null value");
          return { ok: true, task: { ...current, status: input.status } };
        },
        delegate: () => ({ threadId: "thr_worker" }),
        getTaskByKey: () => ({ task: detailTask }),
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({
          presets: [
            {
              baseBranch: null,
              builtin: false,
              createdAt: "2026-07-15T00:00:00.000Z",
              environmentKind: "local",
              id: PRESET_ID,
              instructions: "",
              machineId: null,
              modelId: "opus",
              name: "Worker",
              permissionMode: "default",
              providerId: "claude",
              reasoningLevel: "default",
              serviceTier: null,
            },
          ],
        }),
        listProjects: () => ({
          projects: [
            {
              color: "blue",
              createdAt: "2026-07-15T00:00:00.000Z",
              folderId: null,
              id: PROJECT_ID,
              linkedBbProjectId: null,
              name: "ABC project",
              nextTaskNumber: 9,
              prefix: "ABC",
            },
          ],
        }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) =>
          rpcInput(raw).activeOnly === true || rpcInput(raw).parentTaskId
            ? { nextCursor: null, tasks: [] }
            : { nextCursor: null, tasks },
        sidebarSummary: () => ({ projects: [] }),
        updateTask: (raw) => {
          const input = rpcInput(raw);
          const current =
            tasks.find((t) => t.id === input.taskId) ?? missingValue("Expected a non-null value");
          return { ok: true, task: { ...current, ...input } };
        },
      },
    },
  );
};

type Slot = ReturnType<typeof render>;

const called = function called(slot: Slot, method: string): boolean {
  return slot.rpcCalls.some((call) => call.method === method);
};

const confirmDialog = async function confirmDialog(slot: Slot) {
  return within(await slot.findByRole("dialog", { name: /is blocked/u }));
};

const expectListedBlockers = async function expectListedBlockers(slot: Slot) {
  const dialog = await confirmDialog(slot);
  expect(dialog.getByText("ABC-5 is blocked")).toBeTruthy();
  const keys = [...document.querySelectorAll<HTMLElement>("[data-blocker-key]")].map(
    (item) => item.dataset.blockerKey,
  );
  expect(keys).toEqual(["ABC-3", "ABC-4"]);
};

const itemFor = async function itemFor(slot: Slot, key: string) {
  await slot.findByText(key);
  const item = slot.container.querySelector(`[data-task-key="${key}"]`);
  if (item === null) {
    throw new Error(`${key} not found`);
  }
  return item as HTMLElement;
};

const pickListStatus = async function pickListStatus(slot: Slot, key: string) {
  const row = await itemFor(slot, key);
  fireEvent.pointerDown(
    within(row).getByRole("button", { name: /Change status, currently Todo/u }),
    { button: 0, ctrlKey: false },
  );
  fireEvent.click(await slot.findByRole("menuitem", { name: /In Progress/u }));
};

const boardColumnRect = function boardColumnRect(this: Element) {
  const columns = [...document.querySelectorAll("[data-board-column]")];
  const index = columns.indexOf(this);
  const left = index === -1 ? 0 : index * 300;
  const width = index === -1 ? 3000 : 230;
  return DOMRect.fromRect({ height: 1000, width, x: left, y: 0 });
};

const layOutBoardColumns = function layOutBoardColumns() {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = boardColumnRect;
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
};

const dragToInProgress = async function dragToInProgress(slot: Slot, key: string) {
  const card = await itemFor(slot, key);
  const column =
    slot.container.querySelector('[data-board-column="in_progress"]') ??
    missingValue("Expected a non-null value");
  const columns = [...slot.container.querySelectorAll("[data-board-column]")];
  const x = columns.indexOf(column) * 300 + 100;
  fireEvent.pointerDown(card, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { clientX: x, clientY: 500 });
  fireEvent.pointerUp(window, { clientX: x, clientY: 500 });
};

const openDetailStatus = async function openDetailStatus(slot: Slot) {
  const [trigger] = await slot.findAllByRole("button", { name: "Todo" });
  fireEvent.pointerDown(trigger ?? missingValue("Expected trigger"), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: /In Progress/u }));
};

const dispatch = async function dispatch(slot: Slot) {
  const [button] = await slot.findAllByRole("button", { name: "Worker" });
  fireEvent.click(button ?? missingValue("Expected button"));
};

describe("blocked work confirm in the list status menu", () => {
  it("asks and lists the open blockers", async () => {
    const slot = render(PROJECT_ID);

    await pickListStatus(slot, "ABC-5");

    await expectListedBlockers(slot);
    expect(called(slot, "updateTask")).toBe(false);
  });

  it("keeps the old status on cancel", async () => {
    const slot = render(PROJECT_ID);
    await pickListStatus(slot, "ABC-5");

    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Cancel"));

    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(called(slot, "updateTask")).toBe(false);
    expect(
      within(await itemFor(slot, "ABC-5")).getByRole("button", {
        name: /currently Todo/u,
      }),
    ).toBeTruthy();
  });

  it("saves the status on Start anyway", async () => {
    const slot = render(PROJECT_ID);
    await pickListStatus(slot, "ABC-5");

    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Start anyway"));

    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual(
        expect.objectContaining({
          input: expect.objectContaining({ status: "in_progress" }),
          method: "updateTask",
        }),
      ),
    );
  });

  it("does not ask for a ready task", async () => {
    const slot = render(PROJECT_ID);

    await pickListStatus(slot, "ABC-8");

    await waitFor(() => expect(called(slot, "updateTask")).toBe(true));
    expect(slot.queryByRole("dialog", { name: /is blocked/u })).toBeNull();
  });
});

describe("blocked work confirm on a board drop", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = layOutBoardColumns();
  });
  afterEach(() => restore());

  it("asks, and moves nothing on cancel", async () => {
    const slot = render(`${PROJECT_ID}?view=board`);

    await dragToInProgress(slot, "ABC-5");
    await expectListedBlockers(slot);
    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Cancel"));

    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(called(slot, "boardMove")).toBe(false);
    expect(
      within(
        slot.container.querySelector('[data-board-column="todo"]') ??
          missingValue("Expected a non-null value"),
      ).getByText("ABC-5"),
    ).toBeTruthy();
  });

  it("moves the card on Start anyway", async () => {
    const slot = render(`${PROJECT_ID}?view=board`);

    await dragToInProgress(slot, "ABC-5");
    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Start anyway"));

    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual(
        expect.objectContaining({
          input: expect.objectContaining({ status: "in_progress" }),
          method: "boardMove",
        }),
      ),
    );
  });

  it("does not ask for a ready task", async () => {
    const slot = render(`${PROJECT_ID}?view=board`);

    await dragToInProgress(slot, "ABC-8");

    await waitFor(() => expect(called(slot, "boardMove")).toBe(true));
    expect(slot.queryByRole("dialog", { name: /is blocked/u })).toBeNull();
  });
});

describe("blocked work confirm in the task detail", () => {
  it("asks before a status change and keeps the status on cancel", async () => {
    const slot = render("task/ABC-5");

    await openDetailStatus(slot);
    await expectListedBlockers(slot);
    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Cancel"));

    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(called(slot, "updateTask")).toBe(false);
  });

  it("saves the status on Start anyway", async () => {
    const slot = render("task/ABC-5");

    await openDetailStatus(slot);
    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Start anyway"));

    await waitFor(() => expect(called(slot, "updateTask")).toBe(true));
  });

  it("asks before dispatch and dispatches on Start anyway", async () => {
    const slot = render("task/ABC-5");

    await dispatch(slot);
    await expectListedBlockers(slot);
    expect(called(slot, "delegate")).toBe(false);
    const result = await confirmDialog(slot);
    fireEvent.click(result.getByText("Start anyway"));

    await waitFor(() => expect(called(slot, "delegate")).toBe(true));
  });

  it("dispatches a ready task without asking", async () => {
    const slot = render("task/ABC-8", ready);

    await dispatch(slot);

    await waitFor(() => expect(called(slot, "delegate")).toBe(true));
    expect(slot.queryByRole("dialog", { name: /is blocked/u })).toBeNull();
  });
});
