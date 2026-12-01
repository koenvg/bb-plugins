// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Label, Task, TaskThread } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";
import { TaskRow } from "./row.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

window.matchMedia ??= (query: string) => ({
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
  nextTaskNumber: 9,
  prefix: "TSK",
};

const labels: Label[] = ["bug", "frontend", "needs-design"].map((name, index) => ({
  color: "#5e6ad2",
  id: `01HZZZZZZZZZZZZZZZZZZZZZL${index}`,
  name,
  projectId: PROJECT_ID,
}));

const busyTask: Task = makeTask({
  dueDate: "2026-07-20",
  id: "01HZZZZZZZZZZZZZZZZZZZZZT1",
  key: "TSK-1",
  labelIds: labels.map((label) => label.id),
  number: 1,
  position: 1,
  priority: "high",
  projectId: PROJECT_ID,
  title: "A task carrying every piece of row metadata at once",
});

const workerThread: TaskThread = {
  attachedAt: "2026-07-15T00:00:00.000Z",
  id: "01HZZZZZZZZZZZZZZZZZZZZZH1",
  liveStatus: "working",
  presetName: "Worker",
  taskId: busyTask.id,
  threadId: "thr_W1",
  title: "Worker",
  updatedAt: "2026-07-15T00:00:00.000Z",
};

const renderList = function renderList(rich = false) {
  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: PROJECT_ID },
    {
      rpc: {
        listAttachments: () => ({ attachments: [] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels }),
        listPresets: () => ({ presets: [] }),
        listProjects: () => ({ projects: [project] }),
        listTaskWorkStatus: () => ({
          byTaskId: {
            [busyTask.id]: {
              availability: "available",
              observedAt: "2026-10-02T00:00:00.000Z",
              pullRequests: {
                availability: "partial",
                items: [
                  {
                    details: rich ? "available" : "unavailable",
                    number: 42,
                    state: "open",
                    threadIds: [`${workerThread.threadId}_0`],
                    title: "Work",
                    updatedAt: "2026-10-02T00:00:00Z",
                    url: "https://github.com/acme/bb/pull/42",
                    ...(rich
                      ? {
                          rich: {
                            checks: {
                              cancelled: 0,
                              failed: 1,
                              failedNames: ["unit"],
                              passed: 2,
                              running: 0,
                              skipped: 0,
                            },
                            conditions: ["checks_failed", "changes_requested", "review_required"],
                            refreshedAt: new Date().toISOString(),
                            reviewers: {
                              approved: 0,
                              changesRequested: 1,
                              pending: 1,
                              pendingNames: ["koen"],
                            },
                          },
                        }
                      : {}),
                  },
                  {
                    details: "unavailable",
                    number: 42,
                    state: "merged",
                    threadIds: [`${workerThread.threadId}_1`],
                    title: "Other work",
                    updatedAt: "2026-10-02T00:00:00Z",
                    url: "https://github.com/acme/other/pull/42",
                  },
                ],
                unavailableThreadIds: [`${workerThread.threadId}_4`],
              },
              threads: ["failed", "working", "idle", "starting", "unavailable"].map(
                (execution, index) => ({
                  archive: index === 0 ? "archived" : "unarchived",
                  execution,
                  presetName: workerThread.presetName,
                  threadId: `${workerThread.threadId}_${index}`,
                  title: workerThread.title,
                }),
              ),
            },
          },
        }),
        listTasks: () => ({ tasks: [busyTask] }),
        sidebarSummary: () => ({ projects: [] }),
      },
    },
  );
};

