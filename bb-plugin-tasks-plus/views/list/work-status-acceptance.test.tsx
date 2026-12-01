// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api/index.js";
import { tasksRpcContract } from "../../shared/contract.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { mockPrStatusRpc } from "../../test-fixtures.js";
import { useTaskListMeta } from "./data.js";
import { TaskRow } from "./row.js";
import { LIST_PREFERENCE_STORAGE_KEY } from "./list-preference.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

const disposers: (() => Promise<void>)[] = [];
beforeEach(() => {
  window.localStorage.clear();
  window.matchMedia = (media) => ({
    addEventListener() {},
    addListener() {},
    dispatchEvent: () => false,
    matches: false,
    media,
    onchange: null,
    removeEventListener() {},
    removeListener() {},
  });
  window.ResizeObserver ??= NoopResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(async () => {
  cleanup();
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
});
const url = "https://github.com/acme/bb/pull/42";
const clear = (overrides: Record<string, unknown> = {}) => ({
  blockers: [],
  checks: {
    cancelled: 0,
    failed: 0,
    failedNames: [],
    passed: 3,
    running: 0,
    skipped: 0,
  },
  error: null,
  mergeQueue: null,
  pr: { number: 42, state: "open", url },
  reviewers: { approved: 1, changesRequested: 0, pending: 0, pendingNames: [] },
  updatedAt: new Date().toISOString(),
  version: 1,
  ...overrides,
});
const host = function host(
  packet: unknown,
  integration: "present" | "absent" | "disabled" | "error" = "present",
  metadataError = false,
) {
  const reads: string[] = [];
  const sdk = {
    plugins: {
      callRpc: mockPrStatusRpc(() =>
        Promise.try(() => {
          reads.push("environment");
          return {
            outcome: "available",
            pullRequest: {
              number: 42,
              state: "open",
              title: "Work",
              updatedAt: "2020-01-01T00:00:00Z",
              url,
            },
          };
        }),
      ),
      list: () =>
        Promise.try(() => {
          reads.push("plugins");
          if (integration === "error") {
            throw new Error("offline");
          }
          return {
            plugins:
              integration === "absent"
                ? []
                : [
                    {
                      enabled: integration !== "disabled",
                      id: "github-insight",
                      status: integration === "disabled" ? "disabled" : "running",
                    },
                  ],
          };
        }),
    },
    threads: {
      get: (input: { threadId: string }) =>
        Promise.try(({ threadId }: { threadId: string }) => {
          reads.push(`thread:${threadId}`);
          return makeThreadResponse({
            archivedAt: 1,
            environmentId: "env_shared",
            id: threadId,
            status: "error",
          });
        }, input),
      getPluginMetadata: (input: { threadId: string }) =>
        Promise.try(({ threadId }: { threadId: string }) => {
          reads.push(`metadata:${threadId}`);
          if (metadataError) {
            throw new Error("offline");
          }
          return { prSummary: packet };
        }, input),
    },
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks", sdk });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Acceptance",
    prefix: "ACC",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Preserve workflow",
  });
  for (const threadId of ["thr_a", "thr_b"]) {
    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Worker",
      taskId: task.id,
      threadId,
      title: threadId,
    });
  }
  registerTasksApi(bb, store);
  const call = (method: string, input: unknown) => harness.behavior.callRpc(method, input);
  return { call, harness, project, reads, store, task };
};

