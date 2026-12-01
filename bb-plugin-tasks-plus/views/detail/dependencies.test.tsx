// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { Task } from "../../shared/contract.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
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

const baseTask = function baseTask(number: number): Task {
  return makeTask({
    id: `01HZZZZZZZZZZZZZZZZZZZZZT${number}`,
    key: `ABC-${number}`,
    number,
    position: number,
    projectId: PROJECT_ID,
    title: `Task ${number}`,
  });
};

const isCatalogRead = function isCatalogRead(input: unknown): boolean {
  return Object.keys(input as object).every((key) => key === "limit" || key === "cursor");
};

const renderDetail = function renderDetail(
  initialLinks: [number, number][] = [],
  options: {
    cycleOn?: [number, number];
    extraTasks?: Task[];
    catalog?: (input: Record<string, unknown>) => unknown;
    taskOverrides?: (task: Task) => Partial<Task>;
    creator?: (
      threadId: string,
    ) =>
      | Partial<ReturnType<typeof makeThreadResponse>>
      | Promise<Partial<ReturnType<typeof makeThreadResponse>>>;
  } = {},
) {
  const base = [...[3, 4, 5].map(baseTask), ...(options.extraTasks ?? [])];
  const links = initialLinks.map(([a, b]) => [
    (base.find((t) => t.number === a) ?? missingValue("Expected a non-null value")).id,
    (base.find((t) => t.number === b) ?? missingValue("Expected a non-null value")).id,
  ]);
  const refOf = (id: string) => {
    const task = base.find((entry) => entry.id === id) ?? missingValue("Expected a non-null value");
    const t = { ...task, ...options.taskOverrides?.(task) };
    return { id: t.id, key: t.key, status: t.status, title: t.title };
  };
  const withLinks = (t: Task): Task => {
    const current = { ...t, ...options.taskOverrides?.(t) };
    const blockedBy = links
      .filter(([, b]) => b === t.id)
      .map(([a]) => refOf(a ?? missingValue("Expected a")));
    const blocks = links
      .filter(([a]) => a === t.id)
      .map(([, b]) => refOf(b ?? missingValue("Expected b")));
    return {
      ...current,
      blocked: blockedBy.some((ref) => ref.status !== "done" && ref.status !== "canceled"),
      blockedBy,
      blocks,
      openBlockedCount: blocks.filter((ref) => ref.status !== "done" && ref.status !== "canceled")
        .length,
      openBlockerCount: blockedBy.filter(
        (ref) => ref.status !== "done" && ref.status !== "canceled",
      ).length,
    };
  };
  const cycle = options.cycleOn?.map(
    (n) => (base.find((t) => t.number === n) ?? missingValue("Expected a non-null value")).id,
  );
  const find = (id: unknown) =>
    withLinks(
      base.find((t) => t.id === id) ?? missingValue("Expected base.find((t) => t.id === id)"),
    );

  return renderSlot(
    app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
    { subPath: "task/ABC-5" },
    {
      rpc: {
        addTaskDependency: (raw) => {
          const input = rpcInput(raw);
          if (cycle && input.blockerTaskId === cycle[0] && input.blockedTaskId === cycle[1]) {
            return {
              error: {
                code: "dependency_cycle",
                message:
                  "ABC-3 cannot block ABC-5: this makes a cycle (ABC-5 blocks ABC-3 blocks ABC-5)",
              },
              ok: false,
            };
          }
          links.push([input.blockerTaskId as string, input.blockedTaskId as string]);
          return {
            added: true,
            blocked: find(input.blockedTaskId),
            blocker: find(input.blockerTaskId),
            ok: true,
          };
        },
        getTaskByKey: (raw) => ({
          task: withLinks(
            base.find((task) => task.key === rpcInput(raw).taskKey) ??
              missingValue("Expected a non-null value"),
          ),
        }),
        listAttachments: () => ({ attachments: [] }),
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
              name: "ABC project",
              nextTaskNumber: 6,
              prefix: "ABC",
            },
          ],
        }),
        listTaskPullRequests: () => ({
          pullRequests: [],
          unavailableThreadIds: [],
        }),
        listTaskThreads: () => ({ taskThreads: [] }),
        listTasks: (raw) => {
          const input = rpcInput(raw);
          if (input.parentTaskId) {
            return { nextCursor: null, tasks: [] };
          }
          if (isCatalogRead(input) && options.catalog) {
            return options.catalog(input);
          }
          return { nextCursor: null, tasks: base.map(withLinks) };
        },
        removeTaskDependency: (raw) => {
          const input = rpcInput(raw);
          const index = links.findIndex(
            ([a, b]) => a === input.blockerTaskId && b === input.blockedTaskId,
          );
          if (index !== -1) {
            links.splice(index, 1);
          }
          return { removed: index !== -1 };
        },
        sidebarSummary: () => ({ projects: [] }),
      },
      sdk: {
        threads: {
          get: async ({ threadId }) => makeThreadResponse(await options.creator?.(threadId)),
        },
      },
    },
  );
};

