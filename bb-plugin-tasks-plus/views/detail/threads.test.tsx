// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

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

const app = await loadPluginApp(() => import("../../app"));
const ticketRegistration =
  app.tabs.find(
    (tab): tab is Extract<typeof tab, { context: { kind: "nav-panel" }; availability: "fixed" }> =>
      tab.id === "ticket" &&
      tab.availability === "fixed" &&
      tab.context.kind === "nav-panel" &&
      tab.context.panelId === "tasks",
  ) ?? missingValue("Expected a non-null value");

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT5";
const THREAD_ROW_ID = "01HZZZZZZZZZZZZZZZZZZZZZR1";
const OFFLINE_ROW_ID = "01HZZZZZZZZZZZZZZZZZZZZZR2";

const task = makeTask({
  id: TASK_ID,
  key: "TSK-5",
  number: 5,
  position: 1,
  projectId: PROJECT_ID,
  title: "Ship the PR pill",
});

const taskThreadRow = function taskThreadRow(id: string, threadId: string, title: string) {
  return {
    attachedAt: "2026-07-15T00:00:00.000Z",
    id,
    liveStatus: "working",
    presetName: "Attached",
    taskId: TASK_ID,
    threadId,
    title,
    updatedAt: "2026-07-15T00:00:00.000Z",
  };
};

const detailRpc = function detailRpc(overrides: Record<string, unknown> = {}) {
  return {
    getTaskByKey: () => ({ task }),
    listAttachments: () => ({ attachments: [] }),
    listBbProjects: () => ({ bbProjects: [] }),
    listFolders: () => ({ folders: [] }),
    listLabels: () => ({ labels: [] }),
    listPresets: () => ({ presets: [] }),
    listProjects: () => ({
      projects: [
        {
          color: "blue",
          createdAt: "2026-07-15T00:00:00.000Z",
          folderId: null,
          id: PROJECT_ID,
          linkedBbProjectId: null,
          name: "Tasks Plugin",
          nextTaskNumber: 6,
          prefix: "TSK",
        },
      ],
    }),
    listTaskPullRequests: () => ({
      pullRequests: [],
      unavailableThreadIds: [],
    }),
    listTaskThreads: () => ({
      taskThreads: [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")],
    }),
    listTasks: (input: unknown) =>
      input !== null && rpcInput(input).parentTaskId ? { tasks: [] } : { tasks: [task] },
    sidebarSummary: () => ({ projects: [] }),
    ...overrides,
  };
};

describe("task detail pull request pills", () => {
  it("links a thread's pull request as a keyboard-reachable anchor", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-5" },
      {
        openUrl: () => true,
        rpc: detailRpc({
          listTaskPullRequests: () => ({
            pullRequests: [
              {
                number: 12,
                state: "merged",
                threadIds: ["thr_worker000"],
                title: "Ship the PR pill",
                updatedAt: "2026-07-16T10:00:00.000Z",
                url: "https://github.com/acme/bb/pull/12",
              },
            ],
            unavailableThreadIds: [],
          }),
        }),
      },
    );

    const link = (await slot.findByRole("link", {
      name: "Pull request #12: Ship the PR pill (Merged)",
    })) as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/acme/bb/pull/12");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(link.textContent).toContain("#12");
    fireEvent.click(link);
    expect(slot.navigateCalls).toEqual([]);
  });

  it("shows multiple PR pills on one thread and task-only explicit PR links without attached threads", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-5" },
      {
        openUrl: () => true,
        rpc: detailRpc({
          listTaskPullRequests: () => ({
            pullRequests: [
              {
                number: 12,
                state: "merged",
                threadIds: ["thr_worker000"],
                title: "Branch PR",
                updatedAt: "2026-07-16T10:00:00.000Z",
                url: "https://github.com/acme/bb/pull/12",
              },
              {
                number: 44,
                state: "open",
                threadIds: ["thr_worker000"],
                title: "Cross-branch PR",
                updatedAt: "2026-07-17T10:00:00.000Z",
                url: "https://github.com/acme/bb/pull/44",
              },
              {
                number: 99,
                state: "unknown",
                threadIds: [],
                title: "",
                updatedAt: "2026-07-18T10:00:00.000Z",
                url: "https://github.com/acme/bb/pull/99",
              },
            ],
            unavailableThreadIds: [],
          }),
        }),
      },
    );

    expect(
      await slot.findByRole("link", { name: "Pull request #12: Branch PR (Merged)" }),
    ).toBeDefined();
    expect(
      await slot.findByRole("link", { name: "Pull request #44: Cross-branch PR (Open)" }),
    ).toBeDefined();
    expect(
      await slot.findByRole("link", {
        name: "Pull request #99: https://github.com/acme/bb/pull/99 (Status unavailable)",
      }),
    ).toBeDefined();
    expect(slot.getByText("Linked pull requests")).toBeDefined();
  });

  it("marks threads whose PR lookup failed and stays quiet otherwise", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-5" },
      {
        rpc: detailRpc({
          listTaskPullRequests: () => ({
            pullRequests: [],
            unavailableThreadIds: ["thr_offline00"],
          }),
          listTaskThreads: () => ({
            taskThreads: [
              taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker"),
              taskThreadRow(OFFLINE_ROW_ID, "thr_offline00", "Offline worker"),
            ],
          }),
        }),
      },
    );

    await slot.findByText("Offline worker");
    expect(slot.getAllByText("PR unavailable")).toHaveLength(1);
    expect(slot.queryByRole("link")).toBeNull();
  });

  it("detaches a thread from its card after confirmation and refetches the list", async () => {
    let detached = false;
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-5" },
      {
        rpc: detailRpc({
          listTaskThreads: () => ({
            taskThreads: detached ? [] : [taskThreadRow(THREAD_ROW_ID, "thr_worker000", "Worker")],
          }),
          taskThreadsDetach: (input: unknown) => {
            detached = true;
            return { threadId: rpcInput(input).threadId };
          },
        }),
      },
    );

    fireEvent.click(await slot.findByRole("button", { name: "Detach Worker" }));
    fireEvent.click(await slot.findByRole("button", { name: "Detach" }));

    await waitFor(() => {
      expect(slot.rpcCalls).toContainEqual({
        input: { taskId: TASK_ID, threadId: "thr_worker000" },
        method: "taskThreadsDetach",
      });
    });
    await waitFor(() => expect(slot.queryByText("Worker")).toBeNull());
  });

  it("revalidates PR state on window focus without a task-thread mutation", async () => {
    const basePullRequest = {
      number: 12,
      threadIds: ["thr_worker000"],
      title: "Ship the PR pill",
      updatedAt: "2026-07-16T10:00:00.000Z",
      url: "https://github.com/acme/bb/pull/12",
    };
    let lookupCount = 0;
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-5" },
      {
        rpc: detailRpc({
          listTaskPullRequests: () => {
            lookupCount += 1;
            return {
              pullRequests: [
                {
                  ...basePullRequest,
                  state: lookupCount === 1 ? "open" : "merged",
                },
              ],
              unavailableThreadIds: [],
            };
          },
        }),
      },
    );

    await slot.findByRole("link", {
      name: "Pull request #12: Ship the PR pill (Open)",
    });

    window.dispatchEvent(new Event("focus"));

    await waitFor(() => {
      expect(
        slot.getByRole("link", {
          name: "Pull request #12: Ship the PR pill (Merged)",
        }),
      ).toBeTruthy();
    });
  });
});

