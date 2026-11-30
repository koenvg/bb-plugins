// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Task } from "../shared/contract.js";
import { makeTask, rpcInput } from "../test-fixtures.js";
import { useTasksQuery, useTasksQueryWithRefresh } from "./data.js";
import { TasksRefreshProvider, useTasksRefresh, useTasksRefreshSource } from "./refresh.js";

interface Frame {
  taskKey: string;
  resultKey: string | null;
  isLoading: boolean;
  error: string | null;
}
interface ProbeProps {
  taskKey: string;
  onFrame: (frame: Frame) => void;
}

const Probe = ({ taskKey, onFrame }: ProbeProps) => {
  const query = useTasksQuery(
    async (rpc) => {
      const result = await rpc.call("getTaskByKey", { taskKey });
      return result.task;
    },
    ["tasks:changed"],
    [taskKey],
  );
  const refresh = useTasksRefresh();
  const frame: Frame = {
    error: query.error,
    isLoading: query.isLoading,
    resultKey: query.data?.key ?? null,
    taskKey,
  };
  // Capture what a caller sees before passive fetching effects can correct it.
  useLayoutEffect(() => {
    onFrame(frame);
  });
  const handleRefresh = query.refresh;
  const handleRefreshRefresh = refresh.refresh;
  return (
    <>
      <output aria-label="Query">{JSON.stringify(frame)}</output>
      <button type="button" onClick={handleRefresh}>
        Retry query
      </button>
      <button type="button" onClick={handleRefreshRefresh}>
        Refresh tasks
      </button>
    </>
  );
};
const Root = (props: ProbeProps) => {
  return (
    <TasksRefreshProvider>
      <Probe {...props} />
    </TasksRefreshProvider>
  );
};
const deferred = function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, reject, resolve };
};
const first = makeTask();
const second = makeTask({ key: "TSK-2", number: 2 });
interface Response {
  task: Task | null;
}
const setup = function setup(load: (key: string) => Response | Promise<Response>) {
  const frames: Frame[] = [];
  const onFrame = (frame: Frame) => frames.push(frame);
  const slot = renderSlot(
    { component: Root },
    { onFrame, taskKey: first.key },
    { rpc: { getTaskByKey: (raw) => load(rpcInput(raw).taskKey as string) } },
  );
  return {
    change(key: string) {
      slot.lifecycle.rerender(<Root taskKey={key} onFrame={onFrame} />);
    },
    current: () =>
      JSON.parse(
        slot.getByLabelText("Query").textContent ?? missingValue("Expected a non-null value"),
      ) as Frame,
    frames,
    slot,
  };
};
afterEach(cleanup);