it.each([
  ["complete", {}, "present", false, true],
  ["absent integration", {}, "absent", false, false],
  ["disabled integration", {}, "disabled", false, false],
  ["detection failure", {}, "error", false, false],
  ["metadata read failure", {}, "present", true, false],
  ["missing metadata", null, "present", false, false],
  ["unsupported version", { version: 2 }, "present", false, false],
  ["malformed time", { updatedAt: "yesterday" }, "present", false, false],
  ["stale", { updatedAt: "2020-01-01T00:00:00Z" }, "present", false, false],
  ["refresh error", { error: "offline" }, "present", false, false],
  ["missing queue", { mergeQueue: undefined }, "present", false, false],
  ["unknown queue", { mergeQueue: { state: "FUTURE" } }, "present", false, false],
  ["queued", { mergeQueue: { position: 1, state: "queued" } }, "present", false, false],
  ["queue failed", { mergeQueue: { position: 1, state: "failed" } }, "present", false, false],
  ["unknown blocker", { blockers: ["FUTURE"] }, "present", false, false],
  ["conflict", { blockers: ["conflicts"] }, "present", false, false],
  [
    "failed checks",
    {
      checks: {
        cancelled: 0,
        failed: 1,
        failedNames: ["unit"],
        passed: 3,
        running: 0,
        skipped: 0,
      },
    },
    "present",
    false,
    false,
  ],
  [
    "running checks",
    {
      checks: {
        cancelled: 0,
        failed: 0,
        failedNames: [],
        passed: 3,
        running: 1,
        skipped: 0,
      },
    },
    "present",
    false,
    false,
  ],
  [
    "cancelled checks",
    {
      checks: {
        cancelled: 1,
        failed: 0,
        failedNames: [],
        passed: 3,
        running: 0,
        skipped: 0,
      },
    },
    "present",
    false,
    false,
  ],
  ["review requested", { reviewDecision: "CHANGES_REQUESTED" }, "present", false, false],
  ["review pending", { reviewDecision: "REVIEW_REQUIRED" }, "present", false, false],
  ["unknown mergeability", { mergeable: "UNKNOWN" }, "present", false, false],
  ["missing counts", { checks: {} }, "present", false, false],
  [
    "contradictory names",
    {
      reviewers: {
        approved: 1,
        changesRequested: 0,
        pending: 0,
        pendingNames: ["koen"],
      },
    },
    "present",
    false,
    false,
  ],
] as const)(
  "end-to-end loader/RPC/reader/row/drill-down is honest for %s",
  async (_name, overrides, integration, metadataError, ready) => {
    const { task, store, call, reads, harness } = host(
      overrides === null ? null : clear(overrides),
      integration,
      metadataError,
    );
    const before = store.tasks.listTaskThreads(task.id);
    const onOpen = vi.fn();
    const Overview = () => {
      const meta = useTaskListMeta([{ ...task, labelIds: [] }], "all").data?.get(task.id);
      return (
        <TaskRow
          task={{ ...task, labelIds: [] }}
          meta={meta}
          project={undefined}
          showProject={false}
          projectLabels={[]}
          onEdit={() => {}}
          onOpen={onOpen}
          pending={false}
          openMenu={null}
          onOpenMenuChange={() => {}}
        />
      );
    };
    const slot = renderSlot(
      {
        component: () => (
          <TasksRefreshProvider>
            <Overview />
          </TasksRefreshProvider>
        ),
      },
      {},
      {
        rpc: {
          listTaskWorkStatus: (input) => call("listTaskWorkStatus", input),
        },
      },
    );
    const link = await slot.findByRole("link", {
      name: /Open GitHub PR acme\/bb #42/u,
    });
    expect(link.textContent?.includes("Ready to merge")).toBe(ready);
    expect(slot.getByRole("button", { name: /Change status, currently In Review/u })).toBeTruthy();
    expect(slot.getByRole("button", { name: /Threads for/u }).textContent).toContain(
      "All archived",
    );
    expect(slot.getByRole("button", { name: /Threads for/u }).textContent).toContain("2 Failed");
    fireEvent.click(slot.getByRole("button", { name: /PR details/u }));
    const dialog = await slot.findByRole("dialog", {
      name: `PRs for ${task.key}`,
    });
    expect(within(dialog).getAllByRole("link", { name: /Open thread/u })).toHaveLength(2);
    if (integration === "absent") {
      expect(dialog.textContent).toContain("GitHub Insight is not installed");
    }
    if (_name === "unknown queue") {
      expect(dialog.textContent).toContain("FUTURE");
    }
    if (_name === "queue failed") {
      expect(dialog.textContent).toContain("Queue failed");
    }
    expect(onOpen).not.toHaveBeenCalled();
    expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
    expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
    expect(harness.realtimeSignals).toEqual([]);
    expect(reads.filter((r) => r === "plugins")).toHaveLength(1);
    expect(reads.filter((r) => r === "environment")).toHaveLength(1);
    expect(reads.filter((r) => r.startsWith("thread:"))).toHaveLength(2);
    expect(reads.filter((r) => r.startsWith("metadata:"))).toHaveLength(
      integration === "present" ? 2 : 0,
    );
  },
);