describe("responsive list structure", () => {
  it.each([
    { showProject: false, taskKey: "TSK-1" },
    { showProject: true, taskKey: "TSK-1" },
    { showProject: true, taskKey: "WWWWWWWWWW-105" },
  ])(
    "groups the project marker, key $taskKey and name in one Task cell, showProject=$showProject",
    ({ showProject, taskKey }) => {
      const slot = renderSlot(
        { component: TaskRow },
        {
          meta: {
            availability: "available",
            observedAt: new Date().toISOString(),
            pullRequests: { availability: "available", items: [], unavailableThreadIds: [] },
            threads: [],
          },
          onEdit: () => {},
          onOpen: () => {},
          onOpenMenuChange: () => {},
          openMenu: null,
          pending: false,
          project: {
            color: "blue",
            createdAt: "2026-07-15T00:00:00.000Z",
            folderId: null,
            id: busyTask.projectId,
            linkedBbProjectId: null,
            name: "BB plugins",
            nextTaskNumber: 2,
            prefix: taskKey.split("-")[0] ?? missingValue('Expected taskKey.split("-")[0]'),
          },
          projectLabels: [],
          showProject,
          subProgress: { done: 1, total: 2 },
          task: { ...busyTask, key: taskKey },
        },
      );
      const keyText = slot.getByText(taskKey);
      const key = keyText.parentElement ?? missingValue("Expected keyText.parentElement");
      expect(keyText.getAttribute("title")).toBe(taskKey);
      const progress = slot.getByTitle("Subtasks done");
      expect(
        (key.parentElement ?? missingValue("Expected key.parentElement")).contains(progress),
      ).toBe(false);
      expect(
        (key.parentElement ?? missingValue("Expected key.parentElement")).contains(
          slot.getByText(busyTask.title),
        ),
      ).toBe(true);
      expect(
        (key.parentElement ?? missingValue("Expected key.parentElement")).classList.contains(
          "task-list-identity",
        ),
      ).toBe(true);
      expect(
        Math.floor(
          key.compareDocumentPosition(slot.getByText(busyTask.title)) /
            Node.DOCUMENT_POSITION_FOLLOWING,
        ) % 2,
      ).toBeTruthy();
      const marker = slot.queryByTitle("BB plugins");
      if (showProject) {
        expect(marker).toBeTruthy();
        expect(key.firstElementChild).toBe(marker);
        expect((marker as HTMLElement).style.backgroundColor).toBe("blue");
      } else {
        expect(marker).toBeNull();
      }
    },
  );
  it("pins the task count outside the filter-chip scroller so it cannot wrap or scroll away", async () => {
    const slot = renderList();
    const count = await slot.findByText("1 task");
    expect(count.closest(".overflow-x-auto")).toBeNull();
    const sortChip = slot.getByRole("button", { name: /Sort/u });
    expect(sortChip.closest(".overflow-x-auto")).toBeNull();
    const statusChip = slot.getByRole("button", { name: "Status" });
    expect(statusChip.closest(".overflow-x-auto")).not.toBeNull();
  });

  it("renders exactly one status and one priority editor per row with full metadata", async () => {
    const slot = renderList();
    await slot.findByText("TSK-1");
    const row =
      slot.container.querySelector('[data-task-key="TSK-1"]') ??
      missingValue("Expected a non-null value");
    expect(
      within(row as HTMLElement).getAllByRole("button", {
        name: /Change status, currently/u,
      }),
    ).toHaveLength(1);
    expect(
      within(row as HTMLElement).getAllByRole("button", {
        name: /Set priority, currently/u,
      }),
    ).toHaveLength(1);
  });

  it("keeps the summary above row navigation and allows dense metadata to wrap", async () => {
    const slot = renderList();
    const summary = await slot.findByRole("button", {
      name: /Threads for TSK-1/u,
    });
    expect(summary.className).toContain("z-10");
    expect(
      (summary.parentElement ?? missingValue("Expected summary.parentElement")).className,
    ).toContain("flex-wrap");
    const row =
      slot.container.querySelector<HTMLElement>('[data-task-key="TSK-1"]') ??
      missingValue("Expected a non-null value");
    expect(row.className).toContain("task-list-row");
    expect(row.className).not.toContain("@md:h-[34px]");
    expect(slot.getByText(busyTask.title).className).toContain("task-list-title");
    expect(summary.textContent).toContain("1 Failed");
    expect(summary.textContent).toContain("1 archived");
    const prs = within(row as HTMLElement).getByRole("button", {
      name: /PRs for TSK-1/u,
    });
    expect(prs.className).toContain("z-10");
    expect(prs.className).toContain("flex-wrap");
    expect(prs.textContent).toContain("2 PRs");
    expect(prs.textContent).toContain("1 Open");
    expect(prs.getAttribute("aria-label")).toContain("1 lookup unavailable");
    expect(row.className).not.toContain("opacity-50");
    expect(row.dataset.dimmed).toBeUndefined();
  });
  it("keeps dense rich problems, archive state and incompleteness textual and wrapped above navigation", async () => {
    const slot = renderList(true);
    const control = await slot.findByRole("button", {
      name: /PRs for TSK-1: 2 PRs, 1 Checks failing/u,
    });
    expect(control.textContent).toContain("1 Merged");
    expect(control.getAttribute("aria-label")).toContain("1 details unavailable");
    expect(control.getAttribute("aria-label")).toContain("1 lookup unavailable");
    expect(control.textContent).toContain("Details incomplete");
    expect(control.className).toContain("z-10");
    expect(control.className).toContain("flex-wrap");
    expect(slot.getByText(busyTask.title).className).toContain("task-list-title");
    expect(slot.getByRole("button", { name: /Threads for TSK-1/u }).textContent).toContain(
      "1 archived",
    );
  });
});
