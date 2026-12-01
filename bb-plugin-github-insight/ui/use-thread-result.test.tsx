// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { useThreadResult } from "./use-thread-result";
import type { LoadMode } from "./use-thread-result";

afterEach(cleanup);
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

describe("thread result refresh ownership", () => {
  it("reconciles a realtime reload after refresh without cancelling its result", async () => {
    const pending = deferred<{ head: string }>();
    let current = { head: "a" };
    const fetch = vi.fn((_id: string, mode: LoadMode) =>
      Promise.try(() => (mode === "refresh" ? pending.promise : current)),
    );
    const hook = renderHook(() => useThreadResult("a", fetch));
    await waitFor(() => expect(hook.result.current.result).toEqual(current));
    let refresh!: ReturnType<typeof hook.result.current.refresh>;
    act(() => {
      refresh = hook.result.current.refresh();
    });
    current = { head: "b" };
    act(() => {
      hook.result.current.reload();
      hook.result.current.reload();
    });
    await act(async () => {
      pending.resolve(current);
      await refresh;
    });
    expect(await refresh).toEqual(current);
    expect(hook.result.current.result).toEqual(current);
    expect(fetch.mock.calls.map(([, mode]) => mode)).toEqual(["load", "refresh", "load"]);
    expect(hook.result.current.refreshing).toBe(false);
  });

  it("loads a realtime update delivered as a refresh settles", async () => {
    const pending = deferred<{ head: string }>();
    let current = { head: "initial" };
    const fetch = vi.fn((_id: string, mode: LoadMode) =>
      mode === "refresh" ? pending.promise : Promise.resolve(current),
    );
    const eventDelivered = deferred<void>();
    const hook = renderHook(() => {
      const thread = useThreadResult("a", fetch);
      useLayoutEffect(() => {
        if (
          !thread.result ||
          !("head" in thread.result) ||
          thread.result.head !== "manual snapshot"
        ) {
          return;
        }
        queueMicrotask(() => {
          current = { head: "later event" };
          thread.reload();
          eventDelivered.resolve();
        });
      }, [thread.result, thread.reload]);
      return thread;
    });
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "initial" }));

    let refresh!: ReturnType<typeof hook.result.current.refresh>;
    act(() => {
      refresh = hook.result.current.refresh();
    });
    pending.resolve({ head: "manual snapshot" });
    await eventDelivered.promise;
    await refresh;
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "later event" }));
    expect(fetch.mock.calls.map(([, mode]) => mode)).toEqual(["load", "refresh", "load"]);
  });

  it("uses newer cache data when another update follows the refresh snapshot", async () => {
    const pending = deferred<{ head: string }>();
    let current = { head: "a" };
    const fetch = vi.fn((_id: string, mode: LoadMode) =>
      Promise.try(() => (mode === "refresh" ? pending.promise : current)),
    );
    const hook = renderHook(() => useThreadResult("a", fetch));
    await waitFor(() => expect(hook.result.current.result).toEqual(current));
    let refresh!: ReturnType<typeof hook.result.current.refresh>;
    act(() => {
      refresh = hook.result.current.refresh();
    });
    current = { head: "c" };
    act(() => hook.result.current.reload());
    await act(async () => {
      pending.resolve({ head: "b" });
      await refresh;
    });
    expect(await refresh).toEqual({ head: "c" });
    expect(hook.result.current.result).toEqual({ head: "c" });
  });

  it("does not return an obsolete refresh after a thread switch", async () => {
    const pending = deferred<{ head: string }>();
    const fetch = vi.fn((id: string, mode: LoadMode) =>
      Promise.try(() => (mode === "refresh" ? pending.promise : { head: id })),
    );
    const hook = renderHook(({ id }) => useThreadResult(id, fetch), { initialProps: { id: "a" } });
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "a" }));
    let refresh!: ReturnType<typeof hook.result.current.refresh>;
    act(() => {
      refresh = hook.result.current.refresh();
    });
    hook.rerender({ id: "b" });
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "b" }));
    await act(async () => {
      pending.resolve({ head: "old" });
      await refresh;
    });
    expect(await refresh).toBeNull();
    expect(hook.result.current.result).toEqual({ head: "b" });
    hook.rerender({ id: "a" });
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "a" }));
    expect(hook.result.current.refreshing).toBe(false);
  });
});

const snapshot = (id: string) => (id === "a" ? { head: "old" } : null);

describe("thread result snapshot", () => {
  it("shows the snapshot at once and replaces it when the load ends", async () => {
    const pending = deferred<{ head: string }>();
    const fetch = vi.fn(() => Promise.try(() => pending.promise));
    const hook = renderHook(() => useThreadResult("a", fetch, snapshot));

    expect(hook.result.current.result).toEqual({ head: "old" });
    expect(hook.result.current.revalidating).toBe(true);

    await act(() => Promise.try(() => pending.resolve({ head: "new" })));

    expect(hook.result.current.result).toEqual({ head: "new" });
    expect(hook.result.current.revalidating).toBe(false);
  });

  it("is not revalidating without a snapshot", () => {
    const hook = renderHook(() =>
      useThreadResult("a", () => Promise.withResolvers<never>().promise),
    );

    expect(hook.result.current.result).toBeNull();
    expect(hook.result.current.revalidating).toBe(false);
  });

  it("shows the snapshot of the new thread, never the result of the old one", async () => {
    const fetch = vi.fn((id: string) =>
      Promise.try(() =>
        id === "a" ? { head: "a" } : Promise.withResolvers<{ head: string }>().promise,
      ),
    );
    const snapshots: Record<string, { head: string }> = { c: { head: "c-old" } };
    const snapshot = (id: string) => snapshots[id] ?? null;
    const hook = renderHook(({ id }) => useThreadResult(id, fetch, snapshot), {
      initialProps: { id: "a" },
    });
    await waitFor(() => expect(hook.result.current.result).toEqual({ head: "a" }));

    hook.rerender({ id: "b" });
    expect(hook.result.current.result).toBeNull();

    hook.rerender({ id: "c" });
    expect(hook.result.current.result).toEqual({ head: "c-old" });
  });
});
