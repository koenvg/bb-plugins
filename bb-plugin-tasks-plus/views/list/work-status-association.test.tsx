// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api/index.js";
import { tasksRpcContract } from "../../shared/contract.js";
import type { TaskWorkStatus } from "../../shared/contract.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { mockPrStatusRpc } from "../../test-fixtures.js";
import { useTaskListMeta } from "./data.js";
import { TaskRow } from "./row.js";
import { NoopResizeObserver } from "../../test-fixtures/resize-observer.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
});

it.each(["environment", "thread", "removed", "shared", "distinct"] as const)(
  "public RPC and mounted rows withhold Ready for %s association uncertainty and recover next refresh",
  async (failure) => {
    let recovered = false;
    const reads = { environments: 0, metadata: 0, plugins: 0, threads: 0 };
    const affected = (id: string) =>
      !recovered && (!["shared", "distinct"].includes(failure) || id === "thr_b");
    const identity = (id: string) => {
      const number = failure === "distinct" && id === "thr_b" ? 43 : 42;
      return {
        number,
        state: "open",
        url: `https://github.com/acme/bb/pull/${number}`,
      };
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: mockPrStatusRpc((input) =>
            Promise.try(({ environmentId }) => {
              reads.environments += 1;
              const id = environmentId.slice(4);
              if (["environment", "shared", "distinct"].includes(failure) && affected(id)) {
                throw new Error("offline");
              }
              return {
                outcome: "available",
                pullRequest: {
                  ...identity(id),
                  title: "Work",
                  updatedAt: "2020-01-01T00:00:00Z",
                },
              };
            }, input),
          ),
          list: () =>
            Promise.try(() => {
              reads.plugins += 1;
              return {
                plugins: [{ enabled: true, id: "github-insight", status: "running" }],
              };
            }),
        },
        threads: {
          get: (input: { threadId: string }) =>
            Promise.try(({ threadId }: { threadId: string }) => {
              reads.threads += 1;
              if (failure === "thread" && affected(threadId)) {
                throw new Error("offline");
              }
              return makeThreadResponse({
                archivedAt: 1,
                deletedAt: failure === "removed" && affected(threadId) ? 1 : null,
                environmentId: `env_${threadId}`,
                id: threadId,
                status: "idle",
              });
            }, input),
          getPluginMetadata: (input: { threadId: string }) =>
            Promise.try(({ threadId }: { threadId: string }) => {
              reads.metadata += 1;
              return {
                prSummary: {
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
                  pr: identity(threadId),
                  reviewers: {
                    approved: 1,
                    changesRequested: 0,
                    pending: 0,
                    pendingNames: [],
                  },
                  updatedAt: new Date().toISOString(),
                  version: 1,
                },
              };
            }, input),
        },
      },
    });
    disposers.push(() => harness.lifecycle.dispose());
    const store = createStore(bb);
    const project = store.tasks.createProject({
      color: "blue",
      name: "Association",
      prefix: "ASC",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      status: "in_review",
      title: "Preserve workflow",
    });
    for (const id of ["thr_a", "thr_b"]) {
      store.tasks.upsertTaskThread({
        liveStatus: "completed",
        presetName: "Worker",
        taskId: task.id,
        threadId: id,
        title: id,
      });
    }
    const before = store.tasks.listTaskThreads(task.id);
    registerTasksApi(bb, store);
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
    const onOpen = vi.fn();
    let latest: TaskWorkStatus | undefined;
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
          listTaskWorkStatus: async (input) => {
            const result = tasksRpcContract.listTaskWorkStatus.output.parse(
              await harness.behavior.callRpc("listTaskWorkStatus", input),
            );
            latest = result.byTaskId[task.id];
            return result;
          },
        },
      },
    );
    const control = await slot.findByRole("button", {
      name: /^(?:PR details|PRs) for/u,
    });
    const prs = (latest ?? missingValue("Expected latest")).pullRequests;
    expect(prs.availability).toBe("partial");
    expect(new Set(prs.unavailableThreadIds)).toEqual(
      new Set(["shared", "distinct"].includes(failure) ? ["thr_b"] : ["thr_a", "thr_b"]),
    );
    const uncertain =
      prs.items.find((pr) => pr.number === (failure === "distinct" ? 43 : 42)) ??
      missingValue("Expected a non-null value");
    expect(uncertain).toMatchObject({
      details: "incomplete",
      detailsReason: "association_unavailable",
      rich: { checks: { passed: 3 }, readiness: "unknown" },
      state: "open",
    });
    if (failure === "distinct") {
      expect(prs.items.find((pr) => pr.number === 42)).toMatchObject({
        details: "available",
        rich: { readiness: "ready" },
      });
      expect(control.getAttribute("aria-label")).toContain("1 Ready to merge");
    } else {
      expect(slot.container.textContent).not.toContain("Ready to merge");
      expect(new Set(uncertain.threadIds)).toEqual(new Set(["thr_a", "thr_b"]));
    }
    fireEvent.click(control);
    const dialog = await slot.findByRole("dialog", {
      name: `PRs for ${task.key}`,
    });
    expect(dialog.textContent).toContain("The current PR association could not be confirmed");
    if (failure === "removed") {
      expect(within(dialog).queryAllByRole("link", { name: /Open thread/u })).toHaveLength(0);
      expect(dialog.textContent).toContain("thr_a");
      expect(dialog.textContent).toContain("thr_b");
    } else {
      expect(
        new Set(
          within(dialog)
            .getAllByRole("link", { name: /Open thread/u })
            .map((link) => link.getAttribute("href")),
        ),
      ).toEqual(new Set(["/threads/thr_a", "/threads/thr_b"]));
    }
    expect(within(dialog).getAllByRole("link", { name: /Open GitHub PR/u })).toHaveLength(
      failure === "distinct" ? 2 : 1,
    );
    if (failure === "removed") {
      expect((latest ?? missingValue("Expected latest")).threads.map((t) => t.execution)).toEqual([
        "removed",
        "removed",
      ]);
    }
    if (failure === "thread") {
      expect((latest ?? missingValue("Expected latest")).threads.map((t) => t.execution)).toEqual([
        "unavailable",
        "unavailable",
      ]);
    }
    expect(reads).toEqual({
      environments: ["thread", "removed"].includes(failure) ? 0 : 2,
      metadata: 2,
      plugins: 1,
      threads: 2,
    });
    fireEvent.keyDown(dialog, { key: "Escape" });
    recovered = true;
    await slot.behavior.emitRealtime("threads:changed", {
      projectId: project.id,
      taskId: task.id,
    });
    await waitFor(() => {
      expect(reads.metadata).toBe(4);
      expect((latest ?? missingValue("Expected latest")).pullRequests.availability).toBe(
        "available",
      );
      expect(
        (latest ?? missingValue("Expected latest")).pullRequests.items.every(
          (pr) => pr.details === "available" && pr.rich?.readiness === "ready",
        ),
      ).toBe(true);
      expect(slot.container.textContent).toContain("Ready to merge");
    });
    expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
    expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
    expect(harness.realtimeSignals).toEqual([]);
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      slot.inspection.rpcCalls
        .map((call) => call.method)
        .every((method) => method === "listTaskWorkStatus"),
    ).toBe(true);
  },
);
