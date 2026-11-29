// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask } from "../test-fixtures.js";
import type { Task } from "../shared/contract.js";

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

const app = await loadPluginApp(() => import("../app"));
const { parseTasksRoute, tasksRouteToSubPath } = await import("./routes.js");
const { pagerPosition } = await import("./topbar.js");
const { loadViewMode } = await import("./view-preference.js");
const { querySnapshotStorageKey, resetQuerySnapshotStateForTest } =
  await import("./query-snapshot.js");

const tasksRegistration = app.navPanels[0] ?? missingValue("Expected app.navPanels[0]");

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const OTHER_PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP2";
const FOLDER_ID = "01HZZZZZZZZZZZZZZZZZZZZZF1";

const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: FOLDER_ID,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 5,
  prefix: "TSK",
};

const folder = {
  createdAt: "2026-07-15T00:00:00.000Z",
  id: FOLDER_ID,
  name: "bb",
  parentFolderId: null,
};

const seededRpc = function seededRpc(overrides: Record<string, unknown> = {}) {
  return {
    getTaskByKey: () => ({ task: null }),
    listFolders: () => ({ folders: [folder] }),
    listPresets: () => ({ presets: [] }),
    listProjects: () => ({ projects: [project] }),
    listTasks: () => ({ tasks: [] }),
    sidebarSummary: () => ({
      projects: [{ activeAgentCount: 1, projectId: PROJECT_ID, taskCount: 3 }],
    }),
    ...overrides,
  };
};

const emptyRpc = seededRpc({
  listFolders: () => ({ folders: [] }),
  listProjects: () => ({ projects: [] }),
  sidebarSummary: () => ({ projects: [] }),
});

describe("tasks route grammar", () => {
  it("round-trips every route kind and decodes host-encoded subPaths", () => {
    const routes = [
      { kind: "entry" },
      { kind: "all" },
      { kind: "active" },
      { kind: "manage" },
      { kind: "task", taskKey: "TSK-4" },
      { kind: "project", projectId: PROJECT_ID, view: "list" },
      { kind: "project", projectId: PROJECT_ID, view: "board" },
      { kind: "project", projectId: PROJECT_ID, view: null },
    ] as const;
    for (const route of routes) {
      expect(parseTasksRoute(tasksRouteToSubPath(route))).toEqual(route);
    }
    expect(parseTasksRoute(`${PROJECT_ID}%3Fview%3Dboard`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: "board",
    });
    expect(parseTasksRoute("")).toEqual({ kind: "entry" });
    expect(parseTasksRoute(`${PROJECT_ID}?view=kanban`)).toEqual({
      kind: "project",
      projectId: PROJECT_ID,
      view: null,
    });
  });
});

const openProject = (subPath: string) =>
  renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath },
    { rpc: seededRpc({ listLabels: () => ({ labels: [] }) }) },
  );

describe("project view preference", () => {
  it("restores the remembered view when the URL names none", async () => {
    const listed = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await listed.findByRole("button", { name: "Board" }));
    expect(listed.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: `${PROJECT_ID}?view=board` },
      path: "tasks",
    });
    listed.lifecycle.unmount();

    const reopened = openProject(PROJECT_ID);
    const boardSegment = await reopened.findByRole("button", { name: "Board" });
    expect(boardSegment.getAttribute("aria-pressed")).toBe("true");
    await reopened.findByText("In Review");
  });

  it("keeps per-project choices apart and defaults unseen projects to the last one used", async () => {
    const slot = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    slot.lifecycle.unmount();

    expect(loadViewMode(PROJECT_ID)).toBe("board");
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("board");

    const other = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: `${OTHER_PROJECT_ID}?view=list` },
      { rpc: seededRpc() },
    );
    fireEvent.click(await other.findByRole("button", { name: "List" }));
    expect(loadViewMode(OTHER_PROJECT_ID)).toBe("list");
    expect(loadViewMode(PROJECT_ID)).toBe("board");
  });

  it("still toggles when client storage rejects writes", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    const slot = openProject(`${PROJECT_ID}?view=list`);
    fireEvent.click(await slot.findByRole("button", { name: "Board" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: `${PROJECT_ID}?view=board` },
      path: "tasks",
    });
  });
});

