// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api/index.js";
import { TasksRefreshProvider, useTasksRefresh } from "../../shell/refresh.js";
import type { TaskWorkStatus } from "../../shared/contract.js";
import { makeTask, mockPrStatusRpc } from "../../test-fixtures.js";
import { useTaskListMeta } from "./data.js";
import { PrSummary } from "./pr-summary.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
  vi.useRealTimers();
});
const url = "https://github.com/acme/bb/pull/42";
const counts = {
  cancelled: 0,
  failed: 2,
  failedNames: ["unit"],
  passed: 3,
  running: 1,
  skipped: 0,
};
const reviewers = {
  approved: 0,
  changesRequested: 0,
  pending: 1,
  pendingNames: ["koen"],
};

it.each(["checks", "ready"])(
  "expires retained %s details during a slow mounted refresh and still marks them old after that request fails",
  async (mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T12:00:00Z"));
    window.matchMedia = (query) => ({
      addEventListener() {},
      addListener() {},
      dispatchEvent: () => false,
      matches: false,
      media: query,
      onchange: null,
      removeEventListener() {},
      removeListener() {},
    });
    const task = makeTask();
    let latest: TaskWorkStatus | undefined;
    let reject!: (reason: Error) => void;
    let calls = 0;
    let readinessAtCommit: string | null | undefined;
    const Probe = () => {
      const meta = useTaskListMeta([task], "all").data?.get(task.id);
      const summary = useRef<HTMLDivElement>(null);
      const [render, setRender] = useState(0);
      useLayoutEffect(() => {
        latest = meta;
      }, [meta]);
      useLayoutEffect(() => {
        if (render > 0) {
          readinessAtCommit = summary.current?.querySelector("a")?.getAttribute("aria-label");
        }
      }, [render]);
      return (
        <div ref={summary}>
          <button type="button" onClick={() => setRender(render + 1)}>
            Rerender summary
          </button>
          <PrSummary taskKey={task.key} meta={meta} />
        </div>
      );
    };
    const slot = renderSlot(
      {
        component: () => (
          <TasksRefreshProvider>
            <Probe />
          </TasksRefreshProvider>
        ),
      },
      {},
      {
        rpc: {
          listTaskWorkStatus: () => {
            calls += 1;
            if (calls > 1) {
              const { promise, reject: fail } = Promise.withResolvers<unknown>();
              reject = fail;
              return promise;
            }
            return {
              byTaskId: {
                [task.id]: {
                  availability: "available",
                  observedAt: new Date().toISOString(),
                  pullRequests: {
                    availability: "available",
                    items: [
                      {
                        details: "available",
                        number: 42,
                        rich: {
                          checks:
                            mode === "ready"
                              ? {
                                  ...counts,
                                  failed: 0,
                                  failedNames: [],
                                  running: 0,
                                }
                              : counts,
                          conditions: mode === "ready" ? [] : ["checks_failed", "review_required"],
                          readiness: mode === "ready" ? "ready" : "blocked",
                          refreshedAt: "2026-10-02T11:01:00Z",
                          reviewers:
                            mode === "ready"
                              ? {
                                  ...reviewers,
                                  approved: 1,
                                  pending: 0,
                                  pendingNames: [],
                                }
                              : reviewers,
                        },
                        state: "open",
                        threadIds: ["thr_a"],
                        title: "Work",
                        updatedAt: new Date().toISOString(),
                        url,
                      },
                    ],
                    unavailableThreadIds: [],
                  },
                  threads: [
                    {
                      archive: "archived",
                      execution: "idle",
                      presetName: "Worker",
                      threadId: "thr_a",
                      title: "Archived worker",
                    },
                  ],
                },
              },
            };
          },
        },
      },
    );
    await act(async () => {});
    expect(latest?.pullRequests.items[0]?.details).toBe("available");
    expect(
      slot.getByRole("link", { name: /Open GitHub PR/u }).textContent?.includes("Ready to merge"),
    ).toBe(mode === "ready");
    // Exactly one hour is still usable; RPC now pending.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(calls).toBe(2);
    expect(latest?.pullRequests.items[0]?.details).toBe("available");
    expect(slot.getByRole("link", { name: /Open GitHub PR/u }).textContent).toContain(
      mode === "ready" ? "Ready to merge" : "Checks failing",
    );
    if (mode === "ready") {
      vi.setSystemTime(Date.now() + 1);
      fireEvent.click(slot.getByRole("button", { name: "Rerender summary" }));
      expect(readinessAtCommit).toBe("Open GitHub PR acme/bb #42, Open");
    } else {
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(slot.getByRole("button", { name: /PR details/u }).textContent).toContain(
        "Details stale",
      );
    }
    expect(calls).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(calls).toBe(2);
    expect(latest?.pullRequests.items[0]?.details).toBe("stale");
    expect(slot.getByRole("link", { name: /Open GitHub PR/u }).textContent).not.toContain(
      "Ready to merge",
    );
    expect(slot.getByRole("button", { name: /PR details/u }).textContent).toContain(
      "Details stale",
    );
    expect(slot.getByRole("link", { name: /Open GitHub PR/u }).textContent).not.toContain(
      "Checks failing",
    );
    await act(() =>
      Promise.try(() => {
        reject(new Error("offline"));
      }),
    );
    expect(latest?.pullRequests.items[0]).toMatchObject({
      details: "stale",
      rich: { refreshedAt: "2026-10-02T11:01:00Z" },
      state: "unknown",
    });
    expect(slot.getByRole("link", { name: /Open GitHub PR/u }).textContent).not.toContain(
      "Ready to merge",
    );
    slot.lifecycle.unmount();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("retires both readiness claims when a second row expires during the shared timer callback", () => {
  vi.useFakeTimers();
  const observedAt = new Date("2026-10-02T11:00:00Z").getTime();
  const firstExpiry = observedAt + 60 * 60_000 + 1;
  vi.setSystemTime(firstExpiry - 1);
  const status = (number: number, refreshedAt: number): TaskWorkStatus => ({
    availability: "available",
    observedAt: new Date(refreshedAt).toISOString(),
    pullRequests: {
      availability: "available",
      items: [
        {
          details: "available",
          number,
          rich: {
            checks: { ...counts, failed: 0, failedNames: [], running: 0 },
            conditions: [],
            readiness: "ready",
            refreshedAt: new Date(refreshedAt).toISOString(),
            reviewers: { ...reviewers, approved: 1, pending: 0, pendingNames: [] },
          },
          state: "open",
          threadIds: [],
          title: `Work ${number}`,
          updatedAt: new Date(refreshedAt).toISOString(),
          url: `https://github.com/acme/bb/pull/${number}`,
        },
      ],
      unavailableThreadIds: [],
    },
    threads: [],
  });
  const first = status(42, observedAt);
  const second = status(43, observedAt + 1);
  const slot = renderSlot(
    {
      component: () => (
        <>
          <PrSummary taskKey="A-1" meta={first} />
          <PrSummary taskKey="A-2" meta={second} />
        </>
      ),
    },
    {},
  );
  const linkNames = () =>
    slot
      .getAllByRole("link", { name: /Open GitHub PR/u })
      .map((link) => link.getAttribute("aria-label"));
  expect(linkNames()).toEqual([
    "Open GitHub PR acme/bb #42, Open, Ready to merge",
    "Open GitHub PR acme/bb #43, Open, Ready to merge",
  ]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(firstExpiry + 1);
  clock
    .mockReturnValueOnce(firstExpiry)
    .mockReturnValueOnce(firstExpiry)
    .mockReturnValueOnce(firstExpiry);
  try {
    act(() => vi.advanceTimersByTime(2));
    expect(linkNames()).toEqual([
      "Open GitHub PR acme/bb #42, Open",
      "Open GitHub PR acme/bb #43, Open",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    clock.mockRestore();
    slot.lifecycle.unmount();
  }
});

it("shares optional detection and settled metadata successes, absence and failures across the actual 501-row sequential refresh, then authoritatively re-reads", async () => {
  let phase = 0;
  const plugins = vi.fn(() =>
    Promise.resolve({
      plugins: [{ enabled: true, id: "github-insight", status: "running" }],
    }),
  );
  const get = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          archivedAt: 1,
          environmentId: "env_shared",
          id: threadId,
        }),
      input,
    ),
  );
  const getPluginMetadata = vi.fn((input: { threadId: string }) =>
    Promise.try(({ threadId }: { threadId: string }) => {
      if (threadId === "thr_error" && phase === 0) {
        throw new Error("offline");
      }
      if (threadId === "thr_none") {
        return {};
      }
      return {
        prSummary: {
          blockers: ["checks_failed", "review_required"],
          checks: counts,
          error: null,
          mergeQueue: null,
          pr: { number: 42, state: phase === 0 ? "open" : "merged", url },
          reviewers,
          updatedAt: new Date().toISOString(),
          version: 1,
        },
      };
    }, input),
  );
  const pullRequest = vi.fn(() =>
    Promise.try(() => ({
      outcome: "available",
      pullRequest: {
        number: 42,
        state: phase === 0 ? "open" : "merged",
        title: "Work",
        updatedAt: new Date().toISOString(),
        url,
      },
    })),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      plugins: { callRpc: mockPrStatusRpc(pullRequest), list: plugins },
      threads: { get, getPluginMetadata },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Rich",
    prefix: "RCH",
  });
  // Seed in one commit so disk-sync latency does not dominate this refresh test.
  const tasks = store.transaction(() => {
    const created = Array.from({ length: 501 }, (_, i) => ({
      ...store.tasks.createTask({
        projectId: project.id,
        status: "in_review",
        title: `Task ${i}`,
      }),
      labelIds: [],
    }));
    for (const task of created) {
      for (const threadId of ["thr_shared", "thr_error", "thr_none"]) {
        store.tasks.upsertTaskThread({
          liveStatus: "completed",
          presetName: "Worker",
          taskId: task.id,
          threadId,
          title: threadId,
        });
      }
    }
    return created;
  });
  registerTasksApi(bb, store);
  let latest: Map<string, TaskWorkStatus> | undefined;
  const Probe = () => {
    const { data } = useTaskListMeta(tasks, "all");
    useLayoutEffect(() => {
      latest = data;
    }, [data]);
    const handleRefresh = useTasksRefresh().refresh;
    return (
      <button type="button" onClick={handleRefresh}>
        Refresh
      </button>
    );
  };
  const slot = renderSlot(
    {
      component: () => (
        <TasksRefreshProvider>
          <Probe />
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
  await waitFor(() => expect(latest?.size).toBe(501));
  expect(plugins).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(3);
  expect(pullRequest).toHaveBeenCalledTimes(1);
  expect(getPluginMetadata).toHaveBeenCalledTimes(3);
  for (const task of tasks) {
    expect(latest?.get(task.id)?.pullRequests.items).toEqual([
      expect.objectContaining({
        details: "incomplete",
        detailsReason: "metadata_error",
        state: "open",
        threadIds: expect.arrayContaining(["thr_shared", "thr_error", "thr_none"]),
      }),
    ]);
  }
  phase = 1;
  fireEvent.click(slot.getByText("Refresh"));
  await waitFor(() =>
    expect(
      latest?.get((tasks[500] ?? missingValue("Expected tasks[500]")).id)?.pullRequests.items[0],
    ).toMatchObject({
      details: "available",
      state: "merged",
    }),
  );
  expect(plugins).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(6);
  expect(pullRequest).toHaveBeenCalledTimes(2);
  expect(getPluginMetadata).toHaveBeenCalledTimes(6);
  expect(harness.realtimeSignals).toEqual([]);
  expect(store.tasks.getTask((tasks[500] ?? missingValue("Expected tasks[500]")).id)?.status).toBe(
    "in_review",
  );
});