const section = async function section(slot: ReturnType<typeof renderDetail>, name: string) {
  return within(await slot.findByRole("region", { name }));
};

const catalogReads = function catalogReads(slot: ReturnType<typeof renderDetail>) {
  return slot.rpcCalls.filter(
    ({ method, input }) => method === "listTasks" && isCatalogRead(input),
  );
};

const deferred = function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, reject, resolve };
};

const pickerStatus = async function pickerStatus(slot: ReturnType<typeof renderDetail>) {
  return within(await slot.findByRole("listbox")).findByRole("status");
};

const closePicker = async function closePicker(slot: ReturnType<typeof renderDetail>) {
  fireEvent.keyDown(slot.getByRole("combobox"), { key: "Escape" });
  await waitFor(() => expect(slot.queryByRole("combobox")).toBeNull());
};

const selectTask = async function selectTask(
  slot: ReturnType<typeof renderDetail>,
  number: number,
) {
  const Panel = (app.navPanels[0] ?? missingValue("Expected app.navPanels[0]")).component;
  slot.lifecycle.rerender(<Panel subPath={`task/ABC-${number}`} />);
  await waitFor(() =>
    expect(slot.getByRole("textbox", { name: "Task title" })).toHaveProperty(
      "value",
      `Task ${number}`,
    ),
  );
};

