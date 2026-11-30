// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TasksRefreshProvider, useTasksRefresh } from "../../shell/refresh.js";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import type { TaskWorkStatus } from "../../shared/contract.js";
import { useTaskListMeta } from "./work-status-data.js";

const A = "01HZZZZZZZZZZZZZZZZZZZZZT1";
const B = "01HZZZZZZZZZZZZZZZZZZZZZT2";
const C = "01HZZZZZZZZZZZZZZZZZZZZZT3";
const status = (execution: "idle" | "working" | "failed" = "working"): TaskWorkStatus => ({
  availability: "available",
  observedAt: "2026-10-02T00:00:00Z",
  pullRequests: { availability: "available", items: [], unavailableThreadIds: [] },
  threads: [
    {
      archive: "unarchived",
      execution,
      presetName: "Worker",
      threadId: "thr_worker",
      title: "Worker",
    },
  ],
});
const result = (ids: string[], execution: "idle" | "working" | "failed" = "working") => ({
  byTaskId: Object.fromEntries(ids.map((id) => [id, status(execution)])),
});
type Result = ReturnType<typeof result>;
const deferred = function deferred() {
  const { promise, resolve, reject } = Promise.withResolvers<Result>();
  return { promise, reject, resolve };
};

const fixture = function fixture(
  ids: string[],
  handler: (input: Record<string, unknown>) => Result | Promise<Result>,
) {
  let latest!: ReturnType<typeof useTaskListMeta>;
  let sharedRefresh!: () => void;
  const history: ReturnType<typeof useTaskListMeta>[] = [];
  const Probe = ({ ids: receivedIds, scope }: { ids: string[]; scope: string }) => {
    const query = useTaskListMeta(
      receivedIds.map((id) => makeTask({ id })),
      scope,
    );
    const refreshAll = useTasksRefresh().refresh;
    useLayoutEffect(() => {
      latest = query;
      sharedRefresh = refreshAll;
      history.push(query);
    });
    const handleRefresh = query.refresh;
    return (
      <button type="button" onClick={handleRefresh}>
        Refresh work
      </button>
    );
  };
  const Root = (props: { ids: string[]; scope: string }) => (
    <TasksRefreshProvider>{createElement(Probe, props)}</TasksRefreshProvider>
  );
  const calls: Record<string, unknown>[] = [];
  const slot = renderSlot(
    { component: Root },
    { ids, scope: "all" },
    {
      rpc: {
        listTaskWorkStatus: (raw) => {
          const input = rpcInput(raw);
          calls.push(input);
          return handler(input);
        },
      },
    },
  );
  return {
    calls,
    history,
    get latest() {
      return latest;
    },
    rerender: (receivedIds: string[], scope = "all") =>
      slot.lifecycle.rerender(<Root ids={receivedIds} scope={scope} />),
    sharedRefresh: () => sharedRefresh(),
    slot,
  };
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("retains survivors immediately on shrink, reads only additions, and refetches evicted rows on reentry", async () => {
  let pending: ReturnType<typeof deferred> | undefined;
  const f = fixture([A, B], (input) => pending?.promise ?? result(input.taskIds as string[]));
  await waitFor(() => expect(f.latest.data?.size).toBe(2));
  const survivor = (f.latest.data ?? missingValue("Expected f.latest.data")).get(B);
  const start = f.history.length;
  f.rerender([B]);
  expect(f.calls).toEqual([{ taskIds: [A, B] }]);
  expect(f.latest.data?.get(B)).toBe(survivor);
  expect(f.latest.isLoading).toBe(false);
  pending = deferred();
  f.rerender([B, C]);
  expect(f.calls).toEqual([{ taskIds: [A, B] }, { taskIds: [C] }]);
  expect(f.latest.data?.get(B)).toBe(survivor);
  expect(f.latest.isLoading).toBe(true);
  await act(() =>
    Promise.try(() => (pending ?? missingValue("Expected pending")).resolve(result([C], "idle"))),
  );
  expect(f.latest.data?.get(C)?.threads[0]?.execution).toBe("idle");
  f.rerender([B]);
  pending = undefined;
  f.rerender([B, C]);
  await waitFor(() => expect(f.latest.isLoading).toBe(false));
  expect(f.calls).toEqual([{ taskIds: [A, B] }, { taskIds: [C] }, { taskIds: [C] }]);
  expect(f.latest.data?.get(C)?.threads[0]?.execution).toBe("working");
  expect(f.history.slice(start).every((snapshot) => snapshot.data?.get(B) === survivor)).toBe(true);
});

it("does not restart the polling deadline when membership changes", async () => {
  vi.useFakeTimers();
  const f = fixture([A, B], (input) => result(input.taskIds as string[]));
  await act(async () => {});
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  f.rerender([B]);
  expect(f.calls).toEqual([{ taskIds: [A, B] }]);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(f.calls).toEqual([{ taskIds: [A, B] }, { taskIds: [B] }]);
  expect(f.latest.data?.get(B)?.threads[0]?.execution).toBe("working");
});

it.each(["missing", "full"])(
  "keeps a full refresh obligation when membership interrupts a %s pass",
  async (mode) => {
    const pending = deferred();
    const trailing = deferred();
    let count = 0;
    const f = fixture(mode === "missing" ? [A] : [A, B], (input) => {
      count += 1;
      if (count === 2) {
        return pending.promise;
      }
      if (count === 3) {
        return trailing.promise;
      }
      return result(input.taskIds as string[]);
    });
    await waitFor(() => expect(f.latest.isLoading).toBe(false));
    if (mode === "missing") {
      f.rerender([A, B]);
    } else {
      fireEvent.click(f.slot.getByText("Refresh work"));
    }
    if (mode === "missing") {
      await f.slot.behavior.emitRealtime("threads:changed", {});
      await f.slot.behavior.emitRealtime("threads:changed", {});
    }
    f.rerender([A]);
    expect(f.latest.data?.get(A)?.threads[0]?.execution).toBe("working");
    await act(() =>
      Promise.try(() => pending.resolve(result(mode === "missing" ? [B] : [A, B], "failed"))),
    );
    expect(f.calls).toEqual([
      { taskIds: mode === "missing" ? [A] : [A, B] },
      { taskIds: mode === "missing" ? [B] : [A, B] },
      { taskIds: [A] },
    ]);
    expect(f.latest.isLoading).toBe(true);
    expect(f.latest.data?.get(A)?.threads[0]?.execution).toBe("working");
    await act(() => Promise.try(() => trailing.resolve(result([A], "idle"))));
    expect(f.latest.isLoading).toBe(false);
    expect(f.latest.data?.get(A)?.threads[0]?.execution).toBe("idle");
    expect(f.calls).toHaveLength(3);
  },
);

it("rejects obsolete shared-generation responses before React processes the new generation and counts it once", async () => {
  const pending = deferred();
  const trailing = deferred();
  let count = 0;
  const f = fixture([A], () => {
    count += 1;
    return count === 1 ? pending.promise : trailing.promise;
  });
  await waitFor(() => expect(f.calls).toHaveLength(1));
  await act(async () => {
    f.sharedRefresh();
    pending.resolve(result([A], "failed"));
    await Promise.resolve();
  });
  expect(f.calls).toEqual([{ taskIds: [A] }, { taskIds: [A] }]);
  expect(f.latest.isLoading).toBe(true);
  expect(
    f.history.some((snapshot) => snapshot.data?.get(A)?.threads[0]?.execution === "failed"),
  ).toBe(false);
  await act(() => Promise.try(() => trailing.resolve(result([A], "idle"))));
  expect(f.latest.data?.get(A)?.threads[0]?.execution).toBe("idle");
  expect(f.latest.isLoading).toBe(false);
  expect(f.calls).toHaveLength(2);
});

it("keeps an owning row's error across successful additions until that row is refetched or removed", async () => {
  let fail = true;
  const f = fixture([A], (input) => {
    if (fail) {
      throw new Error("offline A");
    }
    return result(input.taskIds as string[]);
  });
  await waitFor(() => expect(f.latest.error).toContain("offline A"));
  expect(f.latest.data?.get(A)?.availability).toBe("unavailable");
  expect(f.latest.isLoading).toBe(false);
  fail = false;
  f.rerender([A, B]);
  await waitFor(() => expect(f.latest.data?.get(B)?.availability).toBe("available"));
  expect(f.latest.error).toContain("offline A");
  expect(f.calls).toEqual([{ taskIds: [A] }, { taskIds: [B] }]);
  fireEvent.click(f.slot.getByText("Refresh work"));
  await waitFor(() => expect(f.latest.error).toBeNull());
  expect(f.latest.data?.get(A)?.availability).toBe("available");
  fail = true;
  fireEvent.click(f.slot.getByText("Refresh work"));
  await waitFor(() => expect(f.latest.error).toContain("offline A"));
  fail = false;
  f.rerender([C]);
  await waitFor(() => expect(f.latest.data?.get(C)?.availability).toBe("available"));
  expect(f.latest.error).toBeNull();
  expect([...(f.latest.data ?? missingValue("Expected f.latest.data")).keys()]).toEqual([C]);
});

it("sizes chunk sessions by missing IDs rather than total retained membership", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => `01H${String(i).padStart(23, "0")}`);
  const f = fixture(ids, (input) => result(input.taskIds as string[]));
  await waitFor(() => expect(f.latest.data?.size).toBe(500));
  f.rerender([...ids, C]);
  await waitFor(() => expect(f.latest.data?.size).toBe(501));
  expect(f.calls).toEqual([{ taskIds: [...ids].toSorted() }, { taskIds: [C] }]);
  expect(f.latest.data?.get(C)?.threads[0]?.execution).toBe("working");
});

