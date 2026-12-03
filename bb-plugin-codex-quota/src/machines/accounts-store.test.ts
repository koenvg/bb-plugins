import { describe, expect, it, vi } from "vitest";
import { MachineAccountsStore, mergeMachineAccounts } from "./accounts-store.js";
import { accountsFixture, machineFixture, quotaFixture } from "./machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { emptyActivity } from "../activity/activity-contract.js";
import type { MachineAccounts } from "./machines-contract.js";

const antigravityAccount = (machineId: string, now: number, remaining = 91) => ({
  activity: emptyActivity("unsupported"),
  identity: "local" as const,
  key: `antigravity-${machineId}`,
  machines: [machineId],
  provider: "antigravity" as const,
  quota: {
    ...quotaFixture(now, remaining),
    snapshot: { ...quotaFixture(now, remaining).snapshot, bankedResets: null, plan: null },
  },
});

describe("account refresh ownership", () => {
  it("returns refresh ownership to a remaining pane when the newest pane closes", async () => {
    const store = new MachineAccountsStore();
    const first = vi.fn(() => resolveSyncFixture(() => accountsFixture()));
    const second = vi.fn(() => resolveSyncFixture(() => accountsFixture()));
    const stopFirst = store.start(first);
    await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    const stopSecond = store.start(second);
    stopSecond();
    await store.refresh(true);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).not.toHaveBeenCalled();
    stopFirst();
  });
  it("clears observations on disposal and ignores a late result from the old owner", async () => {
    const store = new MachineAccountsStore();
    let resolvePending!: (value: unknown) => void;
    const stop = store.start(() => {
      const { promise, resolve } = Promise.withResolvers<unknown>();
      resolvePending = resolve;
      return promise;
    });
    await vi.waitFor(() => expect(resolvePending).toBeTypeOf("function"));
    stop();
    const stopNew = store.start(() => resolveSyncFixture(() => accountsFixture()));
    await vi.waitFor(() => expect(store.getSnapshot().data?.accounts).toHaveLength(1));
    const old = accountsFixture(Date.now(), true);
    resolvePending(old);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().data?.accounts).toHaveLength(1);
    stopNew();
    expect(store.getSnapshot().data).toBeNull();
  });

  it("publishes Codex immediately while Antigravity is pending, then interleaves Antigravity upon arrival", async () => {
    const now = Date.now();
    const store = new MachineAccountsStore();
    const pendingAntigravity = Promise.withResolvers<MachineAccounts>();
    const codexData = accountsFixture(now, true);
    const stop = store.start(
      () => Promise.resolve(codexData),
      () => pendingAntigravity.promise,
    );
    try {
      await vi.waitFor(() => expect(store.getSnapshot().data?.accounts).toHaveLength(2));
      expect(store.getSnapshot().codexLoading).toBe(false);
      expect(store.getSnapshot().loading).toBe(true);
      expect(store.getSnapshot().data?.accounts.map((account) => account.provider)).toEqual([
        "codex",
        "codex",
      ]);

      pendingAntigravity.resolve({
        accounts: [antigravityAccount("host_one", now, 88)],
        machines: codexData.machines,
        truncated: false,
      });
      await vi.waitFor(() => expect(store.getSnapshot().loading).toBe(false));
      expect(store.getSnapshot().codexLoading).toBe(false);
      expect(
        store
          .getSnapshot()
          .data?.accounts.map((account) => `${account.provider}:${account.machines.join(",")}`),
      ).toEqual(["codex:host_one", "antigravity:host_one", "codex:host_two"]);
    } finally {
      stop();
    }
  });

  it("isolates provider failures so one feed failing does not stale or drop the other", async () => {
    const now = Date.now();
    const store = new MachineAccountsStore();
    let codexFails = false;
    let antigravityFails = false;
    const codexData = accountsFixture(now);
    const antigravityData: MachineAccounts = {
      accounts: [antigravityAccount("host_one", now, 91)],
      machines: codexData.machines,
      truncated: false,
    };
    const stop = store.start(
      () => (codexFails ? Promise.reject(new Error("codex down")) : Promise.resolve(codexData)),
      () =>
        antigravityFails
          ? Promise.reject(new Error("antigravity down"))
          : Promise.resolve(antigravityData),
    );
    try {
      await vi.waitFor(() => expect(store.getSnapshot().data?.accounts).toHaveLength(2));
      expect(store.getSnapshot().failed).toBe(false);

      antigravityFails = true;
      await store.refresh(true);
      expect(store.getSnapshot().failed).toBe(true);
      expect(
        store.getSnapshot().data?.accounts.map(({ provider, quota }) => ({
          provider,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([
        { provider: "codex", reason: "ok", state: "fresh" },
        { provider: "antigravity", reason: "network", state: "stale" },
      ]);

      antigravityFails = false;
      codexFails = true;
      await store.refresh(true);
      expect(store.getSnapshot().failed).toBe(true);
      expect(
        store.getSnapshot().data?.accounts.map(({ provider, quota }) => ({
          provider,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([
        { provider: "codex", reason: "network", state: "stale" },
        { provider: "antigravity", reason: "ok", state: "fresh" },
      ]);
    } finally {
      stop();
    }
  });

  it("prunes a removed machine's older Antigravity row when a fresher Codex refresh unenrolls it", async () => {
    const now = Date.now();
    const store = new MachineAccountsStore();
    const twoMachines = accountsFixture(now, true);
    const oneMachine: MachineAccounts = {
      accounts: [twoMachines.accounts[0]],
      machines: [machineFixture("host_one")],
      truncated: false,
    };
    let codexPayload: MachineAccounts = twoMachines;
    const antigravityPayload: MachineAccounts = {
      accounts: [antigravityAccount("host_one", now, 91), antigravityAccount("host_two", now, 77)],
      machines: twoMachines.machines,
      truncated: false,
    };
    const pendingSecondAntigravity = Promise.withResolvers<MachineAccounts>();
    let antigravityCalls = 0;
    const stop = store.start(
      () => Promise.resolve(codexPayload),
      () => {
        antigravityCalls += 1;
        return antigravityCalls === 1
          ? Promise.resolve(antigravityPayload)
          : pendingSecondAntigravity.promise;
      },
    );
    try {
      await vi.waitFor(() => expect(store.getSnapshot().data?.accounts).toHaveLength(4));
      codexPayload = oneMachine;
      void store.refresh(true);
      await vi.waitFor(() =>
        expect(store.getSnapshot().data?.machines.map((machine) => machine.id)).toEqual([
          "host_one",
        ]),
      );
      expect(
        store
          .getSnapshot()
          .data?.accounts.map((account) => `${account.provider}:${account.machines.join(",")}`),
      ).toEqual(["codex:host_one", "antigravity:host_one"]);
    } finally {
      stop();
    }

    const mergedTruncated = mergeMachineAccounts(
      { data: { ...oneMachine, truncated: true }, updatedSeq: 2 },
      { data: antigravityPayload, updatedSeq: 1 },
    );
    expect(mergedTruncated?.machines.map((machine) => machine.id)).toEqual(["host_one"]);
    expect(mergedTruncated?.accounts.map((account) => account.key)).toEqual([
      oneMachine.accounts[0].key,
      "antigravity-host_one",
    ]);
    expect(mergedTruncated?.truncated).toBe(true);
  });

  it("disables Antigravity polling without marking failed or leaking timers on unknown_method", async () => {
    vi.useFakeTimers();
    try {
      const store = new MachineAccountsStore();
      const codex = vi.fn(() => Promise.resolve(accountsFixture()));
      const antigravity = vi.fn(() =>
        Promise.reject(Object.assign(new Error("missing method"), { code: "unknown_method" })),
      );
      const stop = store.start(codex, antigravity);
      await vi.advanceTimersByTimeAsync(0);
      expect(codex).toHaveBeenCalledTimes(1);
      expect(antigravity).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot().failed).toBe(false);
      expect(store.getSnapshot().loading).toBe(false);
      expect(store.getSnapshot().data?.accounts).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(codex).toHaveBeenCalledTimes(2);
      expect(antigravity).toHaveBeenCalledTimes(1);

      await store.refresh(true);
      expect(codex).toHaveBeenCalledTimes(3);
      expect(antigravity).toHaveBeenCalledTimes(1);

      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