const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

interface RefreshObservation {
  stage: string;
  methods: string[];
  retainedNodes: boolean[];
  removedNodes: string[];
}

describe("task status changes retain thread and pull request data", () => {
  for (const surface of ["standalone", "native Ticket"] as const) {
    for (const order of ["event before save reply", "save reply before event"] as const) {
      it.each([false, true])(
        `${surface}, ${order}, read settled %s: coalesces without remounting`,
        async (readSettled) => {
          const save = deferred<unknown>();
          const read = deferred<{ task: typeof task }>();
          let current = task;
          let delayReads = false;
          const updated = {
            ...task,
            status: "in_progress" as const,
            updatedAt: "2026-10-02T12:00:00.000Z",
          };
          const subPath = surface === "standalone" ? "task/TSK-5" : "all?task=TSK-5";
          const page = renderSlot(
            app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
            { subPath },
            {
              experimental_panel: { openTab: () => true },
              rpc: detailRpc({
                getTaskByKey: () => (delayReads ? read.promise : { task: current }),
                listTaskPullRequests: () => ({
                  pullRequests: [
                    {
                      number: 12,
                      state: "merged",
                      threadIds: ["thr_worker000"],
                      title: "Ship the PR pill",
                      updatedAt: "2026-07-16T10:00:00.000Z",
                      url: "https://github.com/acme/bb/pull/12",
                    },
                  ],
                  unavailableThreadIds: [],
                }),
                listTaskWorkStatus: () => ({ byTaskId: {} }),
                listTasks: (input: unknown) => ({
                  tasks: rpcInput(input).parentTaskId ? [] : [current],
                }),
                updateTask: () => save.promise,
              }),
            },
          );
          const ticket =
            surface === "native Ticket" ? renderSlot(ticketRegistration, { subPath }) : null;
          const root = ticket?.container ?? page.container;
          const ui = within(root);
          const title = await ui.findByRole("textbox", { name: "Task title" });
          const worker = await ui.findByText("Worker");
          const pr = await ui.findByRole("link", {
            name: "Pull request #12: Ship the PR pill (Merged)",
          });
          const editor =
            root.querySelector<HTMLElement>(".tiptap") ?? missingValue("Expected a non-null value");
          expect(title).toHaveProperty("value", "Ship the PR pill");
          expect(worker.textContent).toBe("Worker");
          expect(pr.textContent).toBe("#12");
          expect(editor.getAttribute("contenteditable")).toBe("true");
          const nodes = { editor, pr, title, worker };
          const removed = new Set<string>();
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              for (const detached of record.removedNodes) {
                for (const [name, node] of Object.entries(nodes)) {
                  if (detached === node || detached.contains(node)) {
                    removed.add(name);
                  }
                }
              }
            }
          });
          observer.observe(root, { childList: true, subtree: true });
          const observations: RefreshObservation[] = [];
          let offset = 0;
          const record = (stage: string) => {
            observations.push({
              methods: page.rpcCalls.slice(offset).map((call) => call.method),
              removedNodes: [...removed],
              retainedNodes: [
                ui.queryByRole("textbox", { name: "Task title" }) === title,
                root.querySelector(".tiptap") === editor,
                ui.queryByText("Worker") === worker,
                ui.queryByRole("link", { name: "Pull request #12: Ship the PR pill (Merged)" }) ===
                  pr,
              ],
              stage,
            });
            offset = page.rpcCalls.length;
          };
          try {
            await act(async () => {});
            record("initial");
            delayReads = true;
            const status =
              ui.getAllByRole("button", { name: "Todo" })[0] ??
              missingValue("Expected a non-null value");
            status.focus();
            fireEvent.keyDown(status, { key: "Enter" });
            fireEvent.click(await page.findByRole("menuitem", { name: "In Progress" }));
            await waitFor(() =>
              expect(page.rpcCalls).toContainEqual({
                input: { status: "in_progress", taskId: TASK_ID },
                method: "updateTask",
              }),
            );
            record("save pending");
            current = updated;
            if (order === "event before save reply") {
              await page.behavior.emitRealtime("tasks:changed", {
                changeId: "status-save",
                taskId: TASK_ID,
              });
              record("event, read pending");
              if (readSettled) {
                await act(() => Promise.try(() => read.resolve({ task: current })));
              }
              await act(() =>
                Promise.try(() =>
                  save.resolve({ changeId: "status-save", ok: true, task: current }),
                ),
              );
            } else {
              await act(() =>
                Promise.try(() =>
                  save.resolve({ changeId: "status-save", ok: true, task: current }),
                ),
              );
              record("save resolved, read pending");
              if (readSettled) {
                await act(() => Promise.try(() => read.resolve({ task: current })));
              }
              await page.behavior.emitRealtime("tasks:changed", {
                changeId: "status-save",
                taskId: TASK_ID,
              });
              record("event, read pending");
            }
            if (!readSettled) {
              await act(() => Promise.try(() => read.resolve({ task: current })));
            }
            await act(async () => {});
            record("settled");
            expect(
              observations
                .slice(1)
                .flatMap((entry) => entry.methods)
                .filter((method) => method === "getTaskByKey"),
            ).toHaveLength(1);
            expect(ui.getAllByRole("button", { name: "In Progress" })).toHaveLength(2);
            expect(
              (observations[0] ?? missingValue("Expected observations[0]")).methods.filter(
                (method) => ["listTaskThreads", "listTaskPullRequests"].includes(method),
              ),
            ).toEqual(["listTaskThreads", "listTaskPullRequests"]);
            expect(
              observations
                .slice(1)
                .flatMap((entry) => entry.methods)
                .filter((method) => ["listTaskThreads", "listTaskPullRequests"].includes(method)),
            ).toEqual([]);
            expect(observations.map((entry) => entry.retainedNodes)).toEqual(
              observations.map(() => [true, true, true, true]),
            );
            expect([...removed]).toEqual([]);
            await page.behavior.emitRealtime("threads:changed", {
              changeId: "status-save",
              taskId: TASK_ID,
            });
            record("threads event control");
            expect(
              (observations.at(-1) ?? missingValue("Expected a non-null value")).methods.filter(
                (method) => ["listTaskThreads", "listTaskPullRequests"].includes(method),
              ),
            ).toEqual(["listTaskThreads", "listTaskPullRequests"]);
          } finally {
            observer.disconnect();
          }
        },
      );
    }
  }
});
