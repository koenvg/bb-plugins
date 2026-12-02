import { describe, expect, it, vi } from "vitest";
import { ActivityRequestState } from "./activity-request-state.js";
import { normalizeActivity } from "./activity.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const time = Date.UTC(2026, 3, 23, 12);
const snapshot = requireFixtureValue(normalizeActivity({ stats: { lifetime_tokens: 12 } }, time));
const fresh = { reason: "ok" as const, snapshot, state: "fresh" as const };
describe("activity-only browser request state", () => {
  it("coalesces requests and recalculates expiry without network", async () => {
    let now = time;
    const read = vi.fn(() => Promise.resolve(fresh));
    const store = new ActivityRequestState(read, () => now);
    store.open({ generation: 1, hostId: "a" });
    await Promise.all([store.refresh(), store.refresh(true)]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().view.state).toBe("fresh");
    now += 300_000;
    store.tick();
    expect(store.getSnapshot().view.state).toBe("stale");
    now = time + 86_400_000;
    store.tick();
    expect(store.getSnapshot().view.snapshot).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    store.close();
  });
  it("discards unconfirmed stale data on transport failure", async () => {
    let now = time;
    let fail = false;
    const store = new ActivityRequestState(
      fixtureReply(() => {
        if (fail) {
          throw new Error("private");
        }
        return fresh;
      }),
      () => now,
    );
    store.open({ generation: 1, hostId: "a" });
    await store.refresh();
    now += 300_000;
    fail = true;
    await store.refresh();
    expect(store.getSnapshot().view.snapshot).toBeNull();
    store.close();
  });
  it("rejects late host/generation output and cancels pending work on close", async () => {
    let finish!: (value: typeof fresh) => void;
    const read = vi.fn((_input: unknown, _signal: AbortSignal) => {
      const gate = Promise.withResolvers<typeof fresh>();
      finish = gate.resolve;
      return gate.promise;
    });
    const store = new ActivityRequestState(read, () => time);
    store.open({ generation: 1, hostId: "a" });
    const pending = store.refresh();
    await Promise.resolve();
    store.open({ generation: 2, hostId: "b" });
    finish(fresh);
    await pending;
    expect(store.getSnapshot().view.snapshot).toBeNull();
    const next = store.refresh();
    store.close();
    await next;
    expect(store.getSnapshot().view.snapshot).toBeNull();
    expect(read.mock.calls[0][1].aborted).toBe(true);
  });
  it("limits manual retries and rejects raw/unsupported output", async () => {
    let now = time;
    const read = vi.fn(fixtureReply(() => ({ ...fresh, raw: "private" })));
    const store = new ActivityRequestState(read, () => now);
    store.open({ generation: 1, hostId: "a" });
    await store.refresh(true);
    await store.refresh(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().view.reason).toBe("unsupported");
    now += 30_000;
    await store.refresh(true);
    expect(read).toHaveBeenCalledTimes(2);
    store.close();
  });
  it.each([false, true])(
    "does not dispatch a cancelled queued read, reopened=%s",
    async (reopen) => {
      const read = vi.fn(
        (_input: { hostId: string; generation: number; refresh: boolean }, _signal: AbortSignal) =>
          Promise.resolve(fresh),
      );
      const store = new ActivityRequestState(read, () => time);
      store.open({ generation: 1, hostId: "a" });
      const cancelled = store.refresh();
      store.close();
      if (reopen) {
        store.open({ generation: 2, hostId: "b" });
      }
      await cancelled;
      expect(read).not.toHaveBeenCalled();
      expect(store.getSnapshot().view.snapshot).toBeNull();
      if (reopen) {
        await store.refresh();
        expect(read).toHaveBeenCalledTimes(1);
        expect(read.mock.calls[0][0]).toEqual({ generation: 2, hostId: "b", refresh: false });
      }
      store.close();
    },
  );
});