const app = await loadPluginApp(() => import("../../app.js"));
it.each(["all", "project", "active"])(
  "real %s list preserves filtered dimmed parents and visible children through the public RPC",
  async (scope) => {
    const { store, task, project, call } = host(
      clear({ blockers: ["conflicts", "behind", "unresolved_threads"] }),
    );
    const child = store.tasks.createTask({
      parentTaskId: task.id,
      projectId: project.id,
      status: "todo",
      title: "Matching child",
    });
    store.tasks.upsertTaskThread({
      liveStatus: "working",
      presetName: "Worker",
      taskId: child.id,
      threadId: "thr_a",
      title: "Shared",
    });
    const filters = {
      dependency: null,
      labelNames: [],
      priorities: [],
      statuses: ["todo"],
    };
    window.localStorage.setItem(
      LIST_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        scopes: {
          active: { filters, sort: "manual" },
          all: { filters, sort: "manual" },
          [`project:${project.id}`]: { filters, sort: "manual" },
        },
        version: 1,
      }),
    );
    const rpc = Object.fromEntries(
      [
        "listProjects",
        "listFolders",
        "listPresets",
        "sidebarSummary",
        "listLabels",
        "listTasks",
        "getTaskByKey",
        "listTaskWorkStatus",
      ].map((method) => [method, (input: unknown) => call(method, input)]),
    );
    const slot = renderSlot(
      app.navPanels[0] ?? missingValue("Expected app.navPanels[0]"),
      {
        subPath: (() => {
          if (scope === "project") {
            return project.id;
          }
          if (scope === "active") {
            return "active";
          }
          return "all";
        })(),
      },
      { rpc },
    );
    const childControl = await slot.findByRole("button", {
      name: new RegExp(`PR details for ${child.key}`, "u"),
    });
    const childRow =
      childControl.closest<HTMLElement>("[data-task-key]") ??
      missingValue("Expected a non-null value");
    const parentRow =
      slot
        .getByRole("button", { name: new RegExp(`PR details for ${task.key}`, "u") })
        .closest<HTMLElement>("[data-task-key]") ?? missingValue("Expected a non-null value");
    expect(parentRow.dataset.dimmed).toBe("true");
    expect(childRow.dataset.dimmed).toBeUndefined();
    for (const row of [parentRow, childRow]) {
      expect(
        within(row as HTMLElement).getByRole("link", { name: /Open GitHub PR/u }).textContent,
      ).toContain("Conflicts");
    }
    fireEvent.click(childControl);
    const dialog = await slot.findByRole("dialog", {
      name: `PRs for ${child.key}`,
    });
    expect(dialog.textContent).toContain("Behind");
    expect(dialog.textContent).toContain("Unresolved comments");
    fireEvent.keyDown(dialog, { key: "o" });
    expect(slot.inspection.navigateCalls).toEqual([]);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(childControl));
    expect(
      slot.inspection.rpcCalls.filter((c) =>
        /listComments|listAttachments|update|archive|merge|review/iu.test(c.method),
      ),
    ).toEqual([]);
    expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
    expect(store.tasks.getTask(child.id)?.status).toBe("todo");
    expect(
      tasksRpcContract.listTaskWorkStatus.output.parse(
        await call("listTaskWorkStatus", { taskIds: [child.id] }),
      ).byTaskId[child.id]?.pullRequests.items,
    ).toHaveLength(1);
  },
);