it("ages rich PR claims during membership churn while a full refresh remains pending", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T12:00:00Z"));
  const known = status();
  known.pullRequests.items.push({
    details: "available",
    number: 42,
    rich: {
      checks: { cancelled: 0, failed: 0, failedNames: [], passed: 1, running: 0, skipped: 0 },
      conditions: [],
      readiness: "ready",
      refreshedAt: "2026-10-02T11:01:00Z",
      reviewers: { approved: 1, changesRequested: 0, pending: 0, pendingNames: [] },
    },
    state: "open",
    threadIds: ["thr_worker"],
    title: "Work",
    updatedAt: "2026-10-02T12:00:00Z",
    url: "https://github.com/acme/bb/pull/42",
  });
  const pending = deferred();
  let calls = 0;
  const f = fixture([A, B], () => {
    calls += 1;
    return calls === 1 ? { byTaskId: { [A]: known, [B]: status() } } : pending.promise;
  });
  await act(async () => {});
  expect(f.latest.data?.get(A)?.pullRequests.items[0]?.details).toBe("available");
  const beforeExpiry = f.latest.data?.get(A);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  f.rerender([A]);
  expect(f.latest.data?.get(A)?.pullRequests.items[0]?.details).toBe("available");
  expect(f.latest.data?.get(A)).toBe(beforeExpiry);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(f.latest.data?.get(A)?.pullRequests.items[0]?.details).toBe("stale");
  await act(() => Promise.try(() => pending.reject(new Error("offline"))));
  expect(f.latest.data?.get(A)?.pullRequests.items[0]).toMatchObject({
    details: "stale",
    state: "unknown",
  });
  expect(f.latest.isLoading).toBe(false);
  expect(f.calls.map((call) => call.taskIds)).toEqual([[A, B], [A, B], [A]]);
});
