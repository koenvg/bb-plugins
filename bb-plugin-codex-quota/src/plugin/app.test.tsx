// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { accountsFixture, reportsFixture } from "../machines/machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { emptyActivity } from "../activity/activity-contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const installed = await loadPluginApp(() => import("./app.js"));
const [panel] = installed.navPanels;
const NavigationBadge = () => {
  const badge = panel.experimental_useBadge?.();
  return badge ? <span title={badge.label}>{badge.text}</span> : null;
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const fixture = function fixture(multiple = false) {
  const now = Date.now();
  const data = accountsFixture(now, multiple);
  const machineAccounts = vi.fn(() => Promise.resolve(data));
  const machineReports = vi.fn((input: unknown) =>
    resolveSyncFixture(() => reportsFixture((input as { query: CalendarQuery }).query, now)),
  );
  const selectHost = vi.fn((input: unknown) =>
    resolveSyncFixture(() => ({
      generation: 1,
      hostId: (input as { hostId: string }).hostId,
    })),
  );
  const machinePreparation = vi.fn(() => Promise.resolve({ progress: "ready", state: "settled" }));
  const options = {
    rpc: {
      machineAccountsV2: machineAccounts,
      machinePreparation,
      machineReports,
      selectHost,
    },
  };
  const dashboard = () => {
    const slot = renderSlot(panel, { subPath: "" }, options);
    return { ...slot, ...within(slot.container) };
  };
  const accessory = () => renderSlot({ component: NavigationBadge }, {}, options);
  return {
    accessory,
    dashboard,
    data,
    machineAccounts,
    machinePreparation,
    machineReports,
    now,
    options,
    selectHost,
  };
};
describe("all-machine Codex slots", () => {
  it("shares one refresh owner across panes and passive accessories, without a machine picker", async () => {
    const f = fixture();
    const timers = vi.spyOn(globalThis, "setInterval");
    const stop = vi.spyOn(globalThis, "clearInterval");
    expect(panel.path).toBe("quota");
    const owner = renderSlot(
      requireFixtureValue(installed.appOverlays.find((slot) => slot.id === "quota-refresh")),
      {},
      f.options,
    );
    const page = f.dashboard();
    const split = f.dashboard();
    const badge = f.accessory();
    await waitFor(() => expect(badge.container.textContent).toBe("63%"));
    expect(page.queryByRole("combobox")).toBeNull();
    expect(page.getByLabelText("Account allowance")).toBeTruthy();
    expect(split.getByLabelText("Account allowance")).toBeTruthy();
    expect(f.machineAccounts).toHaveBeenCalledTimes(1);
    expect(f.selectHost).not.toHaveBeenCalled();
    expect(page.getByRole("link", { name: /Open Codex Usage/u }).getAttribute("href")).toBe(
      "https://chatgpt.com/settings/usage?tab=overview",
    );
    const ids = timers.mock.calls.flatMap((args, index) =>
      args[1] === 1000 ? [timers.mock.results[index].value] : [],
    );
    expect(ids).toHaveLength(1);
    page.unmount();
    split.unmount();
    owner.unmount();
    expect(stop).toHaveBeenCalledWith(ids[0]);
    expect(badge.container.textContent).toBe("—");
  });
  it("shows combined recorded totals, changes chart metrics without preparing or selecting machines", async () => {
    const f = fixture(true);
    const page = f.dashboard();
    await waitFor(() =>
      expect(page.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand"),
    );
    expect(page.getByLabelText("Captured cost subtotal").textContent).toMatch(/^\$6/u);
    const metric = page.getByRole("button", { name: "Cost" });
    const tokens = page.getByRole("button", { name: "Tokens" });
    expect(tokens.getAttribute("aria-pressed")).toBe("true");
    expect(metric.getAttribute("aria-pressed")).toBe("false");
    const before = f.machineReports.mock.calls.length;
    const preparations = f.machinePreparation.mock.calls.length;
    await act(() =>
      resolveSyncFixture(() => {
        fireEvent.click(metric);
      }),
    );
    expect(metric.getAttribute("aria-pressed")).toBe("true");
    expect(tokens.getAttribute("aria-pressed")).toBe("false");
    const costTable = within(page.getByRole("table", { name: "Daily recorded usage" }));
    expect(costTable.getByRole("columnheader", { name: "USD estimate" }).textContent).toBe(
      "USD estimate",
    );
    expect(costTable.getByRole("cell", { name: "$6.00" }).textContent).toBe("$6.00");
    expect(costTable.queryByRole("columnheader", { name: "Tokens" })).toBeNull();
    expect(f.machineReports).toHaveBeenCalledTimes(before);
    expect(f.machinePreparation).toHaveBeenCalledTimes(preparations);
    await act(() =>
      resolveSyncFixture(() => {
        fireEvent.click(tokens);
      }),
    );
    expect(tokens.getAttribute("aria-pressed")).toBe("true");
    expect(metric.getAttribute("aria-pressed")).toBe("false");
    const tokenTable = within(page.getByRole("table", { name: "Daily recorded usage" }));
    expect(tokenTable.getByRole("columnheader", { name: "Tokens" }).textContent).toBe("Tokens");
    expect(within(tokenTable.getAllByRole("row")[15]).getAllByRole("cell")[0].textContent).toBe(
      "1,200",
    );
    expect(tokenTable.queryByRole("columnheader", { name: "USD estimate" })).toBeNull();
    expect(f.machineReports).toHaveBeenCalledTimes(before);
    expect(f.machinePreparation).toHaveBeenCalledTimes(preparations);
    expect(page.queryByText("Daily values")).toBeNull();
    expect(page.getAllByRole("region", { name: /Account [12] allowance/u })).toHaveLength(2);
    expect(f.selectHost).not.toHaveBeenCalled();
  });
  it("shows a known qualifier when some account quota is unavailable, without a min label", async () => {
    const f = fixture(true);
    f.data.accounts[1].quota = { reason: "auth-required", snapshot: null, state: "unavailable" };
    f.data.accounts[1].activity = emptyActivity("auth-required");
    const page = f.dashboard();
    const badge = f.accessory();
    await waitFor(() => expect(badge.container.textContent).toBe("63%"));
    expect(badge.queryByText("min")).toBeNull();
    expect(
      within(page.getByRole("region", { name: "Account 2 allowance" })).getByText(
        "Pi Codex sign-in required",
      ),
    ).toBeTruthy();
  });
  it("shows account credits and resets above the chart, without ranking or machine controls", async () => {
    const f = fixture(true);
    const first = requireFixtureValue(requireFixtureValue(f.data.accounts[0]).quota.snapshot);
    Object.assign(first, {
      bankedResets: 2,
      credits: { balance: "0.00000000001", kind: "balance" },
    });
    const page = f.dashboard();
    const allowance = page.getByRole("region", { name: "Account allowance" });
    const chart = page.getByRole("region", { name: "All-machine recorded usage" });
    expect(allowance.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(4);
    await waitFor(() => {
      expect(within(allowance).getByText("<1 credits").textContent).toBe("<1 credits");
      expect(within(chart).getByLabelText("Recorded token subtotal").textContent).toBe(
        "1.2 thousand",
      );
    });
    const firstAccount = within(page.getByRole("region", { name: "Account 1 allowance" }));
    expect(firstAccount.getByText("2 resets").textContent).toBe("2 resets");
    expect(firstAccount.getByText("63%").parentElement?.querySelector("time")?.dateTime).toBe(
      first.general[0].resetAt,
    );
    expect(
      firstAccount.getByRole("link", { name: "Open Codex Usage" }).getAttribute("target"),
    ).toBe("_blank");
    const secondAccount = within(page.getByRole("region", { name: "Account 2 allowance" }));
    expect(secondAccount.queryByText(/resets?$/u)).toBeNull();
    expect(page.queryByRole("table", { name: "Recorded usage ranking" })).toBeNull();
    expect(page.queryByText("Machine status and collection settings")).toBeNull();
    expect(
      f.machineReports.mock.calls.map(([input]) => (input as { query: CalendarQuery }).query.group),
    ).not.toContain("thread");
  });

  it("labels last-known credits and hides expired credits and resets", async () => {
    const f = fixture(true);
    const [lastKnown, expired] = f.data.accounts;
    const staleSnapshot = requireFixtureValue(requireFixtureValue(lastKnown).quota.snapshot);
    staleSnapshot.observedAt = new Date(f.now - 10 * 60_000).toISOString();
    staleSnapshot.credits = { kind: "unlimited" };
    staleSnapshot.general[0].resetAt = new Date(f.now - 60_000).toISOString();
    const expiredSnapshot = requireFixtureValue(requireFixtureValue(expired).quota.snapshot);
    expiredSnapshot.observedAt = new Date(f.now - 25 * 60 * 60_000).toISOString();
    expiredSnapshot.credits = { balance: "125", kind: "balance" };
    expiredSnapshot.bankedResets = 12;
    const page = f.dashboard();
    const stale = within(await page.findByRole("region", { name: "Account 1 allowance" }));
    expect(stale.getByText("Unlimited credits").textContent).toBe("Unlimited credits");
    expect(stale.getByText("Stale").getAttribute("title")).toContain("Observed");
    expect(stale.getByText("Reset due").closest("time")?.dateTime).toBe(
      staleSnapshot.general[0].resetAt,
    );
    const unavailable = within(page.getByRole("region", { name: "Account 2 allowance" }));
    expect(unavailable.getByText("Observation expired").textContent).toBe("Observation expired");
    expect(unavailable.queryByText(/125 credits/u)).toBeNull();
    expect(unavailable.queryByText(/12 resets/u)).toBeNull();
    expect(unavailable.getByLabelText("5-hour unavailable").textContent).toBe("—");
    expect(unavailable.getByLabelText("Weekly unavailable").textContent).toBe("—");
    await act(() =>
      resolveSyncFixture(() => {
        requireFixtureValue(expired).quota = requireFixtureValue(
          accountsFixture(f.now, true).accounts[1],
        ).quota;
        fireEvent.click(page.getByRole("button", { name: "Refresh" }));
      }),
    );
    expect(unavailable.getByText("38%").textContent).toBe("38%");
    expect(stale.getByText("Stale").textContent).toBe("Stale");
    const allowance = within(page.getByRole("region", { name: "Account allowance" }));
    expect(allowance.getByRole("status").textContent).toContain("Observed");
  });

  it("renders interleaved Codex and Antigravity ledger rows, inline additional limits, and Codex-only activity in settings", async () => {
    const f = fixture(false);
    f.data.accounts.push({
      activity: emptyActivity("unavailable"),
      identity: "local",
      key: "antigravity-host_one",
      machines: ["host_one"],
      provider: "antigravity",
      quota: {
        reason: "ok",
        snapshot: {
          additional: [
            {
              name: "Claude and GPT models",
              windows: [
                {
                  id: "primary_window",
                  name: "5 hours",
                  remainingPercent: 84,
                  resetAt: new Date(f.now + 7_200_000).toISOString(),
                },
                {
                  id: "secondary_window",
                  name: "7 days",
                  remainingPercent: 92,
                  resetAt: new Date(f.now + 86_400_000).toISOString(),
                },
                {
                  id: "daily_burst_window",
                  name: "Daily burst",
                  remainingPercent: 55,
                  resetAt: new Date(f.now + 43_200_000).toISOString(),
                },
              ],
            },
          ],
          bankedResets: null,
          bindingRemainingPercent: 99,
          bindingWindowId: "primary_window",
          general: [
            {
              id: "primary_window",
              name: "5 hours",
              remainingPercent: 99,
              resetAt: new Date(f.now + 7_200_000).toISOString(),
            },
            {
              id: "secondary_window",
              name: "7 days",
              remainingPercent: 100,
              resetAt: null,
            },
          ],
          observedAt: new Date(f.now).toISOString(),
          plan: null,
        },
        state: "fresh",
      },
    });
    const page = f.dashboard();
    const codex = within(await page.findByRole("region", { name: "Codex allowance" }));
    expect(codex.getByText("Codex").textContent).toBe("Codex");
    expect(codex.getByText("MacBook · Build server").textContent).toBe("MacBook · Build server");
    expect(codex.queryByText("Shared account")).toBeNull();
    expect(codex.queryByText("·")).toBeNull();

    const antigravity = within(
      await page.findByRole("region", { name: "Antigravity MacBook allowance" }),
    );
    expect(antigravity.getByText("Antigravity").textContent).toBe("Antigravity");
    expect(antigravity.getByText("MacBook").textContent).toBe("MacBook");
    expect(antigravity.queryByText("Google Antigravity")).toBeNull();
    expect(antigravity.queryByText("·")).toBeNull();
    expect(antigravity.getByText("99%").textContent).toBe("99%");
    expect(antigravity.getByText("Full").textContent).toBe("Full");
    expect(antigravity.queryByRole("link", { name: "Open Codex Usage" })).toBeNull();
    expect(antigravity.queryByText(/credits/u)).toBeNull();
    const toggle = antigravity.getByRole("button", { name: "Claude & GPT 84% / 92% / 55%" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(antigravity.queryByText("Claude and GPT models")).toBeNull();
    expect(antigravity.queryByText("Daily burst")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(antigravity.getByText("Claude and GPT models").textContent).toBe(
      "Claude and GPT models",
    );
    expect(antigravity.getByText("84%").textContent).toBe("84%");
    expect(antigravity.getByText("92%").textContent).toBe("92%");
    expect(antigravity.getByText("Daily burst").textContent).toBe("Daily burst");
    expect(antigravity.getByText("55%").textContent).toBe("55%");

    const settingsSlot = renderSlot(installed.settingsSections[0], {}, f.options);
    const settings = within(settingsSlot.container);
    const activity = within(await settings.findByRole("region", { name: "Codex activity" }));
    expect(activity.getByText("Verified Pi Codex accounts only.")).toBeTruthy();
    expect(activity.getByRole("heading", { level: 3, name: "Codex" })).toBeTruthy();
    expect(activity.queryByText("Shared account")).toBeNull();
    expect(activity.queryByText("·")).toBeNull();
    expect(activity.queryByText("Google Antigravity")).toBeNull();
    expect(activity.queryByText("Antigravity")).toBeNull();
    expect(activity.queryByText("Gemini")).toBeNull();
  });

  it("places a Codex primary_window named 7 days in the Weekly column, not 5-hour", async () => {
    const f = fixture(false);
    const codex = requireFixtureValue(f.data.accounts[0]);
    const snapshot = requireFixtureValue(codex.quota.snapshot);
    codex.quota = {
      reason: "ok",
      snapshot: {
        ...snapshot,
        bindingRemainingPercent: 93,
        bindingWindowId: "primary_window",
        general: [
          {
            id: "primary_window",
            name: "7 days",
            remainingPercent: 93,
            resetAt: new Date(f.now + 7 * 86_400_000).toISOString(),
          },
        ],
      },
      state: "fresh",
    };
    const page = f.dashboard();
    const region = within(await page.findByRole("region", { name: "Codex allowance" }));
    expect(region.getByLabelText("5-hour unavailable").textContent).toBe("—");
    const weeklyLabel = region.getByText("Weekly");
    expect(weeklyLabel.parentElement?.textContent).toContain("93%");
    expect(region.queryByLabelText("Weekly unavailable")).toBeNull();
  });
});