describe("task detail dependency sections", () => {
  it("does not look up absent creators", async () => {
    const slot = renderDetail();
    const blocked = await section(slot, "Blocked by");
    expect(blocked.getByText("No open blockers.").textContent).toBe("No open blockers.");
    expect(slot.queryByRole("region", { name: "Creation attribution" })).toBeNull();
    expect(slot.inspection.sdkCalls.filter((call) => call.method === "threads.get")).toEqual([]);
  });

  it("refreshes lifecycle without deriving blocking from metadata", async () => {
    let archivedAt: number | null = null;
    let deletedAt: number | null = null;
    let fail = false;
    const slot = renderDetail([], {
      creator: () => {
        if (fail) {
          throw new Error("Unavailable now");
        }
        return { archivedAt, deletedAt, id: "thr_lifecycle", title: " ", titleFallback: " " };
      },
      taskOverrides: () => ({ createdByThreadId: "thr_lifecycle" }),
    });
    const attribution = await section(slot, "Creation attribution");
    const byText = await attribution.findByText("Not archived");
    expect(byText.textContent).toBe("Not archived");
    archivedAt = 1;
    await slot.behavior.emitRealtime("threads:changed", {});
    const byText2 = await attribution.findByText("Archived");
    expect(byText2.textContent).toBe("Archived");
    await slot.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() =>
      expect(slot.getByRole("region", { name: "Blocked by" }).textContent).toContain(
        "No open blockers.",
      ),
    );
    deletedAt = 2;
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    const byText3 = await attribution.findByText("Deleted");
    expect(byText3.textContent).toBe("Deleted");
    fail = true;
    await slot.behavior.emitRealtime("tasks:changed", {});
    const byText4 = await attribution.findByText("Unavailable. Archive state unknown.");
    expect(byText4.textContent).toBe("Unavailable. Archive state unknown.");
    expect(attribution.queryByText("Deleted")).toBeNull();
    expect(
      attribution.getByRole("button", { name: "Open creator thread thr_lifecycle" }).textContent,
    ).toContain("thr_lifecycle");
  });

  it("does not publish a retained or late creator result for a changed saved identity", async () => {
    let threadId = "thr_first";
    const pending = deferred<Partial<ReturnType<typeof makeThreadResponse>>>();
    let reads = 0;
    const slot = renderDetail([], {
      creator: (id) => {
        if (id === "thr_first") {
          return { archivedAt: null, deletedAt: null, id, title: "First title" };
        }
        reads += 1;
        return reads === 1
          ? pending.promise
          : { archivedAt: null, deletedAt: null, id, title: "Second title" };
      },
      taskOverrides: () => ({ createdByThreadId: threadId }),
    });
    const attribution = await section(slot, "Creation attribution");
    await attribution.findByText("First title");
    threadId = "thr_second";
    await slot.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() => expect(attribution.getByText("thr_second").textContent).toBe("thr_second"));
    expect(attribution.queryByText("First title")).toBeNull();
    expect(attribution.getByText("Loading thread details").textContent).toBe(
      "Loading thread details",
    );
    await slot.behavior.emitRealtime("threads:changed", {});
    await attribution.findByText("Second title");
    await act(() =>
      Promise.try(() =>
        pending.resolve({ archivedAt: 1, deletedAt: null, id: "thr_second", title: "Late title" }),
      ),
    );
    expect(attribution.queryByText("Late title")).toBeNull();
    expect(attribution.getByText("Not archived").textContent).toBe("Not archived");
    fireEvent.click(
      attribution.getByRole("button", { name: "Open creator thread thr_second: Second title" }),
    );
    expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_second" }]);
  });

  it("shows one creator lookup only in attribution with exact host navigation", async () => {
    const reads: string[] = [];
    const slot = renderDetail([[3, 5]], {
      creator: (threadId) => {
        reads.push(threadId);
        return { archivedAt: null, deletedAt: null, id: threadId, title: "Release readiness" };
      },
      taskOverrides: () => ({
        createdByThreadId: "thr_creator_full_id",
      }),
    });
    const blocked = await section(slot, "Blocked by");
    const attribution = await section(slot, "Creation attribution");
    const byText = await attribution.findByText("Release readiness");
    expect(byText.textContent).toBe("Release readiness");
    expect(blocked.queryByText("thr_creator_full_id")).toBeNull();
    expect(attribution.getByText("thr_creator_full_id").textContent).toBe("thr_creator_full_id");
    expect(reads).toEqual(["thr_creator_full_id"]);
    fireEvent.click(
      attribution.getByRole("button", { name: /Open creator thread thr_creator_full_id/u }),
    );
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toThread", threadId: "thr_creator_full_id" },
    ]);
    expect(blocked.getAllByRole("button", { name: /^Remove/u })).toHaveLength(1);
    expect(attribution.queryByRole("button", { name: /Remove|Detach|Unlink/u })).toBeNull();
    expect(catalogReads(slot)).toHaveLength(0);
  });

  it("keeps creator identity and navigation during loading and unavailable metadata", async () => {
    const response = deferred<Partial<ReturnType<typeof makeThreadResponse>>>();
    const slot = renderDetail([], {
      creator: () => response.promise,
      taskOverrides: () => ({
        createdByThreadId: "thr_unavailable_full_id",
      }),
    });
    const attribution = await section(slot, "Creation attribution");
    expect(attribution.getByText("Loading thread details").textContent).toBe(
      "Loading thread details",
    );
    expect(attribution.getByText("thr_unavailable_full_id").textContent).toBe(
      "thr_unavailable_full_id",
    );
    const result = await section(slot, "Blocked by");
    expect(result.getByText("No open blockers.")).toBeTruthy();
    await act(() => Promise.try(() => response.reject(new Error("Denied"))));
    const byText = await attribution.findByText("Unavailable. Archive state unknown.");
    expect(byText.textContent).toBe("Unavailable. Archive state unknown.");
    fireEvent.click(
      attribution.getByRole("button", { name: "Open creator thread thr_unavailable_full_id" }),
    );
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_unavailable_full_id",
    });
    expect(attribution.queryByText("Not archived")).toBeNull();
  });

  it("retains archived attribution and groups resolved tasks outside open blockers", async () => {
    const slot = renderDetail(
      [
        [3, 5],
        [4, 5],
      ],
      {
        creator: () => ({
          archivedAt: 1,
          deletedAt: null,
          id: "thr_archived",
          title: " ",
          titleFallback: "Fallback title",
        }),
        taskOverrides: (task) =>
          task.number === 5
            ? { createdByThreadId: "thr_archived" }
            : { status: task.number === 3 ? "done" : "canceled" },
      },
    );
    const blocked = await section(slot, "Blocked by");
    expect(blocked.getByText("No open blockers.").textContent).toBe("No open blockers.");
    expect(
      blocked.getByRole("heading", { name: "Resolved · 2 · not included in open blockers" })
        .textContent,
    ).toBe("Resolved · 2 · not included in open blockers");
    expect(blocked.getAllByText("Not an open blocker")).toHaveLength(2);
    const attribution = await section(slot, "Creation attribution");
    const byText = await attribution.findByText("Fallback title");
    expect(byText.textContent).toBe("Fallback title");
    expect(attribution.getByText("Archived").textContent).toBe("Archived");
    expect(blocked.queryByText("thr_archived")).toBeNull();
    fireEvent.click(blocked.getByRole("button", { name: /Open task ABC-3/u }));
    await waitFor(() =>
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        options: { subPath: "task/ABC-3" },
        path: "tasks",
      }),
    );
  });
  it("browses both linked sides and changes tasks without a catalog read", async () => {
    const slot = renderDetail([
      [3, 5],
      [5, 4],
    ]);
    const result = await section(slot, "Blocked by");
    expect(result.getByText("ABC-3")).toBeTruthy();
    const result2 = await section(slot, "Blocks");
    expect(result2.getByText("ABC-4")).toBeTruthy();
    await Array.fromAsync([4, 3, 5], (number) => selectTask(slot, number));
    expect(catalogReads(slot)).toHaveLength(0);
    await slot.behavior.emitRealtime("tasks:changed", {});
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await act(async () => {});
    expect(catalogReads(slot)).toHaveLength(0);
  });

  it.each([
    ["Blocked by", "Add blocker"],
    ["Blocks", "Add blocked task"],
  ])("keeps keyboard search focus while %s choices load", async (name, label) => {
    const page = deferred<{ tasks: Task[]; nextCursor: null }>();
    const slot = renderDetail([], { catalog: () => page.promise });
    const result = await section(slot, name);
    fireEvent.click(result.getByRole("button", { name: label }));
    await pickerStatus(slot);
    const input = slot.getByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "ABC-4" } });
    await act(() =>
      Promise.try(() => page.resolve({ nextCursor: null, tasks: [baseTask(3), baseTask(4)] })),
    );
    await slot.findByRole("option", { name: /ABC-4/u });
    expect(slot.queryByRole("option", { name: /ABC-3/u })).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(catalogReads(slot)).toHaveLength(1);
  });

  it("shares a pending paged load and reuses candidates across both pickers", async () => {
    const page = deferred<{ tasks: Task[]; nextCursor: string | null }>();
    const slot = renderDetail([], {
      catalog: (input) =>
        input.cursor ? { nextCursor: null, tasks: [baseTask(4)] } : page.promise,
    });
    const blockedBy = await section(slot, "Blocked by");
    fireEvent.click(blockedBy.getByRole("button", { name: "Add blocker" }));
    const result = await pickerStatus(slot);
    expect(result.textContent).toContain("Loading tasks");
    expect(slot.queryByText("No tasks.")).toBeNull();
    await closePicker(slot);
    const result2 = await section(slot, "Blocks");
    fireEvent.click(result2.getByRole("button", { name: "Add blocked task" }));
    expect(catalogReads(slot)).toHaveLength(1);
    await act(() =>
      Promise.try(() => page.resolve({ nextCursor: "page-2", tasks: [baseTask(3)] })),
    );
    await slot.findByRole("option", { name: /ABC-4/u });
    expect(catalogReads(slot)).toHaveLength(2);
    await closePicker(slot);
    fireEvent.click(blockedBy.getByRole("button", { name: "Add blocker" }));
    await slot.findByRole("option", { name: /ABC-3/u });
    expect(catalogReads(slot)).toHaveLength(2);
  });

  it("shows confirmed empty choices only after a successful read", async () => {
    const slot = renderDetail([], { catalog: () => ({ nextCursor: null, tasks: [baseTask(5)] }) });
    const result = await section(slot, "Blocks");
    fireEvent.click(result.getByRole("button", { name: "Add blocked task" }));
    await slot.findByText("No tasks.");
    expect(slot.queryByRole("alert")).toBeNull();
    expect(within(slot.getByRole("listbox")).queryByRole("status")).toBeNull();
    expect(slot.queryByRole("option")).toBeNull();
  });

  it("keeps partial catalog failures distinct from empty choices and retries from page one", async () => {
    let fail = true;
    const slot = renderDetail([], {
      catalog: (input) => {
        if (!input.cursor) {
          return { nextCursor: "page-2", tasks: [baseTask(3)] };
        }
        if (fail) {
          throw new Error("Catalog offline");
        }
        return { nextCursor: null, tasks: [baseTask(4)] };
      },
    });
    const result = await section(slot, "Blocked by");
    fireEvent.click(result.getByRole("button", { name: "Add blocker" }));
    const byRole = await slot.findByRole("alert");
    expect(byRole.textContent).toContain("Catalog offline");
    expect(slot.queryByText("No tasks.")).toBeNull();
    expect(slot.queryByRole("option")).toBeNull();
    await closePicker(slot);
    const result2 = await section(slot, "Blocks");
    fireEvent.click(result2.getByRole("button", { name: "Add blocked task" }));
    await slot.findByRole("alert");
    expect(catalogReads(slot)).toHaveLength(2);
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await slot.findByRole("option", { name: /ABC-4/u });
    expect(
      catalogReads(slot).map(({ input }) => (input as Record<string, unknown>).cursor),
    ).toEqual([undefined, "page-2", undefined, "page-2"]);
  });

  it("keeps cross-project choices and excludes self and links on both sides", async () => {
    const other = makeTask({
      id: "other-project-task",
      key: "XYZ-1",
      projectId: "other-project",
      title: "Other project",
    });
    const slot = renderDetail(
      [
        [3, 5],
        [5, 4],
      ],
      { extraTasks: [other] },
    );
    const blocks = await section(slot, "Blocks");
    fireEvent.click(blocks.getByRole("button", { name: "Add blocked task" }));
    await slot.findByRole("option", { name: /XYZ-1/u });
    expect(slot.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(slot.getByRole("option", { name: /XYZ-1/u }));
    await blocks.findByText("XYZ-1");
    expect(slot.rpcCalls).toContainEqual(
      expect.objectContaining({
        input: { blockedTaskId: other.id, blockerTaskId: baseTask(5).id },
        method: "addTaskDependency",
      }),
    );
  });

  it("reloads on invalidation and rejects older successful results", async () => {
    const old = deferred<{ tasks: Task[]; nextCursor: null }>();
    let reads = 0;
    const slot = renderDetail([], {
      catalog: () =>
        (reads += 1) === 1 ? old.promise : { nextCursor: null, tasks: [baseTask(4)] },
    });
    const result = await section(slot, "Blocked by");
    fireEvent.click(result.getByRole("button", { name: "Add blocker" }));
    await pickerStatus(slot);
    await slot.behavior.emitRealtime("tasks:changed", {});
    await slot.findByRole("option", { name: /ABC-4/u });
    await act(() => Promise.try(() => old.resolve({ nextCursor: null, tasks: [baseTask(3)] })));
    expect(slot.queryByRole("option", { name: /ABC-3/u })).toBeNull();
    expect(catalogReads(slot)).toHaveLength(2);
    await closePicker(slot);
    fireEvent.click(slot.getByRole("button", { name: "Refresh tasks" }));
    await act(async () => {});
    const result2 = await section(slot, "Blocks");
    fireEvent.click(result2.getByRole("button", { name: "Add blocked task" }));
    await slot.findByRole("option", { name: /ABC-4/u });
    expect(catalogReads(slot)).toHaveLength(3);
  });

  it.each(["success", "failure"])(
    "does not publish an earlier task's %s in a replacement picker",
    async (result) => {
      const old = deferred<{ tasks: Task[]; nextCursor: null }>();
      const current = deferred<{ tasks: Task[]; nextCursor: null }>();
      let reads = 0;
      const slot = renderDetail([], {
        catalog: () => ((reads += 1) === 1 ? old.promise : current.promise),
      });
      const result2 = await section(slot, "Blocked by");
      fireEvent.click(result2.getByRole("button", { name: "Add blocker" }));
      await pickerStatus(slot);
      await selectTask(slot, 4);
      expect(slot.queryByRole("combobox")).toBeNull();
      expect(catalogReads(slot)).toHaveLength(1);
      const result3 = await section(slot, "Blocks");
      fireEvent.click(result3.getByRole("button", { name: "Add blocked task" }));
      await act(() =>
        Promise.try(() => {
          if (result === "success") {
            old.resolve({ nextCursor: null, tasks: [baseTask(3)] });
          } else {
            old.reject(new Error("Old task failure"));
          }
        }),
      );
      expect(slot.queryByRole("option")).toBeNull();
      expect(slot.queryByRole("alert")).toBeNull();
      expect(within(slot.getByRole("listbox")).getByRole("status").textContent).toContain(
        "Loading tasks",
      );
      await act(() =>
        Promise.try(() => current.resolve({ nextCursor: null, tasks: [baseTask(5)] })),
      );
      await slot.findByRole("option", { name: /ABC-5/u });
      expect(catalogReads(slot)).toHaveLength(2);
    },
  );

  it("adds a blocker from the picker", async () => {
    const slot = renderDetail();
    const blockedBy = await section(slot, "Blocked by");

    fireEvent.click(blockedBy.getByRole("button", { name: "Add blocker" }));
    fireEvent.click(await slot.findByRole("option", { name: /ABC-3/u }));

    await waitFor(() => expect(blockedBy.getByText("ABC-3")).toBeTruthy());
    expect(slot.rpcCalls).toContainEqual(
      expect.objectContaining({
        input: {
          blockedTaskId: baseTask(5).id,
          blockerTaskId: baseTask(3).id,
        },
        method: "addTaskDependency",
      }),
    );
  });

  it("adds a blocked task from the Blocks picker", async () => {
    const slot = renderDetail();
    const blocks = await section(slot, "Blocks");

    fireEvent.click(blocks.getByRole("button", { name: "Add blocked task" }));
    fireEvent.click(await slot.findByRole("option", { name: /ABC-4/u }));

    await waitFor(() => expect(blocks.getByText("ABC-4")).toBeTruthy());
  });

  it("removes a link", async () => {
    const slot = renderDetail([[3, 5]]);
    const blockedBy = await section(slot, "Blocked by");
    await blockedBy.findByText("ABC-3");

    fireEvent.click(blockedBy.getByRole("button", { name: "Remove ABC-3 from Blocked by" }));

    await waitFor(() => expect(blockedBy.queryByText("ABC-3")).toBeNull());
  });

  it("opens a linked task on click", async () => {
    const slot = renderDetail([[3, 5]]);
    const blockedBy = await section(slot, "Blocked by");

    fireEvent.click(await blockedBy.findByText("Task 3"));

    await waitFor(() =>
      expect(slot.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        options: { subPath: "task/ABC-3" },
        path: "tasks",
      }),
    );
  });

  it("shows the cycle error and keeps the sections", async () => {
    const slot = renderDetail([[5, 4]], { cycleOn: [3, 5] });
    const blockedBy = await section(slot, "Blocked by");

    fireEvent.click(blockedBy.getByRole("button", { name: "Add blocker" }));
    fireEvent.click(await slot.findByRole("option", { name: /ABC-3/u }));

    await slot.findByText(/this makes a cycle/u);
    expect(blockedBy.queryByText("ABC-3")).toBeNull();
    const result = await section(slot, "Blocks");
    expect(result.getByText("ABC-4")).toBeTruthy();
  });
});