const repo = (id: string) => (id.startsWith("ready") ? "ready" : id);

it("integrates mixed attachments, multiple/shared PRs, archive/removal/failures and mounted updates with read-only lookup counts and global concurrency", async () => {
  let active = 0;
  let peak = 0;
  let phase = 0;
  const counts = { environments: 0, metadata: 0, plugins: 0, threads: 0 };
  const sdkRead = async <T,>(kind: keyof typeof counts, read: () => T): Promise<T> => {
    counts[kind] += 1;
    active += 1;
    peak = Math.max(peak, active);
    try {
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        try {
          setTimeout(resolve, 2);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
      return read();
    } finally {
      active -= 1;
    }
  };
  const ids = [
    "conflict",
    "ready_a",
    "ready_b",
    "merged",
    "queue",
    "unknown",
    "stale",
    "error",
    "removed",
    "idle",
  ];
  const packet = (id: string) =>
    clear({
      blockers:
        id === "conflict" || (phase > 0 && id.startsWith("ready"))
          ? ["conflicts", "checks_failed", "unresolved_threads", "behind"]
          : [],
      mergeQueue: (() => {
        if (id === "queue") {
          return { position: 2, state: "queued" };
        }
        if (id === "unknown") {
          return { position: 1, state: "FUTURE" };
        }
        return null;
      })(),
      pr: {
        number: 42,
        state: id === "merged" ? "merged" : "open",
        url: `https://github.com/acme/${repo(id)}/pull/42`,
      },
      updatedAt: ["merged", "stale"].includes(id)
        ? "2020-01-01T00:00:00Z"
        : new Date().toISOString(),
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      plugins: {
        callRpc: mockPrStatusRpc(({ environmentId }) =>
          sdkRead("environments", () => ({
            outcome: "available",
            pullRequest: {
              ...packet(environmentId.slice(4)).pr,
              title: environmentId,
              updatedAt: "2020-01-01T00:00:00Z",
            },
          })),
        ),
        list: () =>
          sdkRead("plugins", () => ({
            plugins: [{ enabled: true, id: "github-insight", status: "running" }],
          })),
      },
      threads: {
        get: ({ threadId }: { threadId: string }) =>
          sdkRead("threads", () => {
            const id = threadId.slice(4);
            if (id === "error") {
              throw new Error("offline");
            }
            return makeThreadResponse({
              archivedAt: id === "ready_a" ? null : 1,
              deletedAt: id === "removed" ? 1 : null,
              environmentId: id === "idle" ? null : `env_${repo(id)}`,
              id: threadId,
              status: (() => {
                if (id === "conflict") {
                  return "error";
                }
                if (id === "ready_a") {
                  return "active";
                }
                return "idle";
              })(),
            });
          }),
        getPluginMetadata: ({ threadId }: { threadId: string }) =>
          sdkRead("metadata", () =>
            ["error", "removed", "idle"].includes(threadId.slice(4))
              ? {}
              : { prSummary: packet(threadId.slice(4)) },
          ),
      },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Mixed",
    prefix: "MIX",
  });
  const mixed = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Mixed outcomes",
  });
  const terminal = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Archived merged work",
  });
  const shared = store.tasks.createTask({
    projectId: project.id,
    status: "todo",
    title: "Shared ready work",
  });
  for (const [task, attached] of [
    [mixed, ids],
    [terminal, ["merged"]],
    [shared, ["ready_a", "ready_b"]],
  ] as const) {
    for (const id of attached) {
      store.tasks.upsertTaskThread({
        liveStatus: "completed",
        presetName: "Worker",
        taskId: task.id,
        threadId: `thr_${id}`,
        title: id,
      });
    }
  }
  const tasks = [mixed, terminal, shared].map((task) => ({
    ...task,
    labelIds: [],
  }));
  const before = tasks.map((task) => store.tasks.listTaskThreads(task.id));
  registerTasksApi(bb, store);
  let latest: ReturnType<typeof useTaskListMeta>["data"];
  const Overview = () => {
    const { data } = useTaskListMeta(tasks, "all");
    useLayoutEffect(() => {
      latest = data;
    }, [data]);
    return (
      <>
        {tasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            meta={data?.get(task.id)}
            project={undefined}
            showProject={false}
            projectLabels={[]}
            onEdit={() => {}}
            onOpen={() => {
              throw new Error("unexpected task open");
            }}
            pending={false}
            openMenu={null}
            onOpenMenuChange={() => {}}
          />
        ))}
      </>
    );
  };
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Overview />
        </TasksRefreshProvider>
      ),
    },
    {},
    {
      rpc: {
        listTaskWorkStatus: (input) => harness.behavior.callRpc("listTaskWorkStatus", input),
      },
    },
  );
  const control = await slot.findByRole("button", {
    name: /PRs for MIX-1: 6 PRs/u,
  });
  expect(control.textContent).toContain("1 Conflicts");
  expect(control.getAttribute("aria-label")).toContain("2 lookups unavailable");
  expect(control.textContent).toContain("Details incomplete");
  expect(control.getAttribute("aria-label")).toContain("1 Ready to merge");
  expect(latest?.get(mixed.id)?.threads.find((t) => t.threadId === "thr_removed")).toMatchObject({
    archive: "unknown",
    execution: "removed",
  });
  expect(slot.getByRole("link", { name: /Open GitHub PR acme\/ready #42/u }).textContent).toContain(
    "Ready to merge",
  );
  const terminalRow =
    slot
      .getByRole("link", { name: /Open GitHub PR acme\/merged #42/u })
      .closest<HTMLElement>("[data-task-key]") ?? missingValue("Expected a non-null value");
  expect(terminalRow.textContent).toContain("All archived");
  expect(
    within(terminalRow as HTMLElement).getByRole("button", {
      name: /Change status, currently In Review/u,
    }),
  ).toBeTruthy();
  expect(counts).toEqual({
    environments: 6,
    metadata: 10,
    plugins: 1,
    threads: 10,
  });
  expect(peak).toBe(8);
  fireEvent.click(control);
  const dialog = await slot.findByRole("dialog", { name: "PRs for MIX-1" });
  expect(within(dialog).getAllByRole("link", { name: /Open GitHub PR/u })).toHaveLength(6);
  expect(dialog.textContent).toContain("FUTURE");
  expect(dialog.textContent).toContain("Details stale");
  expect(dialog.textContent).toContain("Behind");
  expect(dialog.textContent).toContain("thr_ready_a");
  expect(dialog.textContent).toContain("thr_ready_b");
  fireEvent.keyDown(dialog, { key: "Escape" });
  phase += 1;
  await slot.behavior.emitRealtime("threads:changed", {
    projectId: project.id,
    taskId: shared.id,
  });
  await waitFor(() => expect(counts.metadata).toBe(20));
  await waitFor(() =>
    expect(
      slot.getByRole("link", { name: /Open GitHub PR acme\/ready #42/u }).textContent,
    ).toContain("Conflicts"),
  );
  expect(counts).toEqual({
    environments: 12,
    metadata: 20,
    plugins: 2,
    threads: 20,
  });
  expect(tasks.map((task) => store.tasks.listTaskThreads(task.id))).toEqual(before);
  expect(store.tasks.getTask(mixed.id)?.status).toBe("in_review");
  expect(store.tasks.getTask(terminal.id)?.status).toBe("in_review");
  expect(harness.realtimeSignals).toEqual([]);
});
