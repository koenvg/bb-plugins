import { describe, expect, it } from "vitest";
import { QuotaCache } from "./quota-cache.js";
import type { QuotaSnapshot } from "./quota.js";

const start = Date.UTC(2026, 3, 23, 12);
const snapshot = (time = start): QuotaSnapshot => ({
  additional: [],
  bankedResets: null,
  bindingRemainingPercent: 25,
  bindingWindowId: "primary_window",
  general: [{ id: "primary_window", name: "Primary", remainingPercent: 25, resetAt: null }],
  observedAt: new Date(time).toISOString(),
  plan: "plus",
});
const success = (time = start) => ({ snapshot: snapshot(time), status: "ok" as const });

const delayed = function delayed<T>() {
  let resolvePending!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePending = resolve;
  });
  return { promise, resolve: resolvePending };
};

describe("host-owned account cache", () => {
  it("coalesces simultaneous forced reads and discards a delayed old-account response", async () => {
    let now = start;
    const cache = new QuotaCache(() => now);
    const first = delayed<ReturnType<typeof success>>();
    let calls = 0;
    let active = "account-a";
    const loadA = () => {
      calls += 1;
      return first.promise;
    };
    const a1 = cache.read("account-a", loadA, () => Promise.resolve(active), true);
    const a2 = cache.read("account-a", loadA, () => Promise.resolve(active), true);
    expect(calls).toBe(1);
    active = "account-b";
    now += 10;
    const b = await cache.read(
      "account-b",
      () => Promise.resolve(success(start + 10)),
      () => Promise.resolve(active),
    );
    expect(b.state).toBe("fresh");
    first.resolve(success());
    const old1 = await a1;
    const old2 = await a2;
    expect(old1.state).toBe("unavailable");
    expect(old2.snapshot).toBeNull();
    const again = await cache.read(
      "account-b",
      () => Promise.reject(new Error("should be cached")),
      () => Promise.resolve(active),
    );
    expect(again.snapshot?.observedAt).toBe(new Date(start + 10).toISOString());
    expect(JSON.stringify([old1, old2, b, again])).not.toContain("account-b");
  });

  it("discards success when result-time account identity cannot be rechecked", async () => {
    const cache = new QuotaCache(() => start);
    expect(
      await cache.read(
        "account-a",
        () => Promise.resolve(success()),
        () => Promise.resolve(null),
      ),
    ).toEqual({
      reason: "identity-unavailable",
      snapshot: null,
      state: "unavailable",
    });
  });

  it("transitions at five minutes without a failed refresh and expires after 24 hours", async () => {
    let now = start;
    const cache = new QuotaCache(() => now);
    const storedValue = await cache.read(
      "a",
      () => Promise.resolve(success()),
      () => Promise.resolve("a"),
    );
    expect(storedValue.state).toBe("fresh");
    now += 299_999;
    expect(cache.peek("a").state).toBe("fresh");
    now += 1;
    expect(cache.peek("a")).toMatchObject({ reason: "aged", snapshot: snapshot(), state: "stale" });
    now = start + 86_400_000;
    expect(cache.peek("a")).toEqual({ reason: "expired", snapshot: null, state: "unavailable" });
  });

  it("retains an original observation as stale on refresh failure, then loses it on reload", async () => {
    let now = start;
    const cache = new QuotaCache(() => now);
    await cache.read(
      "a",
      () => Promise.resolve(success()),
      () => Promise.resolve("a"),
    );
    now += 300_001;
    const stale = await cache.read(
      "a",
      () => Promise.resolve({ snapshot: null, status: "network" as const }),
      () => Promise.resolve("a"),
    );
    expect(stale).toEqual({ reason: "network", snapshot: snapshot(), state: "stale" });
    expect(new QuotaCache(() => now).peek("a")).toEqual({
      reason: "unavailable",
      snapshot: null,
      state: "unavailable",
    });
  });
  it("keeps a fresh snapshot explicitly stale after a failed forced refresh", async () => {
    let now = start;
    const cache = new QuotaCache(() => now);
    await cache.read(
      "a",
      () => Promise.resolve(success()),
      () => Promise.resolve("a"),
    );
    now += 31_000;
    const failed = await cache.read(
      "a",
      () => Promise.resolve({ snapshot: null, status: "network" as const }),
      () => Promise.resolve("a"),
      true,
    );
    expect(failed).toEqual({ reason: "network", snapshot: snapshot(), state: "stale" });
    expect(cache.peek("a")).toEqual(failed);
  });
  it("does not publish a snapshot if its request is cancelled during the read", async () => {
    const cache = new QuotaCache(() => start);
    const inFlight = delayed<ReturnType<typeof success>>();
    const controller = new AbortController();
    const pending = cache.read(
      "a",
      () => inFlight.promise,
      () => Promise.resolve("a"),
      false,
      controller.signal,
    );
    controller.abort();
    inFlight.resolve(success());
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    expect(cache.peek("a").snapshot).toBeNull();
  });
  it("honors explicit refresh after a bounded minimum interval even while a snapshot is fresh", async () => {
    let now = start;
    const cache = new QuotaCache(() => now);
    let calls = 0;
    const load = () => {
      calls += 1;
      return Promise.resolve(success(now));
    };
    await cache.read("a", load, () => Promise.resolve("a"));
    now += 10_000;
    await cache.read("a", load, () => Promise.resolve("a"), true);
    expect(calls).toBe(1);
    now += 20_000;
    await cache.read("a", load, () => Promise.resolve("a"), true);
    expect(calls).toBe(2);
    expect(cache.peek("a").snapshot?.observedAt).toBe(new Date(now).toISOString());
  });
});
