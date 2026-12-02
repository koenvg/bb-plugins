import { describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { createQuotaHostEntry } from "./host.js";
import type { QuotaSnapshot } from "../quota/quota.js";
import type { HostHistory } from "../history/history-host.js";

const unexpected = (): Promise<never> => Promise.reject(new Error("Unrelated host operation"));

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

describe("Codex Quota host entry", () => {
  it("answers a validated RPC without exposing host data", async () => {
    const harness = experimental_createHostEntryHarness(hostEntry);
    expect(await harness.experimental_call("ping", null)).toEqual({ reachable: true });
    await harness.experimental_dispose();
  });

  it("checks the active account on a cached return without another quota GET", async () => {
    const now = Date.UTC(2026, 3, 23, 12);
    let account = "account-a";
    let calls = 0;
    const entry = createQuotaHostEntry({
      auth: fixtureReply(() => ({ identity: account, status: "ok", token: "secret" })),
      now: () => now,
      read: fixtureReply(() => {
        const remainingPercent = (calls += 1) === 1 ? 42 : 65;
        return {
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: remainingPercent,
            bindingWindowId: "primary_window",
            general: [{ id: "primary_window", name: "Primary", remainingPercent, resetAt: null }],
            observedAt: new Date(now).toISOString(),
            plan: null,
          },
          status: "ok",
        };
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);
    const response = await harness.experimental_call("quota", {});
    expect(response.snapshot?.bindingRemainingPercent).toBe(42);
    const response2 = await harness.experimental_call("quota", {});
    expect(response2.snapshot?.bindingRemainingPercent).toBe(42);
    expect(calls).toBe(1);
    account = "account-b";
    const response3 = await harness.experimental_call("quota", {});
    expect(response3.snapshot?.bindingRemainingPercent).toBe(65);
    expect(calls).toBe(2);
    await harness.experimental_dispose();
  });
  it("rechecks account identity after a delayed quota response and never returns the old account", async () => {
    const observedAt = Date.UTC(2026, 3, 23, 12);
    const snapshot: QuotaSnapshot = {
      additional: [],
      bankedResets: 0,
      bindingRemainingPercent: 42,
      bindingWindowId: "primary_window",
      general: [{ id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null }],
      observedAt: new Date(observedAt).toISOString(),
      plan: null,
    };
    let active = "account-a";
    let resolveRead!: (result: { status: "ok"; snapshot: QuotaSnapshot }) => void;
    const read = new Promise<{ status: "ok"; snapshot: QuotaSnapshot }>((resolve) => {
      resolveRead = resolve;
    });
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const entry = createQuotaHostEntry({
      auth: fixtureReply(() => ({ identity: active, status: "ok", token: "secret" })),
      now: () => observedAt,
      read: async () => {
        started();
        return read;
      },
    });
    const harness = experimental_createHostEntryHarness(entry);
    const pending = harness.experimental_call("quota", {});
    await readStarted;
    active = "account-b";
    resolveRead({ snapshot, status: "ok" });
    expect(await pending).toEqual({
      reason: "identity-changed",
      snapshot: null,
      state: "unavailable",
    });
    expect(JSON.stringify(await pending)).not.toContain("secret");
    await harness.experimental_dispose();
  });

  it("discards a cancelled host read before publishing it to the host cache", async () => {
    const observedAt = Date.UTC(2026, 3, 23, 12);
    const snapshot: QuotaSnapshot = {
      additional: [],
      bankedResets: null,
      bindingRemainingPercent: 42,
      bindingWindowId: "primary_window",
      general: [{ id: "primary_window", name: "Primary", remainingPercent: 42, resetAt: null }],
      observedAt: new Date(observedAt).toISOString(),
      plan: null,
    };
    let finish!: () => void;
    let started!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const entry = createQuotaHostEntry({
      auth: () => Promise.resolve({ identity: "account-a", status: "ok", token: "secret" }),
      now: () => observedAt,
      read: async () => {
        if ((calls += 1) === 1) {
          started();
          await delayed;
        }
        return { snapshot, status: "ok" };
      },
    });
    const harness = experimental_createHostEntryHarness(entry);
    const controller = new AbortController();
    const pending = harness.experimental_call("quota", {}, { signal: controller.signal });
    await entered;
    controller.abort();
    finish();
    expect(await pending).toEqual({
      reason: "selection-changed",
      snapshot: null,
      state: "unavailable",
    });
    const response = await harness.experimental_call("quota", {});
    expect(response.state).toBe("fresh");
    expect(calls).toBe(2);
    await harness.experimental_dispose();
  });
  it("starts a worker reload with an empty cache, and does not publish an uncheckable identity", async () => {
    const observedAt = Date.UTC(2026, 3, 23, 12);
    let calls = 0;
    let checkable = true;
    const entry = createQuotaHostEntry({
      auth: fixtureReply(() =>
        checkable
          ? { identity: "account-a", status: "ok", token: "secret" }
          : { status: "auth-unavailable" },
      ),
      now: () => observedAt,
      read: fixtureReply(() => {
        calls += 1;
        return {
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: 25,
            bindingWindowId: "primary_window",
            general: [
              { id: "primary_window", name: "Primary", remainingPercent: 25, resetAt: null },
            ],
            observedAt: new Date(observedAt).toISOString(),
            plan: null,
          },
          status: "ok" as const,
        };
      }),
    });
    const first = experimental_createHostEntryHarness(entry);
    const response = await first.experimental_call("quota", {});
    expect(response.state).toBe("fresh");
    const response2 = await first.experimental_call("quota", {});
    expect(response2.state).toBe("fresh");
    expect(calls).toBe(1);
    checkable = false;
    expect(await first.experimental_call("quota", {})).toEqual({
      reason: "auth-unavailable",
      snapshot: null,
      state: "unavailable",
    });
    await first.experimental_dispose();
    const second = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: () => Promise.resolve({ identity: "account-a", status: "ok", token: "secret" }),
        now: () => observedAt,
        read: fixtureReply(() => {
          calls += 1;
          return { snapshot: null, status: "network" as const };
        }),
      }),
    );
    expect(await second.experimental_call("quota", {})).toEqual({
      reason: "network",
      snapshot: null,
      state: "unavailable",
    });
    expect(calls).toBe(2);
    await second.experimental_dispose();
  });
  it("adapts narrow maintenance to host-owned paths and lifecycle without account access", async () => {
    let captured: { dataDir: string; signal: AbortSignal } | undefined;
    const history: HostHistory = {
      control: unexpected,
      controlImport: unexpected,
      dispose() {},
      read: unexpected,
      repairExisting: fixtureReply((context) => {
        captured = context;
        return { hostWork: "not-started", kind: "unavailable", reason: "canceled" };
      }),
      report: unexpected,
    };
    const h = experimental_createHostEntryHarness(
      createQuotaHostEntry({ auth: unexpected, history, read: unexpected }),
      {
        experimental_paths: { dataDir: "/owned-fixture/data", tempDir: "/owned-fixture/temp" },
      },
    );
    expect(
      await h.experimental_call("collectorMaintenance", { operation: "repair-existing" }),
    ).toEqual({ hostWork: "not-started", kind: "unavailable", reason: "canceled" });
    expect(captured?.dataDir).toBe("/owned-fixture/data");
    expect(captured?.signal.aborted).toBe(false);
    await h.experimental_dispose();
    expect(captured?.signal.aborted).toBe(true);
  });

  it("includes concurrent Antigravity readings on accountObservationV2 while keeping legacy accountObservation Codex-only", async () => {
    const now = Date.UTC(2026, 9, 15, 14, 30, 0);
    let antigravityCalls = 0;
    const entry = createQuotaHostEntry({
      antigravityRead: async () => {
        antigravityCalls += 1;
        return {
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: 94,
            bindingWindowId: "primary_window",
            general: [
              { id: "primary_window", name: "5 hours", remainingPercent: 94, resetAt: null },
            ],
            observedAt: new Date(now).toISOString(),
            plan: null,
          },
          status: "ok",
        };
      },
      auth: async () => ({ identity: "account-a", status: "ok", token: "secret" }),
      now: () => now,
      read: async () => ({
        snapshot: {
          additional: [],
          bankedResets: 0,
          bindingRemainingPercent: 60,
          bindingWindowId: "primary_window",
          general: [{ id: "primary_window", name: "5 hours", remainingPercent: 60, resetAt: null }],
          observedAt: new Date(now).toISOString(),
          plan: "pro",
        },
        status: "ok",
      }),
    });
    const harness = experimental_createHostEntryHarness(entry);
    try {
      const request = { challenge: "c".repeat(64), includeActivity: false, refresh: false };
      const legacy = await harness.experimental_call("accountObservation", request);
      expect(legacy.quota.snapshot?.bindingRemainingPercent).toBe(60);
      expect("antigravity" in legacy).toBe(false);
      expect(antigravityCalls).toBe(0);

      const v2 = await harness.experimental_call("accountObservationV2", request);
      expect(v2.quota.snapshot?.bindingRemainingPercent).toBe(60);
      expect(v2.antigravity?.snapshot?.bindingRemainingPercent).toBe(94);
      expect(antigravityCalls).toBe(1);
    } finally {
      await harness.experimental_dispose();
    }
  });
});