describe("Tasks query identity", () => {
  it("keeps retained results loading from the first render with changed inputs", async () => {
    const pending = deferred<Response>();
    const probe = setup((key) => (key === first.key ? { task: first } : pending.promise));
    await waitFor(() => expect(probe.current().isLoading).toBe(false));

    probe.change(second.key);
    expect(probe.current()).toEqual({
      error: null,
      isLoading: true,
      resultKey: first.key,
      taskKey: second.key,
    });
    expect(probe.frames.filter((frame) => frame.taskKey === second.key)).not.toContainEqual(
      expect.objectContaining({ isLoading: false }),
    );

    await act(() => Promise.try(() => pending.resolve({ task: second })));
    expect(probe.current()).toEqual({
      error: null,
      isLoading: false,
      resultKey: second.key,
      taskKey: second.key,
    });
  });

  it("does not report an earlier input's error while new inputs load", async () => {
    const pending = deferred<Response>();
    const probe = setup((key) =>
      key === first.key ? Promise.reject(new Error("First request failed")) : pending.promise,
    );
    await waitFor(() => expect(probe.current().error).toBe("First request failed"));

    probe.change(second.key);
    expect(probe.frames.filter((frame) => frame.taskKey === second.key)).not.toContainEqual(
      expect.objectContaining({ error: "First request failed" }),
    );
    expect(probe.current()).toEqual({
      error: null,
      isLoading: true,
      resultKey: null,
      taskKey: second.key,
    });

    await act(() => Promise.try(() => pending.reject(new Error("Second request failed"))));
    expect(probe.current()).toEqual({
      error: "Second request failed",
      isLoading: false,
      resultKey: null,
      taskKey: second.key,
    });
  });

  it.each([false, true])(
    "retains data only for matching inputs after a failed request, changed inputs=%s",
    async (changed) => {
      let response: Response | Promise<Response> = { task: first };
      const probe = setup(() => response);
      await waitFor(() => expect(probe.current().isLoading).toBe(false));
      const pending = deferred<Response>();
      response = pending.promise;
      if (changed) {
        probe.change(second.key);
      } else {
        await probe.slot.behavior.emitRealtime("tasks:changed", {});
      }
      expect(probe.current().isLoading).toBe(true);
      expect(probe.current().resultKey).toBe(first.key);

      await act(() => Promise.try(() => pending.reject(new Error("Request failed"))));
      expect(probe.current()).toEqual({
        error: "Request failed",
        isLoading: false,
        resultKey: changed ? null : first.key,
        taskKey: changed ? second.key : first.key,
      });

      response = { task: changed ? second : first };
      fireEvent.click(probe.slot.getByRole("button", { name: "Retry query" }));
      await waitFor(() =>
        expect(probe.current()).toEqual({
          error: null,
          isLoading: false,
          resultKey: changed ? second.key : first.key,
          taskKey: changed ? second.key : first.key,
        }),
      );
    },
  );

  it.each(["success", "failure"] as const)(
    "ignores a late %s for previous inputs",
    async (outcome) => {
      const pending = deferred<Response>();
      const probe = setup((key) => (key === first.key ? pending.promise : { task: second }));
      probe.change(second.key);
      await waitFor(() => expect(probe.current().isLoading).toBe(false));

      await act(() =>
        Promise.try(() => {
          if (outcome === "success") {
            pending.resolve({ task: first });
          } else {
            pending.reject(new Error("Old request failed"));
          }
        }),
      );
      expect(probe.current()).toEqual({
        error: null,
        isLoading: false,
        resultKey: second.key,
        taskKey: second.key,
      });
    },
  );

  it("keeps results loading from the first render of a manual refresh", async () => {
    let response: Response | Promise<Response> = { task: first };
    const probe = setup(() => response);
    await waitFor(() => expect(probe.current().isLoading).toBe(false));
    probe.frames.length = 0;
    const pending = deferred<Response>();
    response = pending.promise;

    fireEvent.click(probe.slot.getByRole("button", { name: "Refresh tasks" }));
    expect(probe.frames).not.toContainEqual(expect.objectContaining({ isLoading: false }));
    expect(probe.current().resultKey).toBe(first.key);
    await act(() => Promise.try(() => pending.resolve({ task: null })));
    expect(probe.current()).toEqual({
      error: null,
      isLoading: false,
      resultKey: null,
      taskKey: first.key,
    });
  });
});

const StandaloneProbe = () => {
  const refresh = useTasksRefreshSource();
  const query = useTasksQueryWithRefresh(
    refresh,
    async (rpc) => {
      const result = await rpc.call("getTaskByKey", { taskKey: first.key });
      return result.task;
    },
    ["tasks:changed"],
  );
  const handleRefresh = refresh.refresh;
  return (
    <>
      <output aria-label="Standalone query">
        {JSON.stringify({
          error: query.error,
          key: query.data?.key ?? null,
          loading: query.isLoading,
        })}
      </output>
      <button type="button" onClick={handleRefresh} disabled={refresh.isRefreshing}>
        Refresh standalone
      </button>
    </>
  );
};

const MissingProvider = () => {
  useTasksRefresh();
  return null;
};

describe("Tasks query without a context provider", () => {
  it("shares generation accounting and retains accepted data on read failure", async () => {
    let response: Response | Promise<Response> = { task: first };
    const slot = renderSlot(
      { component: StandaloneProbe },
      {},
      { rpc: { getTaskByKey: () => response } },
    );
    const current = () =>
      JSON.parse(
        slot.getByLabelText("Standalone query").textContent ??
          missingValue("Expected a non-null value"),
      );
    await waitFor(() => expect(current()).toEqual({ error: null, key: first.key, loading: false }));
    const pending = deferred<Response>();
    response = pending.promise;
    fireEvent.click(slot.getByRole("button", { name: "Refresh standalone" }));
    expect(current()).toEqual({ error: null, key: first.key, loading: true });
    expect(slot.getByRole("button").hasAttribute("disabled")).toBe(true);
    await act(() => Promise.try(() => pending.reject(new Error("offline"))));
    expect(current()).toEqual({ error: "offline", key: first.key, loading: false });
    expect(slot.getByRole("button").hasAttribute("disabled")).toBe(false);
    response = { task: second };
    await slot.behavior.emitRealtime("tasks:changed", {});
    await waitFor(() =>
      expect(current()).toEqual({ error: null, key: second.key, loading: false }),
    );
  });

  it("keeps the strict provider guard on the context adapter", () => {
    expect(() => renderSlot({ component: MissingProvider }, {})).toThrow(
      "useTasksRefresh must be used within TasksRefreshProvider",
    );
  });
});