const pagerTask = function pagerTask(key: string, status: Task["status"], position: number) {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZ${key.replace("-", "")}`,
    key,
    number: position,
    position,
    projectId: PROJECT_ID,
    status,
    title: key,
  });
};

describe("task pager", () => {
  const tasks = [
    pagerTask("TSK-3", "done", 1),
    pagerTask("TSK-1", "in_progress", 1),
    pagerTask("TSK-2", "todo", 1),
    pagerTask("TSK-4", "todo", 2),
  ];

  it("orders siblings like the list view and exposes neighbors", () => {
    expect(pagerPosition(tasks, "TSK-4")).toEqual({
      index: 2,
      nextKey: "TSK-1",
      prevKey: "TSK-2",
      total: 4,
    });
    expect(pagerPosition(tasks, "tsk-2")).toMatchObject({
      index: 1,
      prevKey: null,
    });
    expect(pagerPosition(tasks, "TSK-3")).toMatchObject({
      index: 4,
      nextKey: null,
    });
  });

  it("has no position for unknown keys", () => {
    expect(pagerPosition(tasks, "TSK-99")).toBeNull();
    expect(pagerPosition([], "TSK-1")).toBeNull();
  });

  it("renders n / m on the task route and steps to the next sibling", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => ({ tasks }),
        }),
      },
    );
    await slot.findByText("2 / 4");
    fireEvent.click(slot.getByRole("button", { name: "Next task" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "task/TSK-1" },
      path: "tasks",
    });
  });
});

const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

describe("tasks app shell", () => {
  it("keeps navigation in the main panel rather than a fixed host tab", () => {
    expect(app.tabs.filter((tab) => tab.availability === "fixed")).toMatchObject([
      { availability: "fixed", context: { kind: "nav-panel", panelId: "tasks" }, id: "ticket" },
    ]);
  });

  it("does not treat the first connection as a reconnect", async () => {
    let requests = 0;
    let title = "Initial connection title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        realtimeConnectionState: "connecting",
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => {
            requests += 1;
            return { tasks: [{ ...task, title }] };
          },
        }),
      },
    );
    await slot.findByText("Initial connection title");
    const initialRequests = requests;
    expect(initialRequests).toBeGreaterThan(0);

    await slot.behavior.setRealtimeConnectionState("connected");
    expect(requests).toBe(initialRequests);

    title = "Recovered from connecting state";
    await slot.behavior.setRealtimeConnectionState("connecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered from connecting state");
    expect(requests).toBeGreaterThan(initialRequests);
  });

  it("recovers when the shell mounts during an existing outage", async () => {
    let serverAvailable = false;
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
      title: "Loaded after existing outage",
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        realtimeConnectionState: "reconnecting",
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () =>
            Promise.try(() => {
              if (!serverAvailable) {
                throw new Error("server unavailable");
              }
              return { tasks: [task] };
            }),
        }),
      },
    );
    await waitFor(() =>
      expect(slot.inspection.rpcCalls.some((call) => call.method === "listTasks")).toBe(true),
    );
    expect(slot.queryByText("Loaded after existing outage")).toBeNull();

    serverAvailable = true;
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Loaded after existing outage");
  });

  it("resyncs the task list after reconnect and supports manual refresh", async () => {
    let title = "Stale list title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
      title,
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => ({ tasks: [{ ...task, title }] }),
        }),
      },
    );
    await slot.findByText("Stale list title");

    title = "Recovered list title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.queryByText("Recovered list title")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered list title");

    title = "Manually refreshed list title";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Manually refreshed list title");
  });

  it("shares manual refresh across the list and header folder inventory", async () => {
    let listTaskCalls = 0;
    let holdFolders = false;
    let releaseFolders: (() => void) | undefined;
    const slot = renderSlot(
      tasksRegistration,
      { subPath: "all" },
      {
        rpc: seededRpc({
          listFolders: async () => {
            if (holdFolders) {
              await (() => {
                const { promise, resolve } = Promise.withResolvers<void>();
                releaseFolders = resolve;
                return promise;
              })();
            }
            return { folders: [folder] };
          },
          listTasks: () => {
            listTaskCalls += 1;
            return { tasks: [] };
          },
        }),
      },
    );
    await slot.findByRole("button", { name: "Project: All projects" });
    const initialTaskCalls = listTaskCalls;
    holdFolders = true;
    const refresh = slot.getByRole("button", {
      name: "Refresh tasks",
    }) as HTMLButtonElement;
    fireEvent.click(refresh);
    await waitFor(() => expect(releaseFolders).toBeDefined());
    expect(listTaskCalls).toBeGreaterThan(initialTaskCalls);
    expect(refresh.disabled).toBe(true);
    releaseFolders?.();
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("exposes a subtle icon-only refresh control left of New task", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => ({
            tasks: [
              {
                ...pagerTask("TSK-4", "todo", 1),
                description: "",
                labelIds: [],
                title: "Order probe",
              },
            ],
          }),
        }),
      },
    );
    await slot.findByText("Order probe");

    const refresh = slot.getByRole("button", { name: "Refresh tasks" });
    const newTask = slot.getByRole("button", { name: /New task/i });

    expect(refresh.textContent?.trim() ?? "").not.toMatch(/Refresh/i);
    expect(refresh.getAttribute("aria-label")).toBe("Refresh tasks");
    expect(refresh.className).toMatch(/size-9/);

    expect(refresh.compareDocumentPosition(newTask) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const tabbables = [refresh, newTask];
    for (let i = 0; i < tabbables.length - 1; i += 1) {
      expect(
        (tabbables[i] ?? missingValue("Expected tabbables[i]")).compareDocumentPosition(
          tabbables[i + 1] ?? missingValue("Expected tabbables[i + 1]"),
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }

    refresh.focus();
    expect(document.activeElement).toBe(refresh);
  });

  it("single-flights manual refresh against deferred RPCs and keeps geometry stable", async () => {
    let listTasksCalls = 0;
    let title = "Flight title A";
    let holdListTasks = false;
    const pendingResolvers: (() => void)[] = [];
    const releaseAllPending = () => {
      const resolvers = pendingResolvers.splice(0, pendingResolvers.length);
      for (const resolve of resolvers) {
        resolve();
      }
    };
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
      title,
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => {
            listTasksCalls += 1;
            if (!holdListTasks) {
              return { tasks: [{ ...task, title }] };
            }
            {
              const { promise, resolve, reject } = Promise.withResolvers<unknown>();
              try {
                pendingResolvers.push(() => resolve({ tasks: [{ ...task, title }] }));
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            }
          },
        }),
      },
    );
    await slot.findByText("Flight title A");
    const baselineCalls = listTasksCalls;
    expect(baselineCalls).toBeGreaterThan(0);

    const refresh = slot.getByRole("button", {
      name: "Refresh tasks",
    }) as HTMLButtonElement;
    const idleClassName = refresh.className;
    expect(idleClassName).toMatch(/size-9/);
    expect(refresh.getAttribute("aria-busy")).not.toBe("true");
    expect(refresh.disabled).toBe(false);
    expect(idleClassName).toMatch(/active:bg-state-active/);

    fireEvent.pointerMove(refresh);
    fireEvent.focus(refresh);
    expect(refresh.getAttribute("aria-label")).toBe("Refresh tasks");

    holdListTasks = true;
    title = "Flight title B";
    fireEvent.click(refresh);
    await waitFor(() => expect(listTasksCalls).toBeGreaterThan(baselineCalls));
    expect(refresh.disabled).toBe(true);
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.className).toBe(idleClassName);

    const callsWhilePending = listTasksCalls;
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    refresh.focus();
    fireEvent.click(refresh);
    await (() => {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      try {
        setTimeout(resolve, 50);
      } catch (setupError) {
        reject(setupError);
      }
      return promise;
    })();
    expect(listTasksCalls).toBe(callsWhilePending);

    await (() => {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      try {
        setTimeout(resolve, 600);
      } catch (setupError) {
        reject(setupError);
      }
      return promise;
    })();
    expect(refresh.disabled).toBe(true);
    expect(listTasksCalls).toBe(callsWhilePending);

    releaseAllPending();
    await slot.findByText("Flight title B");
    await waitFor(() => {
      expect(
        (
          slot.getByRole("button", {
            name: "Refresh tasks",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });

    title = "Flight title C";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(listTasksCalls).toBeGreaterThan(callsWhilePending));
    releaseAllPending();
    await slot.findByText("Flight title C");
    await waitFor(() => {
      const button = slot.getByRole("button", {
        name: "Refresh tasks",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-busy")).not.toBe("true");
    });
    expect(
      (slot.getByRole("button", { name: "Refresh tasks" }) as HTMLButtonElement).className,
    ).toMatch(/size-9/);
  });

  it("retains stale list data when a manual refresh fails, then recovers", async () => {
    let shouldFail = false;
    let title = "Stable title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
      title,
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      {
        rpc: seededRpc({
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => {
            if (shouldFail) {
              throw new Error("refresh failed");
            }
            return { tasks: [{ ...task, title }] };
          },
        }),
      },
    );
    await slot.findByText("Stable title");

    shouldFail = true;
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await waitFor(() => expect(slot.getByText("Stable title")).toBeDefined());
    await waitFor(() => {
      expect(
        (
          slot.getByRole("button", {
            name: "Refresh tasks",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    expect(slot.getByText("Stable title")).toBeDefined();

    shouldFail = false;
    title = "Recovered after failure";
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await slot.findByText("Recovered after failure");
  });

  it("resyncs an open task detail after reconnect", async () => {
    let title = "Stale detail title";
    const task = {
      ...pagerTask("TSK-4", "todo", 1),
      description: "",
      labelIds: [],
      title,
    };
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-4" },
      {
        rpc: seededRpc({
          getTaskByKey: () => ({ task: { ...task, title } }),
          listAttachments: () => ({ attachments: [] }),
          listLabels: () => ({ labels: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTasks: () => ({ tasks: [{ ...task, title }] }),
        }),
      },
    );
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
      "value",
      "Stale detail title",
    );

    title = "Recovered detail title";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
      "value",
      "Stale detail title",
    );
    await slot.behavior.setRealtimeConnectionState("connected");
    await waitFor(() =>
      expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
        "value",
        "Recovered detail title",
      ),
    );
  });

  describe("last-known snapshot", () => {
    const projectsKey = querySnapshotStorageKey("projects");
    const foldersKey = querySnapshotStorageKey("folders");

    it("never treats unknown or stale empty projects as settled undirected entry", async () => {
      window.localStorage.setItem(projectsKey, JSON.stringify([]));
      const projects = deferred<{ projects: never[] }>();
      const slot = renderSlot(
        tasksRegistration,
        { subPath: "" },
        {
          rpc: seededRpc({ listProjects: () => projects.promise }),
        },
      );
      expect(slot.queryByText("No projects yet")).toBeNull();
      expect(slot.getByRole("status").textContent).toBe("Loading projects…");
      act(() => projects.resolve({ projects: [] }));
      await slot.findByText("No projects yet");
    });

    it("paints last-known projects in the picker before inventory resolves", async () => {
      window.localStorage.setItem(projectsKey, JSON.stringify([project]));
      window.localStorage.setItem(foldersKey, JSON.stringify([folder]));
      const projects = deferred<{ projects: (typeof project)[] }>();
      const slot = renderSlot(
        tasksRegistration,
        { subPath: "all" },
        {
          rpc: seededRpc({ listProjects: () => projects.promise }),
        },
      );
      fireEvent.keyDown(slot.getByRole("button", { name: "Project: All projects" }), {
        key: "ArrowDown",
      });
      expect(slot.getByRole("menuitemradio", { name: project.name })).toBeDefined();
      expect(slot.queryByText("No projects yet")).toBeNull();
      act(() => projects.resolve({ projects: [project] }));
      await waitFor(() =>
        expect(slot.getByRole("menuitemradio", { name: project.name })).toBeDefined(),
      );
    });

    it("ignores malformed snapshots and prunes older versions", async () => {
      resetQuerySnapshotStateForTest();
      window.localStorage.setItem(projectsKey, "{not json");
      window.localStorage.setItem("bb-tasks:query-snapshot:v0:projects", "[]");
      const slot = renderSlot(tasksRegistration, { subPath: "all" }, { rpc: seededRpc() });
      fireEvent.keyDown(await slot.findByRole("button", { name: "Project: All projects" }), {
        key: "ArrowDown",
      });
      await slot.findByRole("menuitemradio", { name: project.name });
      expect(window.localStorage.getItem("bb-tasks:query-snapshot:v0:projects")).toBeNull();
      expect(
        JSON.parse(
          window.localStorage.getItem(projectsKey) ?? missingValue("Expected a non-null value"),
        ),
      ).toEqual([project]);
      expect(
        JSON.parse(
          window.localStorage.getItem(foldersKey) ?? missingValue("Expected a non-null value"),
        ),
      ).toEqual([folder]);
    });

    it("keeps the newer project snapshot when an older request resolves later", async () => {
      const olderProject = { ...project, name: "Older truth" };
      const newerProject = { ...project, name: "Newer truth" };
      const older = deferred<{ projects: (typeof project)[] }>();
      let calls = 0;
      const rpc = seededRpc({
        listProjects: () => ((calls += 1) === 1 ? older.promise : { projects: [newerProject] }),
      });
      const slot = renderSlot(tasksRegistration, { subPath: PROJECT_ID }, { rpc });
      await waitFor(() => expect(calls).toBe(1));
      // Shared inventory no longer issues a redundant second initial read.
      // A real invalidation must start a new read before the older one settles.
      await slot.behavior.emitRealtime("projects:changed", {});
      await waitFor(() =>
        expect(
          JSON.parse(
            window.localStorage.getItem(projectsKey) ?? missingValue("Expected a non-null value"),
          ),
        ).toEqual([newerProject]),
      );
      await act(async () => {
        older.resolve({ projects: [olderProject] });
        await older.promise;
      });
      expect(
        JSON.parse(
          window.localStorage.getItem(projectsKey) ?? missingValue("Expected a non-null value"),
        ),
      ).toEqual([newerProject]);
    });
  });

  it("shows the error, not the previous route's rows, when a route change fails", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        description: "",
        labelIds: [],
        title: "Scope truth",
      },
    ];
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { activeOnly?: boolean }) =>
        input.activeOnly === true ? Promise.reject(new Error("active fetch failed")) : { tasks },
    });
    const Panel = (app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")).component;
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      { rpc },
    );
    await slot.findByText("Scope truth");

    slot.lifecycle.rerender(<Panel subPath="active" />);
    await slot.findByText("Couldn't load tasks");
    expect(slot.queryByText("Scope truth")).toBeNull();
    expect(slot.queryByText("No agents working right now")).toBeNull();
  });

  it("shows the empty state and opens the New project dialog", async () => {
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "" },
      {
        rpc: emptyRpc,
      },
    );
    await slot.findByText("No projects yet");
    fireEvent.click(
      slot.getAllByRole("button", { name: /New project/ })[0] ??
        missingValue("Expected a non-null value"),
    );
    await slot.findByText("Projects group tasks under a shared key prefix.");
  });

  it("does not paint another scope's empty state while its own rows load", async () => {
    const tasks = [
      {
        ...pagerTask("TSK-4", "todo", 1),
        description: "",
        labelIds: [],
        title: "Scope truth",
      },
    ];
    let deferAll = false;
    let releaseAll: (() => void) | null = null;
    const rpc = seededRpc({
      listLabels: () => ({ labels: [] }),
      listTasks: (input: { activeOnly?: boolean }) => {
        if (input.activeOnly === true) {
          return { tasks: [] };
        }
        if (!deferAll) {
          return { tasks };
        }
        {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          try {
            releaseAll = () => resolve({ tasks });
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        }
      },
    });
    const Panel = (app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")).component;
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "all" },
      { rpc },
    );
    await slot.findByText("Scope truth");

    slot.lifecycle.rerender(<Panel subPath="active" />);
    await slot.findByText("No agents working right now");

    deferAll = true;
    slot.lifecycle.rerender(<Panel subPath="all" />);
    await waitFor(() => expect(releaseAll).not.toBeNull());
    expect(slot.queryByText("No tasks yet")).toBeNull();
    expect(slot.queryByText("Scope truth")).toBeNull();
    act(() => (releaseAll ?? missingValue("Expected releaseAll"))());
    await slot.findByText("Scope truth");
  });

  it("renders board and task subPaths without plugin-owned sidebar chrome", async () => {
    const boardSlot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: `${PROJECT_ID}?view=board` },
      { rpc: seededRpc() },
    );
    await boardSlot.findByText("Backlog");
    await boardSlot.findByText("In Review");
    expect(boardSlot.getByText("Tasks Plugin")).toBeDefined();
    expect(boardSlot.queryByRole("button", { name: /sidebar/i })).toBeNull();
    cleanup();

    const taskSlot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      { subPath: "task/TSK-4" },
      { rpc: seededRpc() },
    );
    await taskSlot.findByText(/Task TSK-4 was not found/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(taskSlot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "all" },
      path: "tasks",
    });
  });

  it.each(["all", `${PROJECT_ID}?view=list`, `${PROJECT_ID}?view=board`])(
    "keeps finished tasks viewable on %s",
    async (subPath) => {
      const slot = renderSlot(
        tasksRegistration,
        { subPath },
        {
          rpc: seededRpc({
            listAttachments: () => ({ attachments: [] }),
            listLabels: () => ({ labels: [] }),
            listTaskThreads: () => ({ taskThreads: [] }),
            listTasks: () => ({
              tasks: [
                makeTask({ status: "done", title: "Completed work" }),
                makeTask({
                  id: "01HZZZZZZZZZZZZZZZZZZZZZT2",
                  key: "TSK-2",
                  number: 2,
                  status: "canceled",
                  title: "Canceled work",
                }),
              ],
            }),
          }),
        },
      );
      await slot.findByText("Completed work");
      await slot.findByText("Canceled work");
      if (!subPath.endsWith("board")) {
        fireEvent.keyDown(slot.getByRole("button", { name: "Status" }), {
          key: "ArrowDown",
        });
        fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Done" }));
        await waitFor(() => expect(slot.queryByText("Canceled work")).toBeNull());
        expect(slot.getByText("Completed work")).toBeDefined();
      }
    },
  );

  it("opens quick-create on bare 'c' only once with its dialog open", async () => {
    const slot = renderSlot(tasksRegistration, { subPath: "all" }, { rpc: seededRpc() });
    await slot.findByText("All projects");
    fireEvent.keyDown(window, { key: "c" });
    await slot.findByRole("dialog");
    fireEvent.keyDown(window, { key: "c" });
    expect(slot.getAllByRole("dialog")).toHaveLength(1);
  });
});
