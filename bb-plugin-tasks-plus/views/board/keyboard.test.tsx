// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import type { Task } from "../../shared/contract.js";

if (!window.matchMedia) {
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
}
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 9,
  prefix: "TSK",
};

const task = function task(number: number, status: Task["status"]): Task {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `TSK-${number}`,
    number,
    position: number,
    projectId: PROJECT_ID,
    status,
    title: `Title ${number}`,
  });
};

const TASKS = [task(1, "todo"), task(2, "todo"), task(3, "in_progress"), task(5, "done")];

const render = function render(
  calls: { method: string; input: unknown }[] = [],
  overrides: Record<string, (input: unknown) => unknown> = {},
) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: `${PROJECT_ID}?view=board` },
    {
      rpc: {
        boardMove: (input) => {
          calls.push({ input, method: "boardMove" });
          return { ok: true };
        },
        getTaskByKey: () => ({ task: null }),
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [project] }),
        listTasks: (raw) => ({
          nextCursor: null,
          tasks: rpcInput(raw).activeOnly ? [] : TASKS,
        }),
        sidebarSummary: () => ({ projects: [] }),
        updateTask: (input) => {
          calls.push({ input, method: "updateTask" });
          return { ok: true, task: TASKS[0] };
        },
        ...overrides,
      },
    },
  );
};

const focusedCard = function focusedCard() {
  return document.activeElement?.getAttribute("aria-label");
};

const press = function press(key: string) {
  fireEvent.keyDown(document.activeElement ?? window, { key });
};

describe("board cards", () => {
  it("are focusable buttons that open their task on Enter and Space", async () => {
    const slot = render();
    const card = await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    expect(card.tabIndex).toBe(0);
    card.focus();
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(
      slot.navigateCalls.filter(
        (call) =>
          "options" in call && (call.options as { subPath?: string }).subPath === "task/TSK-1",
      ),
    ).toHaveLength(2);
  });
});

describe("board keyboard navigation", () => {
  it("focuses the first card on the first press", async () => {
    const slot = render();
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    expect(focusedCard()).toBe("Open TSK-1: Title 1");
  });

  it("moves within a column with j/k and arrows", async () => {
    const slot = render();
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    press("j");
    expect(focusedCard()).toBe("Open TSK-2: Title 2");
    press("ArrowDown");
    expect(focusedCard()).toBe("Open TSK-2: Title 2");
    press("k");
    press("ArrowUp");
    expect(focusedCard()).toBe("Open TSK-1: Title 1");
  });

  it("moves to the same row or the last card of the next non-empty column", async () => {
    const slot = render();
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    press("j");
    press("l");
    expect(focusedCard()).toBe("Open TSK-3: Title 3");
    press("ArrowRight");
    expect(focusedCard()).toBe("Open TSK-5: Title 5");
    press("ArrowRight");
    expect(focusedCard()).toBe("Open TSK-5: Title 5");
    press("h");
    press("ArrowLeft");
    expect(focusedCard()).toBe("Open TSK-1: Title 1");
  });

  it("opens the focused card on o", async () => {
    const slot = render();
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    press("o");
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-1" },
      path: "tasks",
    });
  });
});

describe("board card menus from the keyboard", () => {
  it("moves the focused card to the picked status from the s menu", async () => {
    const calls: { method: string; input: unknown }[] = [];
    const slot = render(calls);
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    press("s");
    const menu = await slot.findByRole("menu");
    fireEvent.click(
      [...menu.querySelectorAll('[role="menuitem"]')].find((item) =>
        item.textContent?.includes("In Review"),
      ) ?? missingValue("Expected a non-null value"),
    );
    await waitFor(() =>
      expect(calls).toContainEqual({
        input: expect.objectContaining({
          status: "in_review",
          taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id,
        }),
        method: "boardMove",
      }),
    );
    expect(slot.navigateCalls).toEqual([]);
    await waitFor(() => expect(focusedCard()).toBe("Open TSK-1: Title 1"));
  });

  it("retains the card and shows a PR error when completion fails", async () => {
    const slot = render([], {
      boardMove: () => ({
        error: { code: "task_pr_open", message: "Worker pull request is still open" },
        ok: false,
      }),
    });
    const card = await slot.findByRole("button", { name: "Open TSK-3: Title 3" });
    card.focus();
    press("s");
    fireEvent.click(await slot.findByRole("menuitem", { name: "Done" }));
    await waitFor(() =>
      expect(slot.getByRole("alert").textContent).toContain("Worker pull request is still open"),
    );
    await waitFor(() =>
      expect(
        slot
          .getByRole("button", { name: "Open TSK-3: Title 3" })
          .closest("[data-board-column]")
          ?.getAttribute("data-board-column"),
      ).toBe("in_progress"),
    );
  });

  it("sets priority from the p menu and returns focus to the card", async () => {
    const calls: { method: string; input: unknown }[] = [];
    const slot = render(calls);
    await slot.findByRole("button", { name: "Open TSK-1: Title 1" });
    press("j");
    press("p");
    const menu = await slot.findByRole("menu");
    expect(menu.textContent).toContain("Set priority");
    fireEvent.click(
      [...menu.querySelectorAll('[role="menuitem"]')].find((item) =>
        item.textContent?.includes("Urgent"),
      ) ?? missingValue("Expected a non-null value"),
    );
    await waitFor(() =>
      expect(calls).toContainEqual({
        input: { priority: "urgent", taskId: (TASKS[0] ?? missingValue("Expected TASKS[0]")).id },
        method: "updateTask",
      }),
    );
    await waitFor(() => expect(slot.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(focusedCard()).toBe("Open TSK-1: Title 1"));
  });
});
