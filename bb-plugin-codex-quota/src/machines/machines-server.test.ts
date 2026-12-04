import { setTimeout } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createMachineCoordinator } from "./machines-server.js";
import { accountsSchema, reportsSchema } from "./machines-contract.js";
import { combineReports } from "./combined-report.js";
import { footerAllowance } from "./accounts-store.js";
import {
  accountsFixture,
  memorySummaries,
  machineFixture,
  quotaFixture,
  recordedFixture,
} from "./machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { emptyActivity } from "../activity/activity-contract.js";
import { calendarUnavailable } from "../history/calendar/calendar-contract.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { latestStart, shiftDate } from "../history/calendar/calendar-time.js";
import { preparationUnavailable } from "../history/report-preparation-contract.js";
import { comparisonReasons } from "../history/calendar/calendar-comparison.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { forEachSerial } from "../serial.js";

const now = Date.UTC(2026, 9, 1, 12);
const query: CalendarQuery = {
  group: "workspace",
  includeUncertain: true,
  scope: { kind: "host" },
  startDate: latestStart(now, "UTC"),
  timezone: "UTC",
};
const fixture = function fixture(storage = memorySummaries()) {
  let machines = [machineFixture(), machineFixture("host_two")];
  const observe = vi.fn((_id: string, _input: unknown, _signal: AbortSignal): Promise<unknown> =>
    resolveSyncFixture(() => ({
      activity: emptyActivity("unavailable"),
      proof: "a".repeat(64),
      quota: {
        ...quotaFixture(now),
        snapshot: { ...quotaFixture(now).snapshot, credits: { balance: "25.25", kind: "balance" } },
      },
    })),
  );
  const antigravity = vi.fn((_id: string, _input: { refresh: boolean }, _signal: AbortSignal) =>
    Promise.resolve({ supported: false as const }),
  );
  const report = vi.fn(
    (_id: string, input: CalendarQuery, _signal: AbortSignal): Promise<unknown> =>
      resolveSyncFixture(() => recordedFixture(input, now)),
  );
  const prepare = vi.fn((_id: string, _signal: AbortSignal, _refresh: boolean) =>
    resolveSyncFixture(() => preparationUnavailable("not-configured")),
  );
  const deps = {
    antigravity,
    get: (id: string) => resolveSyncFixture(() => machines.find((row) => row.id === id) ?? null),
    list: () => Promise.resolve(machines),
    now: () => now,
    observe,
    prepare,
    report,
    storage,
  };
  return {
    create: () => createMachineCoordinator(deps),
    deps,
    observe,
    prepare,
    report,
    setMachines: (next: typeof machines) => {
      machines = next;
    },
    storage,
  };
};
describe("footer allowance selection", () => {
  it.each([
    { label: "0%", reason: "network", stalePercent: 0, state: "stale" },
    { label: "38%", reason: "network", stalePercent: 38, state: "stale" },
    { label: "63%", reason: "ok", stalePercent: 80, state: "fresh" },
  ])(
    "includes stale $stalePercent percent in the minimum without claiming fresh coverage",
    ({ stalePercent, label, state, reason }) => {
      const data = accountsFixture(now, true);
      data.accounts[1].quota = {
        ...quotaFixture(now, stalePercent),
        reason: "network",
        state: "stale",
      };
      expect(footerAllowance(data, now)).toMatchObject({
        known: true,
        label,
        view: { reason, state },
      });
    },
  );

  it.each(["fresh", "stale"] as const)("excludes %s snapshots without a binding value", (state) => {
    const data = accountsFixture(now, true);
    data.accounts[1].quota = {
      reason: state === "fresh" ? "ok" : "network",
      snapshot: { ...quotaFixture(now).snapshot, bindingRemainingPercent: null },
      state,
    };
    expect(footerAllowance(data, now)).toMatchObject({ known: true, label: "63%" });
    data.accounts.shift();
    expect(footerAllowance(data, now)).toEqual({
      known: false,
      label: "—",
      providers: [
        {
          provider: "codex",
          remaining: null,
          state: "unavailable",
          view: { reason: "unavailable", snapshot: null, state: "unavailable" },
        },
      ],
      view: { reason: "unavailable", snapshot: null, state: "unavailable" },
    });
  });

  it("uses only current accounts after replacement and removal", () => {
    const data = accountsFixture(now);
    data.accounts[0].quota = { ...quotaFixture(now, 0), reason: "network", state: "stale" };
    expect(footerAllowance(data, now)).toMatchObject({ known: true, label: "0%" });
    data.accounts = accountsFixture(now, true).accounts;
    expect(footerAllowance(data, now)).toMatchObject({ known: false, label: "38%" });
    data.accounts = [];
    expect(footerAllowance(data, now)).toEqual({
      known: false,
      label: "—",
      providers: [],
      view: { reason: "unavailable", snapshot: null, state: "unavailable" },
    });
  });

  it("does not show a retained stale snapshot without an active owner", () => {
    const data = accountsFixture(now);
    data.accounts[0].quota = { ...quotaFixture(now), reason: "network", state: "stale" };
    expect(footerAllowance(data, now, true)).toMatchObject({ known: true, label: "63%" });
    expect(footerAllowance(data, now, false)).toEqual({
      known: false,
      label: "—",
      providers: [],
      view: { reason: "unavailable", snapshot: null, state: "unavailable" },
    });
  });

  it("summarizes distinct providers in PROVIDER_ORDER while keeping overall minimum", () => {
    const data = accountsFixture(now);
    data.accounts.push({
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_one",
      machines: ["host_one"],
      provider: "antigravity",
      quota: quotaFixture(now, 99),
    });
    const summary = footerAllowance(data, now);
    expect(summary).toMatchObject({ known: false, label: "63%" });
    expect(
      summary.providers.map(({ provider, remaining, state }) => ({ provider, remaining, state })),
    ).toEqual([
      { provider: "codex", remaining: 63, state: "fresh" },
      { provider: "antigravity", remaining: 72, state: "fresh" },
    ]);
  });

  it("uses Antigravity weekly window for footer summary, picks lowest weekly across machines, and falls back when weekly is absent", () => {
    const dualWindowQuota = (fiveHour: number, weekly: number) => ({
      reason: "ok" as const,
      snapshot: {
        additional: [],
        bankedResets: null,
        bindingRemainingPercent: Math.min(fiveHour, weekly),
        bindingWindowId: fiveHour <= weekly ? "primary_window" : "secondary_window",
        general: [
          {
            id: "primary_window",
            name: "5 hours",
            remainingPercent: fiveHour,
            resetAt: new Date(now + 7_200_000).toISOString(),
          },
          {
            id: "secondary_window",
            name: "7 days",
            remainingPercent: weekly,
            resetAt: new Date(now + 86_400_000).toISOString(),
          },
        ],
        observedAt: new Date(now).toISOString(),
        plan: null,
      },
      state: "fresh" as const,
    });

    const multiMachine = accountsFixture(now);
    multiMachine.accounts.push(
      {
        activity: emptyActivity("unavailable"),
        identity: "local",
        key: "antigravity-host_one",
        machines: ["host_one"],
        provider: "antigravity",
        quota: dualWindowQuota(10, 98),
      },
      {
        activity: emptyActivity("unavailable"),
        identity: "local",
        key: "antigravity-host_two",
        machines: ["host_two"],
        provider: "antigravity",
        quota: dualWindowQuota(99, 92),
      },
    );
    const multiSummary = footerAllowance(multiMachine, now);
    expect(multiSummary.label).toBe("63%");
    expect(
      multiSummary.providers.map(({ provider, remaining, state }) => ({
        provider,
        remaining,
        state,
      })),
    ).toEqual([
      { provider: "codex", remaining: 63, state: "fresh" },
      { provider: "antigravity", remaining: 92, state: "fresh" },
    ]);

    const antigravityOnly = accountsFixture(now);
    antigravityOnly.accounts = [
      {
        activity: emptyActivity("unavailable"),
        identity: "local",
        key: "antigravity-host_one",
        machines: ["host_one"],
        provider: "antigravity",
        quota: dualWindowQuota(10, 92),
      },
    ];
    const singleProviderSummary = footerAllowance(antigravityOnly, now);
    expect(singleProviderSummary.label).toBe("92%");
    expect(singleProviderSummary.providers[0]?.remaining).toBe(92);
    expect(singleProviderSummary.view.snapshot?.bindingRemainingPercent).toBe(92);
    expect(singleProviderSummary.view.snapshot?.bindingWindowId).toBe("secondary_window");

    const singleWindow = accountsFixture(now);
    singleWindow.accounts = [
      {
        activity: emptyActivity("unavailable"),
        identity: "local",
        key: "antigravity-host_one",
        machines: ["host_one"],
        provider: "antigravity",
        quota: {
          ...dualWindowQuota(95, 92),
          snapshot: {
            ...dualWindowQuota(95, 92).snapshot,
            bindingRemainingPercent: 95,
            bindingWindowId: "primary_window",
            general: [dualWindowQuota(95, 92).snapshot.general[0]],
          },
        },
      },
    ];
    const fallbackSummary = footerAllowance(singleWindow, now);
    expect(fallbackSummary.label).toBe("95%");
    expect(fallbackSummary.providers[0]?.remaining).toBe(95);

    const customSecondWindow = accountsFixture(now);
    customSecondWindow.accounts = [
      {
        activity: emptyActivity("unavailable"),
        identity: "local",
        key: "antigravity-host_one",
        machines: ["host_one"],
        provider: "antigravity",
        quota: {
          reason: "ok",
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: 40,
            bindingWindowId: "primary_window",
            general: [
              {
                id: "primary_window",
                name: "5 hours",
                remainingPercent: 40,
                resetAt: new Date(now + 7_200_000).toISOString(),
              },
              {
                id: "daily_bucket",
                name: "24 hours",
                remainingPercent: 85,
                resetAt: new Date(now + 86_400_000).toISOString(),
              },
            ],
            observedAt: new Date(now).toISOString(),
            plan: null,
          },
          state: "fresh",
        },
      },
    ];
    const customFallbackSummary = footerAllowance(customSecondWindow, now);
    expect(customFallbackSummary.label).toBe("40%");
    expect(customFallbackSummary.providers[0]?.remaining).toBe(40);
    expect(customFallbackSummary.view.snapshot?.bindingWindowId).toBe("primary_window");
  });
});

