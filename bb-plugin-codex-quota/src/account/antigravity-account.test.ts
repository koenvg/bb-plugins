import { describe, expect, it, vi } from "vitest";
import type { QuotaSnapshot } from "../quota/quota.js";
import type { QuotaRead } from "../quota/quota-cache.js";
import { createAntigravityAccount } from "./antigravity-account.js";

const start = Date.UTC(2026, 9, 15, 14, 30, 0);
const snapshot = (time = start, remaining = 92): QuotaSnapshot => ({
  additional: [],
  bankedResets: null,
  bindingRemainingPercent: remaining,
  bindingWindowId: "primary_window",
  general: [
    {
      id: "primary_window",
      name: "5 hours",
      remainingPercent: remaining,
      resetAt: new Date(time + 3_600_000).toISOString(),
    },
  ],
  observedAt: new Date(time).toISOString(),
  plan: null,
});

describe("Antigravity host account", () => {
  it("caches fresh reads, falls back to stale on transient failure, and honors explicit refresh after cooldown", async () => {
    let now = start;
    let mode: QuotaRead = { snapshot: snapshot(start, 92), status: "ok" };
    const read = vi.fn(() => Promise.resolve(mode));
    const account = createAntigravityAccount({ now: () => now, read });
    const { signal } = new AbortController();

    try {
      const first = await account.quota(false, signal);
      expect(first).toEqual({ reason: "ok", snapshot: snapshot(start, 92), state: "fresh" });
      expect(await account.quota(false, signal)).toEqual(first);
      expect(read).toHaveBeenCalledTimes(1);

      now += 31_000;
      mode = { snapshot: null, status: "service" };
      expect(await account.quota(true, signal)).toEqual({
        reason: "service",
        snapshot: snapshot(start, 92),
        state: "stale",
      });
      expect(read).toHaveBeenCalledTimes(2);

      now += 31_000;
      mode = { snapshot: snapshot(now, 85), status: "ok" };
      expect(await account.quota(true, signal)).toEqual({
        reason: "ok",
        snapshot: snapshot(now, 85),
        state: "fresh",
      });
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      account.dispose();
    }
  });

  it("preserves runtime-unavailable and clears stale state on auth-required across retry cooldown", async () => {
    let now = start;
    let mode: QuotaRead = { snapshot: null, status: "runtime-unavailable" };
    const read = vi.fn(() => Promise.resolve(mode));
    const account = createAntigravityAccount({ now: () => now, read });
    const { signal } = new AbortController();

    try {
      expect(await account.quota(false, signal)).toEqual({
        reason: "runtime-unavailable",
        snapshot: null,
        state: "unavailable",
      });
      now += 5000;
      expect(await account.quota(false, signal)).toEqual({
        reason: "runtime-unavailable",
        snapshot: null,
        state: "unavailable",
      });
      expect(read).toHaveBeenCalledTimes(1);

      now += 30_000;
      mode = { snapshot: snapshot(now, 70), status: "ok" };
      const recovered = await account.quota(false, signal);
      expect(recovered.state).toBe("fresh");

      now += 31_000;
      mode = { snapshot: null, status: "auth-required" };
      expect(await account.quota(true, signal)).toEqual({
        reason: "auth-required",
        snapshot: null,
        state: "unavailable",
      });
      now += 5000;
      expect(await account.quota(false, signal)).toEqual({
        reason: "auth-required",
        snapshot: null,
        state: "unavailable",
      });
    } finally {
      account.dispose();
    }
  });

  it("settles immediately on disposal or request abort even when the CLI read ignores abort", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<undefined>();
    const { promise: started, resolve: entered } = Promise.withResolvers<undefined>();
    const account = createAntigravityAccount({
      now: () => start,
      read: async () => {
        entered(undefined);
        await held;
        return { snapshot: snapshot(), status: "ok" };
      },
    });
    const controller = new AbortController();
    const pending = account.quota(false, controller.signal);
    await started;
    controller.abort();
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });

    const pendingDispose = account.quota(false, new AbortController().signal);
    account.dispose();
    expect(await pendingDispose).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    release(undefined);
  });
});
