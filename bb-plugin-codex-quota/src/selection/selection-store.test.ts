import { describe, expect, it } from "vitest";
import { QuotaSelectionStore } from "./selection-store.js";
import type { QuotaApi } from "./selection-store.js";
import type { QuotaStatus } from "../quota/contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const observedAt = new Date(Date.now() - 1000).toISOString();
const view: QuotaStatus = {
  reason: "ok",
  snapshot: {
    additional: [],
    bankedResets: 2,
    bindingRemainingPercent: 30,
    bindingWindowId: "primary_window",
    general: [{ id: "primary_window", name: "Primary", remainingPercent: 30, resetAt: null }],
    observedAt,
    plan: null,
  },
  state: "fresh",
};
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

describe("shared badge/dashboard selection", () => {
  it("coalesces simultaneous refresh and never publishes a late result after a host change", async () => {
    const store = new QuotaSelectionStore();
    const pending = deferred<QuotaStatus>();
    let reads = 0;
    const api: QuotaApi = {
      read: ({ hostId }) =>
        Promise.try(() => {
          reads += 1;
          return hostId === "host_a" ? pending.promise : view;
        }),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    await store.connect(api);
    const badge = store.refresh(api);
    const dashboard = store.refresh(api);
    expect(reads).toBe(1);
    await store.selectHost(api, "host_b");
    expect(store.getSnapshot().selection.hostId).toBe("host_b");
    expect(store.getSnapshot().view.state).toBe("fresh");
    pending.resolve(view);
    await Promise.all([badge, dashboard]);
    expect(store.getSnapshot().selection.hostId).toBe("host_b");
    expect(reads).toBe(2);
  });
  it("keeps a valid observation fresh while synchronizing the unchanged selection", async () => {
    const store = new QuotaSelectionStore();
    let reads = 0;
    const api: QuotaApi = {
      read: () =>
        Promise.try(() => {
          reads += 1;
          return view;
        }),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    expect(store.getSnapshot().ready).toBe(false);
    await store.connect(api);
    await store.refresh(api);
    expect(store.getSnapshot().view.state).toBe("fresh");
    const returning = store.connect(api);
    expect(store.getSnapshot().view.state).toBe("fresh");
    expect(store.getSnapshot().loading).toBe(false);
    await returning;
    await store.refresh(api);
    // The host cache can answer the second RPC without another quota GET.
    expect(reads).toBe(2);
    expect(store.getSnapshot().view.state).toBe("fresh");
  });
  it("discards the retained percentage when a host read reports an account switch", async () => {
    const store = new QuotaSelectionStore();
    const switched = deferred<QuotaStatus>();
    let reads = 0;
    const api: QuotaApi = {
      read: () => Promise.try(() => ((reads += 1) === 1 ? view : switched.promise)),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    await store.connect(api);
    await store.refresh(api);
    const returning = store.connect(api);
    expect(store.getSnapshot().view.state).toBe("fresh");
    await returning;
    const recheck = store.refresh(api);
    expect(store.getSnapshot().loading).toBe(true);
    switched.resolve({ reason: "identity-changed", snapshot: null, state: "unavailable" });
    await recheck;
    expect(store.getSnapshot().view).toEqual({
      reason: "identity-changed",
      snapshot: null,
      state: "unavailable",
    });
  });
  it("keeps a prior observation stale when selection sync temporarily fails", async () => {
    const store = new QuotaSelectionStore();
    let unavailable = false;
    const api: QuotaApi = {
      read: () => Promise.try(() => view),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () =>
        Promise.try(() => {
          if (unavailable) {
            throw new Error("disconnected");
          }
          return { generation: 1, hostId: "host_a" };
        }),
    };
    await store.connect(api);
    await store.refresh(api);
    unavailable = true;
    await store.connect(api);
    expect(store.getSnapshot().view).toMatchObject({
      reason: "host-offline",
      snapshot: view.snapshot,
      state: "stale",
    });
    expect(store.getSnapshot().ready).toBe(true);
  });

  it("publishes minute ticks for fresh and stale snapshots without fetching", async () => {
    const start = Date.UTC(2026, 8, 27, 12);
    const store = new QuotaSelectionStore(() => start);
    const snapshot = {
      ...requireFixtureValue(view.snapshot),
      observedAt: new Date(start).toISOString(),
    };
    let reads = 0;
    const api: QuotaApi = {
      read: () =>
        Promise.try(() => {
          reads += 1;
          return { reason: "ok", snapshot, state: "fresh" };
        }),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    await store.connect(api);
    await store.refresh(api);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => (notifications += 1) - 1);
    const initial = store.getSnapshot();
    store.tick(start + 1000);
    expect(store.getSnapshot()).toBe(initial);
    store.tick(start + 60_000);
    expect(store.getSnapshot().now).toBe(start + 60_000);
    expect(store.getSnapshot().view.state).toBe("fresh");
    expect(notifications).toBe(1);
    const minuteState = store.getSnapshot();
    store.tick(start + 60_001);
    expect(store.getSnapshot()).toBe(minuteState);
    store.tick(start + 300_000);
    expect(store.getSnapshot().view.state).toBe("stale");
    store.tick(start + 360_000);
    expect(store.getSnapshot().now).toBe(start + 360_000);
    expect(store.getSnapshot().view.snapshot).toBe(snapshot);
    expect(store.getSnapshot().view.snapshot?.observedAt).toBe(new Date(start).toISOString());
    expect(notifications).toBe(3);
    store.tick(start + 86_400_000);
    expect(store.getSnapshot().view.snapshot).toBeNull();
    const expired = store.getSnapshot();
    store.tick(start + 86_460_000);
    expect(store.getSnapshot()).toBe(expired);
    expect(reads).toBe(1);
    unsubscribe();
  });

  it("labels a mounted view stale at five minutes and removes it at 24 hours without a refresh error", async () => {
    const store = new QuotaSelectionStore(() => 1_000_000);
    const snapshot = {
      ...requireFixtureValue(view.snapshot),
      observedAt: new Date(1_000_000).toISOString(),
    };
    const api: QuotaApi = {
      read: () => Promise.try(() => ({ reason: "ok", snapshot, state: "fresh" })),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    await store.connect(api);
    await store.refresh(api);
    store.tick(1_000_000 + 299_999);
    expect(store.getSnapshot().view.state).toBe("fresh");
    store.tick(1_000_000 + 300_000);
    expect(store.getSnapshot().view.state).toBe("stale");
    store.tick(1_000_000 + 86_400_000);
    expect(store.getSnapshot().view).toEqual({
      reason: "expired",
      snapshot: null,
      state: "unavailable",
    });
  });
  it("keeps a prior percentage stale when a refresh RPC fails", async () => {
    let now = Date.now();
    const store = new QuotaSelectionStore(() => now);
    let fail = false;
    const api: QuotaApi = {
      read: () =>
        Promise.try(() => {
          if (fail) {
            throw new Error("transport failure");
          }
          return view;
        }),
      selectHost: ({ hostId }) => Promise.try(() => ({ generation: 2, hostId })),
      selection: () => Promise.try(() => ({ generation: 1, hostId: "host_a" })),
    };
    await store.connect(api);
    await store.refresh(api);
    now += 1000;
    fail = true;
    await store.refresh(api, true);
    expect(store.getSnapshot().view).toMatchObject({
      reason: "host-offline",
      snapshot: view.snapshot,
      state: "stale",
    });
  });

  it("tracks quota-owner lifetimes independently from passive subscriptions", () => {
    const store = new QuotaSelectionStore();
    const changes: boolean[] = [];
    const unsubscribe = store.subscribe(() => changes.push(store.getSnapshot().hasActiveOwner));
    expect(store.getSnapshot().hasActiveOwner).toBe(false);
    const releasePage = store.retainOwner();
    const releaseBadge = store.retainOwner();
    expect(store.getSnapshot().hasActiveOwner).toBe(true);
    releasePage();
    releasePage();
    expect(store.getSnapshot().hasActiveOwner).toBe(true);
    releaseBadge();
    releaseBadge();
    expect(store.getSnapshot().hasActiveOwner).toBe(false);
    const releaseReturningPage = store.retainOwner();
    releaseReturningPage();
    expect(changes).toEqual([true, false, true, false]);
    unsubscribe();
  });
});