describe("all-machine public reports", () => {
  it("reads every enrolled machine and adds only recorded history", async () => {
    const f = fixture();
    const service = f.create();
    const accounts = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(accounts.accounts).toHaveLength(1);
    expect(accounts.accounts[0]?.quota.snapshot?.credits).toEqual({
      balance: "25.25",
      kind: "balance",
    });
    expect(accounts.accounts[0]?.machines).toEqual(["host_one", "host_two"]);
    expect(JSON.stringify(accounts)).not.toContain("a".repeat(64));
    expect(footerAllowance(accounts, now).label).toBe("63%");
    const input = reportsSchema.parse(
      await service.reports({ prepare: false, query, refresh: false }),
    );
    const result = combineReports(input, query);
    expect(result?.summary).toMatchObject({ capturedCost: 6, records: 2, totalTokens: 1200 });
    expect(f.report.mock.calls.map((call) => call[0])).toEqual(["host_one", "host_two"]);
    expect(f.prepare).not.toHaveBeenCalled();
    service.dispose();
  });
  it("groups distinct accounts without adding quota percentages or duplicating account-wide activity", async () => {
    const f = fixture();
    f.observe.mockImplementation((id) =>
      resolveSyncFixture(() => ({
        activity: emptyActivity("unavailable"),
        proof: (id === "host_one" ? "a" : "b").repeat(64),
        quota: quotaFixture(now, id === "host_one" ? 63 : 38),
      })),
    );
    const service = f.create();
    const result = await service.accounts({ includeActivity: false, refresh: true });
    expect(result.accounts).toHaveLength(2);
    expect(footerAllowance(result, now)).toMatchObject({ known: false, label: "38%" });
    expect(
      f.observe.mock.calls.every(
        (call) => (call[1] as { includeActivity: boolean }).includeActivity === false,
      ),
    ).toBe(true);
    service.dispose();
  });
  it("retains validated offline history and associations across coordinator restart, without persisting quota", async () => {
    const f = fixture();
    const first = f.create();
    await first.accounts({ includeActivity: false, refresh: false });
    await first.reports({ prepare: false, query, refresh: false });
    first.dispose();
    f.setMachines([
      machineFixture("host_one", "disconnected"),
      machineFixture("host_two", "disconnected"),
    ]);
    const restarted = f.create();
    const data = await restarted.reports({ prepare: false, query, refresh: false });
    expect(data.machines.every((row) => row.cached)).toBe(true);
    expect(combineReports(data, query)?.summary.totalTokens).toBe(1200);
    const accounts = await restarted.accounts({ includeActivity: false, refresh: false });
    expect(accounts.accounts).toHaveLength(1);
    expect(footerAllowance(accounts, now).label).toBe("—");
    expect(f.observe).toHaveBeenCalledTimes(2);
    const entries = await f.storage.list();
    const persisted = await Promise.all(entries.map((key) => f.storage.get(key)));
    expect(JSON.stringify(persisted)).not.toMatch(
      /remainingPercent|access_token|transcript|account-shared/u,
    );
    restarted.dispose();
  });
  it("aligns cached dates after restart rather than shifting old totals into the new range", async () => {
    const f = fixture();
    const first = f.create();
    await first.reports({ prepare: false, query, refresh: false });
    first.dispose();
    f.setMachines([
      machineFixture("host_one", "disconnected"),
      machineFixture("host_two", "disconnected"),
    ]);
    const next = f.create();
    const shifted = { ...query, startDate: shiftDate(query.startDate, -1) };
    const result = requireFixtureValue(
      combineReports(
        await next.reports({ prepare: false, query: shifted, refresh: false }),
        shifted,
      ),
    );
    expect(result.summary.totalTokens).toBe(1200);
    expect(result.days[15]?.totalTokens).toBe(1200);
    expect(result.days[14]?.totalTokens).toBe(0);
    expect(result.days[29]?.coverage.zero).toBe(false);
    expect(result.incomplete).toBe(true);
    const far = { ...query, startDate: shiftDate(query.startDate, 200) };
    expect(
      combineReports(await next.reports({ prepare: false, query: far, refresh: false }), far),
    ).toBeNull();
    next.dispose();
  });
  it("clears old summaries when a machine explicitly reports incompatible history", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    f.report.mockResolvedValue(calendarUnavailable("storage-incompatible"));
    const result = await service.reports({ prepare: false, query, refresh: false });
    expect(result.machines.every((row) => row.report.state === "unavailable" && !row.cached)).toBe(
      true,
    );
    f.setMachines([
      machineFixture("host_one", "disconnected"),
      machineFixture("host_two", "disconnected"),
    ]);
    expect(
      combineReports(await service.reports({ prepare: false, query, refresh: false }), query),
    ).toBeNull();
    service.dispose();
  });
  it("marks absent history as unknown instead of a certified zero or fresh quota", async () => {
    const f = fixture();
    f.setMachines([machineFixture("host_one", "disconnected"), machineFixture("host_two")]);
    const service = f.create();
    const accounts = await service.accounts({ includeActivity: false, refresh: false });
    expect(footerAllowance(accounts, now)).toMatchObject({ known: true, label: "63%" });
    const result = requireFixtureValue(
      combineReports(await service.reports({ prepare: false, query, refresh: false }), query),
    );
    expect(result.summary.totalTokens).toBe(600);
    expect(result.incomplete).toBe(true);
    expect(result.days.every((day) => day.coverage.zero === false)).toBe(true);
    service.dispose();
  });
  it("does not publish results or cached summaries after enrollment removal", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    let resolvePending!: (value: unknown) => void;
    f.report.mockImplementation(() => {
      const gate = Promise.withResolvers<unknown>();
      resolvePending = gate.resolve;
      return gate.promise;
    });
    f.setMachines([machineFixture()]);
    const pending = service.reports({ prepare: false, query, refresh: false });
    await vi.waitFor(() => expect(resolvePending).toBeTypeOf("function"));
    f.setMachines([]);
    resolvePending(recordedFixture(query, now));
    const result = await pending;
    expect(result.machines).toHaveLength(0);
    const result2 = await service.accounts({ includeActivity: false, refresh: false });
    expect(result2.machines).toHaveLength(0);
    const entries = await f.storage.list("machine-summary-v1/");
    expect(entries.length).toBe(0);
    service.dispose();
  });
  it("does not retain credentials or invalid host fields, and signals failed summary persistence", async () => {
    const f = fixture();
    f.observe.mockResolvedValue({
      access_token: "secret-token",
      activity: emptyActivity("unavailable"),
      proof: "a".repeat(64),
      quota: quotaFixture(now),
    });
    const service = f.create();
    const accounts = await service.accounts({ includeActivity: false, refresh: false });
    expect(accounts.accounts).toMatchObject([
      {
        identity: "unknown",
        machines: ["host_one"],
        quota: { reason: "unsupported", snapshot: null, state: "unavailable" },
      },
      {
        identity: "unknown",
        machines: ["host_two"],
        quota: { reason: "unsupported", snapshot: null, state: "unavailable" },
      },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("secret-token");
    f.storage.set = () => Promise.reject(new Error("storage unavailable"));
    const result = await service.reports({ prepare: false, query, refresh: false });
    expect(result.cache).toBe("unavailable");
    expect(combineReports(result, query)?.summary.totalTokens).toBe(1200);
    service.dispose();
  });
  it("rejects unsafe cumulative counts rather than silently losing token precision", () => {
    const input = {
      cache: "saved" as const,
      machines: [machineFixture(), machineFixture("host_two")].map((machine) => ({
        cached: false,
        machine,
        preparation: preparationUnavailable("not-configured"),
        report: recordedFixture(query, now),
      })),
      truncated: false,
    };
    input.machines[0].report.days[14].totalTokens = Number.MAX_SAFE_INTEGER;
    expect(() => combineReports(input, query)).toThrow();
  });

  it("interleaves Antigravity accounts with their host Codex accounts and omits uninstalled machines", async () => {
    const f = fixture();
    const geminiOne = {
      ...quotaFixture(now, 88),
      snapshot: { ...quotaFixture(now, 88).snapshot, bankedResets: null, plan: null },
    };
    const geminiTwo = {
      ...quotaFixture(now, 41),
      snapshot: { ...quotaFixture(now, 41).snapshot, bankedResets: null, plan: null },
    };
    f.observe.mockImplementation((id) =>
      Promise.resolve({
        activity: emptyActivity("unavailable"),
        antigravity:
          id === "host_one"
            ? geminiOne
            : { reason: "runtime-unavailable", snapshot: null, state: "unavailable" },
        proof: (id === "host_one" ? "a" : "b").repeat(64),
        quota: quotaFixture(now, id === "host_one" ? 63 : 38),
      }),
    );
    const service = f.create();
    const first = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(
      first.accounts.map((account) => ({
        key: account.key,
        machines: account.machines,
        provider: account.provider,
        remaining: account.quota.snapshot?.bindingRemainingPercent ?? null,
      })),
    ).toEqual([
      { key: first.accounts[0]?.key, machines: ["host_one"], provider: "codex", remaining: 63 },
      {
        key: "antigravity-host_one",
        machines: ["host_one"],
        provider: "antigravity",
        remaining: 88,
      },
      { key: first.accounts[2]?.key, machines: ["host_two"], provider: "codex", remaining: 38 },
    ]);

    f.observe.mockImplementation((id) =>
      Promise.resolve({
        activity: emptyActivity("unavailable"),
        antigravity: id === "host_one" ? geminiOne : geminiTwo,
        proof: (id === "host_one" ? "a" : "b").repeat(64),
        quota: quotaFixture(now, id === "host_one" ? 63 : 38),
      }),
    );
    const second = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(
      second.accounts.map((account) => `${account.provider}:${account.machines.join(",")}`),
    ).toEqual(["codex:host_one", "antigravity:host_one", "codex:host_two", "antigravity:host_two"]);
    service.dispose();
  });

  it("surfaces Antigravity auth-required alongside healthy Codex and retains offline Antigravity until unenrollment", async () => {
    const f = fixture();
    const gemini = {
      ...quotaFixture(now, 95),
      snapshot: { ...quotaFixture(now, 95).snapshot, bankedResets: null, plan: null },
    };
    f.observe.mockImplementation((id) =>
      Promise.resolve({
        activity: emptyActivity("unavailable"),
        antigravity:
          id === "host_one"
            ? gemini
            : { reason: "auth-required", snapshot: null, state: "unavailable" },
        proof: "a".repeat(64),
        quota: quotaFixture(now, 63),
      }),
    );
    const service = f.create();
    const online = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(
      online.accounts.map((account) => ({
        identity: account.identity,
        machines: account.machines,
        provider: account.provider,
        reason: account.quota.reason,
        state: account.quota.state,
      })),
    ).toEqual([
      {
        identity: "verified",
        machines: ["host_one", "host_two"],
        provider: "codex",
        reason: "ok",
        state: "fresh",
      },
      {
        identity: "local",
        machines: ["host_one"],
        provider: "antigravity",
        reason: "ok",
        state: "fresh",
      },
      {
        identity: "local",
        machines: ["host_two"],
        provider: "antigravity",
        reason: "auth-required",
        state: "unavailable",
      },
    ]);

    f.setMachines([
      machineFixture("host_one", "disconnected"),
      machineFixture("host_two", "disconnected"),
    ]);
    const offline = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(
      offline.accounts.map((account) => ({
        identity: account.identity,
        machines: account.machines,
        provider: account.provider,
        reason: account.quota.reason,
        state: account.quota.state,
      })),
    ).toEqual([
      {
        identity: "verified",
        machines: ["host_one", "host_two"],
        provider: "codex",
        reason: "host-offline",
        state: "unavailable",
      },
      {
        identity: "local",
        machines: ["host_one"],
        provider: "antigravity",
        reason: "host-offline",
        state: "unavailable",
      },
    ]);

    f.setMachines([machineFixture("host_two", "disconnected")]);
    await service.accounts({ includeActivity: false, refresh: false });
    f.setMachines([machineFixture("host_one", "disconnected")]);
    const reenrolled = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(reenrolled.accounts.map((account) => account.provider)).toEqual(["codex"]);
    service.dispose();
  });

  it("reports complete footer coverage for a healthy Codex and Antigravity machine from real server output", async () => {
    const f = fixture();
    f.setMachines([machineFixture("host_one")]);
    const gemini = {
      ...quotaFixture(now, 91),
      snapshot: { ...quotaFixture(now, 91).snapshot, bankedResets: null, plan: null },
    };
    f.observe.mockResolvedValue({
      activity: emptyActivity("unavailable"),
      antigravity: gemini,
      proof: "a".repeat(64),
      quota: quotaFixture(now, 63),
    });
    const service = f.create();
    const result = accountsSchema.parse(
      await service.accounts({ includeActivity: false, refresh: false }),
    );
    expect(
      result.accounts.map(({ identity, key, provider }) => ({ identity, key, provider })),
    ).toEqual([
      { identity: "verified", key: result.accounts[0]?.key, provider: "codex" },
      { identity: "local", key: "antigravity-host_one", provider: "antigravity" },
    ]);
    const summary = footerAllowance(result, now);
    expect(summary.known).toBe(false);
    expect(summary.label).toBe("63%");
    expect(
      summary.providers.map(({ provider, remaining, state }) => ({ provider, remaining, state })),
    ).toEqual([
      { provider: "codex", remaining: 63, state: "fresh" },
      { provider: "antigravity", remaining: 72, state: "fresh" },
    ]);
    service.dispose();
  });

  it("decouples accounts and antigravityAccounts so a hanging provider never delays or drops the other", async () => {
    const f = fixture();
    const neverSettles = Promise.withResolvers<never>().promise;
    const antigravity = vi.fn(() => neverSettles);
    const service = createMachineCoordinator({ ...f.deps, antigravity });
    try {
      const codex = accountsSchema.parse(
        await service.accounts({ includeActivity: false, refresh: false }),
      );
      expect(codex.accounts).toHaveLength(1);
      expect(codex.accounts[0]?.provider).toBe("codex");
      expect(codex.accounts[0]?.quota.snapshot?.bindingRemainingPercent).toBe(63);
      expect(antigravity).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }

    const gemini = {
      ...quotaFixture(now, 84),
      snapshot: { ...quotaFixture(now, 84).snapshot, bankedResets: null, plan: null },
    };
    const observeHang = vi.fn(() => neverSettles);
    const fastAntigravity = vi.fn(() =>
      Promise.resolve({ quota: gemini, supported: true as const }),
    );
    const service2 = createMachineCoordinator({
      ...f.deps,
      antigravity: fastAntigravity,
      observe: observeHang,
    });
    try {
      const antigravityOnly = accountsSchema.parse(
        await service2.antigravityAccounts({ refresh: true }),
      );
      expect(
        antigravityOnly.accounts.map(({ key, machines, provider, quota }) => ({
          key,
          machines,
          provider,
          remaining: quota.snapshot?.bindingRemainingPercent ?? null,
        })),
      ).toEqual([
        {
          key: "antigravity-host_one",
          machines: ["host_one"],
          provider: "antigravity",
          remaining: 84,
        },
        {
          key: "antigravity-host_two",
          machines: ["host_two"],
          provider: "antigravity",
          remaining: 84,
        },
      ]);
      expect(observeHang).not.toHaveBeenCalled();
    } finally {
      service2.dispose();
    }
  });

  it("manages antigravityAccounts visibility, offline retention, mid-read unenrollment, pruning, and disposal", async () => {
    const f = fixture();
    const gemini = {
      ...quotaFixture(now, 95),
      snapshot: { ...quotaFixture(now, 95).snapshot, bankedResets: null, plan: null },
    };
    const antigravity = vi.fn(
      (
        id: string,
        _input: { refresh: boolean },
        _signal: AbortSignal,
      ): Promise<{ quota: unknown; supported: true } | { supported: false }> =>
        Promise.resolve({
          quota:
            id === "host_one"
              ? gemini
              : {
                  reason: "runtime-unavailable" as const,
                  snapshot: null,
                  state: "unavailable" as const,
                },
          supported: true as const,
        }),
    );
    const service = createMachineCoordinator({ ...f.deps, antigravity });
    try {
      const first = accountsSchema.parse(await service.antigravityAccounts({ refresh: false }));
      expect(
        first.accounts.map(({ key, quota }) => ({
          key,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([{ key: "antigravity-host_one", reason: "ok", state: "fresh" }]);

      antigravity.mockImplementation((id) =>
        Promise.resolve({
          quota:
            id === "host_one"
              ? gemini
              : { reason: "auth-required" as const, snapshot: null, state: "unavailable" as const },
          supported: true as const,
        }),
      );
      const authRequired = accountsSchema.parse(
        await service.antigravityAccounts({ refresh: false }),
      );
      expect(
        authRequired.accounts.map(({ key, quota }) => ({
          key,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([
        { key: "antigravity-host_one", reason: "ok", state: "fresh" },
        { key: "antigravity-host_two", reason: "auth-required", state: "unavailable" },
      ]);

      f.setMachines([
        machineFixture("host_one", "disconnected"),
        machineFixture("host_two", "disconnected"),
      ]);
      const offlineCodex = accountsSchema.parse(
        await service.accounts({ includeActivity: false, refresh: false }),
      );
      expect(offlineCodex.accounts.map((account) => account.provider)).toEqual(["codex", "codex"]);

      const offlineAntigravity = accountsSchema.parse(
        await service.antigravityAccounts({ refresh: false }),
      );
      expect(
        offlineAntigravity.accounts.map(({ key, quota }) => ({
          key,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([{ key: "antigravity-host_one", reason: "host-offline", state: "unavailable" }]);

      f.setMachines([machineFixture("host_two", "disconnected")]);
      await service.antigravityAccounts({ refresh: false });
      f.setMachines([machineFixture("host_one", "disconnected")]);
      const pruned = accountsSchema.parse(await service.antigravityAccounts({ refresh: false }));
      expect(pruned.accounts).toEqual([]);

      f.setMachines([machineFixture("host_three")]);
      let resolvePending!: (
        value: { quota: unknown; supported: true } | { supported: false },
      ) => void;
      antigravity.mockImplementationOnce(() => {
        const gate = Promise.withResolvers<
          { quota: unknown; supported: true } | { supported: false }
        >();
        resolvePending = gate.resolve;
        return gate.promise;
      });
      const inFlight = service.antigravityAccounts({ refresh: false });
      await vi.waitFor(() => expect(resolvePending).toBeTypeOf("function"));
      f.setMachines([]);
      resolvePending({ quota: gemini, supported: true });
      const dropped = accountsSchema.parse(await inFlight);
      expect(dropped.accounts).toEqual([]);
      expect(dropped.machines).toEqual([]);
      expect(dropped.truncated).toBe(true);

      f.setMachines([machineFixture("host_three", "disconnected")]);
      const afterMidReadDrop = accountsSchema.parse(
        await service.antigravityAccounts({ refresh: false }),
      );
      expect(afterMidReadDrop.accounts).toEqual([]);

      f.setMachines([machineFixture("host_one")]);
      const { promise: entered, resolve: markEntered } = Promise.withResolvers<undefined>();
      let capturedSignal: AbortSignal | undefined;
      antigravity.mockImplementationOnce((_id, _input, signal) => {
        capturedSignal = signal;
        markEntered(undefined);
        return Promise.withResolvers<{ quota: unknown; supported: true } | { supported: false }>()
          .promise;
      });
      const pendingDispose = service.antigravityAccounts({ refresh: false });
      await entered;
      service.dispose();
      await expect(pendingDispose).rejects.toThrow();
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it("degrades inline Antigravity on an older host during transient observe failure without clobbering from antigravityAccounts", async () => {
    const f = fixture();
    f.setMachines([machineFixture("host_old")]);
    const gemini = {
      ...quotaFixture(now, 88),
      snapshot: { ...quotaFixture(now, 88).snapshot, bankedResets: null, plan: null },
    };
    f.observe.mockResolvedValueOnce({
      activity: emptyActivity("unavailable"),
      antigravity: gemini,
      proof: "a".repeat(64),
      quota: quotaFixture(now, 63),
    });
    const service = f.create();
    try {
      const initial = accountsSchema.parse(
        await service.accounts({ includeActivity: false, refresh: false }),
      );
      expect(initial.accounts.map((account) => account.key)).toEqual([
        initial.accounts[0]?.key,
        "antigravity-host_old",
      ]);

      const rpcUnsupported = accountsSchema.parse(
        await service.antigravityAccounts({ refresh: false }),
      );
      expect(rpcUnsupported.accounts).toEqual([]);

      f.observe.mockRejectedValueOnce(new Error("transient failure"));
      const degraded = accountsSchema.parse(
        await service.accounts({ includeActivity: false, refresh: true }),
      );
      expect(
        degraded.accounts.map(({ provider, quota }) => ({
          provider,
          reason: quota.reason,
          state: quota.state,
        })),
      ).toEqual([
        { provider: "codex", reason: "unsupported", state: "unavailable" },
        { provider: "antigravity", reason: "unsupported", state: "unavailable" },
      ]);
    } finally {
      service.dispose();
    }
  });
});

describe("saved machine observations", () => {
  it("opens durable 1200 tokens and cost 6 after restart without dispatching any host work", async () => {
    const f = fixture();
    const first = f.create();
    expect(
      combineReports(await first.reports({ prepare: false, query, refresh: false }), query)
        ?.summary,
    ).toMatchObject({ capturedCost: 6, totalTokens: 1200 });
    first.dispose();
    f.report.mockClear().mockImplementation(() => Promise.race([]));
    f.prepare.mockClear().mockImplementation(() => Promise.race([]));
    f.observe.mockClear().mockImplementation(() => Promise.race([]));
    const restarted = f.create();
    const saved = reportsSchema.parse(await restarted.lastKnown(query));
    expect(combineReports(saved, query)?.summary).toMatchObject({
      capturedCost: 6,
      totalTokens: 1200,
    });
    expect(
      saved.machines.map((row) => [
        row.cached,
        row.report.state !== "unavailable" && row.report.observedAt,
      ]),
    ).toEqual([
      [true, "2026-10-01T12:00:00.000Z"],
      [true, "2026-10-01T12:00:00.000Z"],
    ]);
    expect([
      f.report.mock.calls.length,
      f.prepare.mock.calls.length,
      f.observe.mock.calls.length,
    ]).toEqual([0, 0, 0]);
    restarted.dispose();
  });

  it("keeps a cold machine unknown and excludes removed enrollment", async () => {
    const f = fixture();
    const service = f.create();
    const cold = await service.lastKnown(query);
    expect(cold.machines.map((row) => row.report)).toEqual([
      { reason: "host-offline", state: "unavailable" },
      { reason: "host-offline", state: "unavailable" },
    ]);
    await service.reports({ prepare: false, query, refresh: false });
    f.setMachines([machineFixture("host_two"), machineFixture("host_cold")]);
    const saved = await service.lastKnown(query);
    expect(saved.machines.map((row) => row.machine.id)).toEqual(["host_two", "host_cold"]);
    expect(saved.machines[1]?.report).toEqual({ reason: "host-offline", state: "unavailable" });
    expect(combineReports(saved, query)?.summary).toMatchObject({
      capturedCost: 3,
      totalTokens: 600,
    });
    service.dispose();
  });

  it("enforces requested retention, future dates and every non-date query dimension", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    await forEachSerial(
      [
        { ...query, startDate: shiftDate(query.startDate, 1) },
        { ...query, startDate: "2020-01-01" },
        { ...query, timezone: "Europe/Brussels" },
        { ...query, group: "thread" as const, includeUncertain: false },
        { ...query, includeUncertain: false },
        { ...query, comparison: true, includeUncertain: false },
        { ...query, scope: { kind: "workspace" as const, workspace: "/other" } },
      ],
      async (changed) => {
        expect(combineReports(await service.lastKnown(changed), changed)).toBeNull();
      },
    );
    const overlapping = { ...query, startDate: shiftDate(query.startDate, -1) };
    expect(
      combineReports(await service.lastKnown(overlapping), overlapping)?.summary.totalTokens,
    ).toBe(1200);
    service.dispose();
  });

  it("fails closed during overlapping mutations and does not dispatch after failed initial invalidation", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    let finishOne!: () => void;
    let finishTwo!: () => void;
    const one = service.mutate("host_one", () => {
      const gate = Promise.withResolvers<undefined>();
      finishOne = () => {
        gate.resolve(undefined);
      };
      return gate.promise;
    });
    const two = service.mutate("host_one", () => {
      const gate = Promise.withResolvers<undefined>();
      finishTwo = () => {
        gate.resolve(undefined);
      };
      return gate.promise;
    });
    await vi.waitFor(() =>
      expect([typeof finishOne, typeof finishTwo]).toEqual(["function", "function"]),
    );
    finishOne();
    await one;
    const during = await service.reports({ prepare: false, query, refresh: false });
    expect(during.machines[0]?.report).toEqual({
      reason: "selection-changed",
      state: "unavailable",
    });
    expect(combineReports(await service.lastKnown(query), query)?.summary.totalTokens).toBe(600);
    finishTwo();
    await two;
    const { set } = f.storage;
    f.storage.set = async (key, value) => {
      if (key.startsWith("machine-summary-v1/host_one/")) {
        throw new Error("write failure");
      }
      await set(key, value);
    };
    const work = vi.fn(() => Promise.resolve(1));
    await expect(service.mutate("host_one", work)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
    const blocked = await service.lastKnown(query);
    expect(blocked.cache).toBe("unavailable");
    expect(combineReports(blocked, query)?.summary.totalTokens).toBe(600);
    f.storage.set = set;
    service.dispose();
  });

  it.each(["storage-incompatible", "range-unavailable"] as const)(
    "durably excludes %s summaries before failed payload deletion",
    async (reason) => {
      const f = fixture();
      const service = f.create();
      await service.reports({ prepare: false, query, refresh: false });
      const overlap = { ...query, startDate: shiftDate(query.startDate, -1) };
      await service.reports({ prepare: false, query: overlap, refresh: false });
      const remove = f.storage.delete;
      f.storage.delete = async (key) => {
        if (key.startsWith("machine-summary-v1/host_one/")) {
          throw new Error("delete failure");
        }
        await remove(key);
      };
      f.report.mockImplementation((id, q) =>
        resolveSyncFixture(() =>
          id === "host_one" ? calendarUnavailable(reason) : recordedFixture(q, now),
        ),
      );
      const invalid = await service.reports({ prepare: false, query, refresh: false });
      expect(invalid.cache).toBe("unavailable");
      expect(invalid.machines[0]?.report).toEqual({ reason, state: "unavailable" });
      expect(combineReports(invalid, query)?.summary.totalTokens).toBe(600);
      service.dispose();
      const restarted = f.create();
      const saved = await restarted.lastKnown(query);
      expect(saved.machines[0]?.cached).toBe(false);
      expect(combineReports(saved, query)?.summary).toMatchObject({
        capturedCost: 3,
        totalTokens: 600,
      });
      restarted.dispose();
    },
  );

  it("reports corruption and storage failure as unknown, never zero", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    await f.storage.set("machine-summary-v1/host_one/index", ["not-a-digest"]);
    const corrupt = await service.lastKnown(query);
    expect(corrupt.cache).toBe("unavailable");
    expect(combineReports(corrupt, query)?.summary.totalTokens).toBe(600);
    f.storage.get = () => Promise.reject(new Error("read failure"));
    const failed = await service.lastKnown(query);
    expect(failed.cache).toBe("unavailable");
    expect(failed.machines.map((row) => row.report.state)).toEqual(["unavailable", "unavailable"]);
    service.dispose();
  });
  it.each([false, true])(
    "retires saved results when invalidation arrives during final enrollment verification, failure=%s",
    async (failure) => {
      const f = fixture();
      const service = f.create();
      await service.reports({ prepare: false, query, refresh: false });
      let finish!: () => void;
      const { get } = f.deps;
      f.deps.get = async (id) => {
        if (id === "host_one") {
          const gate = Promise.withResolvers<undefined>();
          finish = () => {
            gate.resolve(undefined);
          };
          await gate.promise;
        }
        return get(id);
      };
      const pending = service.lastKnown(query);
      await vi.waitFor(() => expect(typeof finish).toBe("function"));
      if (failure) {
        const { set } = f.storage;
        f.storage.set = async (key, value) => {
          if (key.startsWith("machine-summary-v1/host_one/")) {
            throw new Error("write failure");
          }
          await set(key, value);
        };
        await expect(service.invalidate("host_one")).rejects.toThrow("write failure");
      } else {
        await service.invalidate("host_one");
      }
      finish();
      const saved = await pending;
      expect(saved.cache).toBe(failure ? "unavailable" : "saved");
      expect(saved.machines[0]?.report).toEqual({
        reason: "selection-changed",
        state: "unavailable",
      });
      expect(combineReports(saved, query)?.summary).toMatchObject({
        capturedCost: 3,
        totalTokens: 600,
      });
      service.dispose();
    },
  );

  it("fences an already-started cache save before management host work can begin", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    const { get } = f.storage;
    let hold = false;
    let release!: () => void;
    const { promise: waiting, resolve: entered } = Promise.withResolvers<undefined>();
    f.report.mockImplementation((_id, q) =>
      resolveSyncFixture(() => {
        hold = true;
        return recordedFixture(q, now);
      }),
    );
    f.storage.get = async <T>(key: string) => {
      if (hold && key === "machine-summary-v1/host_one/index") {
        hold = false;
        entered(undefined);
        const gate = Promise.withResolvers<undefined>();
        release = () => {
          gate.resolve(undefined);
        };
        await gate.promise;
      }
      return get<T>(key);
    };
    const pending = service.reports({ prepare: false, query, refresh: false });
    await waiting;
    const work = vi.fn(() => Promise.resolve(7));
    const mutation = service.mutate("host_one", work);
    expect(work).not.toHaveBeenCalled();
    release();
    expect(await mutation).toBe(7);
    const retired = await pending;
    expect(retired.machines[0]?.report).toEqual({
      reason: "selection-changed",
      state: "unavailable",
    });
    expect(combineReports(retired, query)?.summary.totalTokens).toBe(600);
    f.storage.get = get;
    expect(combineReports(await service.lastKnown(query), query)?.summary.totalTokens).toBe(600);
    service.dispose();
  });

  it("keeps current comparison totals when prior is unavailable, but rejects starts before snapshot retention", async () => {
    const f = fixture();
    const service = f.create();
    const comparison = { ...query, comparison: true, includeUncertain: false };
    f.report.mockImplementation((_id, q) =>
      resolveSyncFixture(() => {
        const value = recordedFixture(q, now);
        value.compactFrom = `${q.startDate}T00:00:00.000Z`;
        if (value.comparison) {
          value.comparison.prior = { reason: "range-unavailable", state: "unavailable" };
          value.comparison.reasons = comparisonReasons(value, value.comparison.prior);
        }
        return value;
      }),
    );
    await service.reports({ prepare: false, query: comparison, refresh: false });
    const saved = await service.lastKnown(comparison);
    expect(combineReports(saved, comparison)?.summary).toMatchObject({
      capturedCost: 6,
      totalTokens: 1200,
    });
    expect(
      saved.machines[0]?.report.state !== "unavailable" &&
        saved.machines[0]?.report.comparison?.prior,
    ).toEqual({ reason: "range-unavailable", state: "unavailable" });
    const earlier = { ...comparison, startDate: shiftDate(comparison.startDate, -1) };
    expect(combineReports(await service.lastKnown(earlier), earlier)).toBeNull();
    service.dispose();
  });
  it("retires an in-flight observation after another response definitively rejects its history", async () => {
    const f = fixture();
    const service = f.create();
    await service.reports({ prepare: false, query, refresh: false });
    let finish!: (value: unknown) => void;
    f.report.mockImplementationOnce(() => {
      const gate = Promise.withResolvers<unknown>();
      finish = gate.resolve;
      return gate.promise;
    });
    const old = service.reports({ prepare: false, query, refresh: false });
    await vi.waitFor(() => expect(typeof finish).toBe("function"));
    f.report.mockImplementation((id, q) =>
      resolveSyncFixture(() =>
        id === "host_one" ? calendarUnavailable("storage-incompatible") : recordedFixture(q, now),
      ),
    );
    const authoritative = await service.reports({ prepare: false, query, refresh: false });
    expect(authoritative.machines[0]?.report).toEqual({
      reason: "storage-incompatible",
      state: "unavailable",
    });
    expect(combineReports(authoritative, query)?.summary.totalTokens).toBe(600);
    finish(recordedFixture(query, now));
    const retired = await old;
    expect(retired.machines[0]?.report).toEqual({
      reason: "selection-changed",
      state: "unavailable",
    });
    expect(combineReports(await service.lastKnown(query), query)?.summary).toMatchObject({
      capturedCost: 3,
      totalTokens: 600,
    });
    service.dispose();
  });
  it.each([
    ["saved", false],
    ["saved", true],
    ["live", false],
    ["live", true],
  ] as const)(
    "retires completed %s rows when another host delays publication, invalidation failure=%s",
    async (mode, failure) => {
      const f = fixture();
      const service = f.create();
      await service.reports({ prepare: false, query, refresh: false });
      let firstHostChecks = 0;
      const { promise: waiting, resolve: entered } = Promise.withResolvers<undefined>();
      const { promise: held, resolve: finish } = Promise.withResolvers<undefined>();
      const { get } = f.deps;
      f.deps.get = async (id) => {
        if (id === "host_two") {
          entered(undefined);
          await held;
        } else {
          firstHostChecks += 1;
        }
        return get(id);
      };
      try {
        const pending =
          mode === "saved"
            ? service.lastKnown(query)
            : service.reports({ prepare: false, query, refresh: false });
        await waiting;
        await vi.waitFor(() => expect(firstHostChecks).toBe(mode === "saved" ? 1 : 3));
        await setTimeout(0);
        const { set } = f.storage;
        if (failure) {
          f.storage.set = (key, value) => {
            if (key === "machine-summary-v1/host_one/index") {
              return Promise.reject(new Error("invalidation unavailable"));
            }
            return set(key, value);
          };
        }
        const invalidation = service.invalidate("host_one");
        await (failure
          ? expect(invalidation).rejects.toThrow("invalidation unavailable")
          : invalidation);
        f.storage.set = set;
        f.deps.get = get;
        finish(undefined);
        const result = await pending;
        expect(combineReports(result, query)?.summary).toMatchObject({
          capturedCost: 3,
          totalTokens: 600,
        });
        expect(result.machines.find((row) => row.machine.id === "host_one")).toMatchObject({
          cached: false,
          report: { reason: "selection-changed", state: "unavailable" },
        });
        expect(result.cache).toBe(failure ? "unavailable" : "saved");
        expect(combineReports(await service.lastKnown(query), query)?.summary.totalTokens).toBe(
          600,
        );
      } finally {
        finish(undefined);
        service.dispose();
      }
    },
  );
});
