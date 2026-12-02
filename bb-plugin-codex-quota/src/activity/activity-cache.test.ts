import { describe, expect, it } from "vitest";
import { ActivityCache } from "./activity-cache.js";
import { normalizeActivity } from "./activity.js";
import type { ActivityRead } from "./activity-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const time = Date.UTC(2026, 3, 23, 12);
const snapshot = requireFixtureValue(normalizeActivity({ stats: { lifetime_tokens: 12 } }, time));
const ok = (): Promise<ActivityRead> => Promise.resolve({ snapshot, status: "ok" });
const same = () => Promise.resolve("a");
const deferred = function deferred<T>() {
  let resolvePending!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePending = resolve;
  });
  return { promise, resolve: resolvePending };
};
describe("independent host-private activity cache", () => {
  it("ages and expires on clock alone, retaining the original observation", async () => {
    let now = time;
    const cache = new ActivityCache(() => now);
    const storedValue = await cache.read("a", ok, same);
    expect(storedValue.state).toBe("fresh");
    now += 300_000;
    expect(cache.peek("a").state).toBe("stale");
    const storedValue2 = await cache.read(
      "a",
      () => Promise.resolve({ snapshot: null, status: "service" }),
      same,
    );
    expect(storedValue2.snapshot?.observedAt).toBe(snapshot.observedAt);
    expect(cache.peek("a").reason).toBe("service");
    now = time + 86_400_000;
    expect(cache.peek("a")).toEqual({ reason: "expired", snapshot: null, state: "unavailable" });
  });
  it("coalesces forced reads, throttles failures, and rechecks every cached/coalesced return", async () => {
    let now = time;
    let calls = 0;
    let checks = 0;
    const cache = new ActivityCache(() => now);
    const delayed = deferred<ActivityRead>();
    const load = async () => {
      calls += 1;
      return delayed.promise;
    };
    const recheck = () => {
      checks += 1;
      return Promise.resolve("a");
    };
    const first = cache.read("a", load, recheck, true);
    const second = cache.read("a", load, recheck, true);
    delayed.resolve({ snapshot, status: "ok" });
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(checks).toBeGreaterThanOrEqual(2);
    await cache.read("a", load, recheck, true);
    expect(calls).toBe(1);
    now += 30_000;
    await cache.read(
      "a",
      () => {
        calls += 1;
        return Promise.resolve({ snapshot: null, status: "network" });
      },
      recheck,
      true,
    );
    expect(calls).toBe(2);
    expect(cache.peek("a").state).toBe("stale");
    await cache.read("a", load, recheck, true);
    expect(calls).toBe(2);
  });
  it.each(["b", null])("discards results and cache when identity becomes %s", async (identity) => {
    const cache = new ActivityCache(() => time);
    const storedValue = await cache.read("a", ok, () => Promise.resolve(identity));
    expect(storedValue.snapshot).toBeNull();
    expect(cache.peek("a").snapshot).toBeNull();
  });
  it("clears a fresh cache if the cached-return recheck fails", async () => {
    const cache = new ActivityCache(() => time);
    await cache.read("a", ok, same);
    const storedValue = await cache.read("a", ok, () => Promise.reject(new Error("private")));
    expect(storedValue.reason).toBe("identity-unavailable");
    expect(cache.peek("a").snapshot).toBeNull();
  });
  it("does not publish an old account request after a new account request", async () => {
    let now = time;
    const cache = new ActivityCache(() => now);
    const held = deferred<ActivityRead>();
    const first = cache.read("a", () => held.promise, same);
    now += 30_000;
    await cache.read("b", ok, () => Promise.resolve("b"));
    held.resolve({ snapshot, status: "ok" });
    const result = await first;
    expect(result.snapshot).toBeNull();
    expect(cache.peek("b").snapshot).toEqual(snapshot);
  });
  it("cancels each waiting caller and disposes pending work without caching", async () => {
    const cache = new ActivityCache(() => time);
    const held = deferred<ActivityRead>();
    const first = cache.read("a", () => held.promise, same);
    const controller = new AbortController();
    const second = cache.read("a", ok, same, true, controller.signal);
    controller.abort();
    const result = await second;
    expect(result.reason).toBe("selection-changed");
    cache.dispose();
    const result2 = await first;
    expect(result2.snapshot).toBeNull();
    held.resolve({ snapshot, status: "ok" });
    const storedValue = await cache.read("a", ok, same);
    expect(storedValue.snapshot).toBeNull();
  });
  it("disposes a pending cached-return identity check immediately", async () => {
    const cache = new ActivityCache(() => time);
    await cache.read("a", ok, same);
    const held = deferred<string | null>();
    const pending = cache.read("a", ok, () => held.promise);
    cache.dispose();
    const result = await pending;
    expect(result.snapshot).toBeNull();
    held.resolve("a");
  });
});
