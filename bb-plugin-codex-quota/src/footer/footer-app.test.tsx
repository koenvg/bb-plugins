// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { footerFixture } from "./footer-fixture.test-support.js";
import { experimental_makeActionContext, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { accountsFixture } from "../machines/machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import type { QuotaStatus } from "../quota/contract.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { forEachSerial } from "../serial.js";

const app = await loadPluginApp(() => import("../plugin/app.js"));
const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  await forEachSerial(disposers.splice(0).toReversed(), (dispose) => act(dispose));
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const options = {
  rpc: { selection: () => Promise.resolve({ generation: 0, hostId: null }) },
  sdk: { hosts: { list: () => Promise.resolve([]) } },
};
const mountRefresh = function mountRefresh(config: Parameters<typeof renderSlot>[2]) {
  const owner = renderSlot(
    requireFixtureValue(app.appOverlays.find((slot) => slot.id === "quota-refresh")),
    {},
    config,
  );
  disposers.push(() => owner.lifecycle.unmount());
  return owner;
};
const footerSlot = requireFixtureValue(app.appOverlays.find((slot) => slot.id === "quota-footer"));
const host = makeHostResponse({ id: "host_1", name: "My Mac", status: "connected" });
const fresh = (remainingPercent: number) => ({
  reason: "ok" as const,
  snapshot: {
    additional: [],
    bankedResets: 0,
    bindingRemainingPercent: remainingPercent,
    bindingWindowId: "primary_window",
    general: [{ id: "primary_window", name: "5 hours", remainingPercent, resetAt: null }],
    observedAt: new Date(Date.now() - 1000).toISOString(),
    plan: "plus" as const,
  },
  state: "fresh" as const,
});

const freshDual = (fiveHour: number, weekly: number, now = Date.now()) => ({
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
    observedAt: new Date(now - 1000).toISOString(),
    plan: null,
  },
  state: "fresh" as const,
});

const accountResult = function accountResult(quota: QuotaStatus) {
  const data = accountsFixture(Date.now());
  data.machines = [{ id: host.id, name: host.name, status: "connected" }];
  data.accounts[0].machines = [host.id];
  data.accounts[0].quota = quota;
  return data;
};
describe("Codex quota footer integration", () => {
  it("uses the registered battery for branding, footer, and navigation without starting quota work", () => {
    const manifest = JSON.parse(
      readFileSync(`${import.meta.dirname}/../../package.json`, "utf-8"),
    ).bb;
    expect(manifest.name).toBe("Quota");
    expect(manifest.branding.icon).toBe("codex-quota-battery");
    expect(app.experimentalSidebarFooterItems[0]?.label).toBe("Quota");
    expect(app.experimentalSidebarFooterItems[0]?.icon).toBe(manifest.branding.icon);
    expect(app.navPanels[0]?.title).toBe("Quota");
    expect(app.navPanels[0]?.icon).toBe(manifest.branding.icon);
    const icon = app.icons.find(({ name }) => name === manifest.branding.icon);
    expect(icon).toBeDefined();
    const Battery = requireFixtureValue(icon).component;
    const timers = vi.spyOn(globalThis, "setInterval");
    const rendered = render(<Battery className="size-4" />);
    expect(rendered.container.querySelector("[data-quota-battery]")?.getAttribute("class")).toBe(
      "size-4",
    );
    expect(timers).not.toHaveBeenCalled();
  });
  it("opens the existing dashboard, coalesces startup activation, and restores navigation on unmount", async () => {
    const { row } = footerFixture();
    const { 0: footer } = app.experimentalSidebarFooterItems;
    expect(footer?.kind).toBe("action");
    if (footer?.kind !== "action") {
      throw new Error("Expected native quota action");
    }
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    footer.onActivate({ ...experimental_makeActionContext(), openPluginDetails: vi.fn() });
    footer.onActivate({ ...experimental_makeActionContext(), openPluginDetails: vi.fn() });
    const overlay = renderSlot(footerSlot, {}, options);
    await waitFor(() => expect(getComputedStyle(row).display).toBe("none"));
    expect(overlay.inspection.navigateCalls).toEqual([{ method: "toPluginPanel", path: "quota" }]);
    act(() => {
      footer.onActivate({ ...experimental_makeActionContext(), openPluginDetails: vi.fn() });
    });
    expect(overlay.inspection.navigateCalls).toHaveLength(2);
    overlay.lifecycle.unmount();
    expect(getComputedStyle(row).display).not.toBe("none");
    await scripts.lifecycle.dispose();
    footer.onActivate({ ...experimental_makeActionContext(), openPluginDetails: vi.fn() });
    const next = await mountPluginContentScripts(app, { generation: 2, pluginId: "codex-quota" });
    disposers.push(() => next.lifecycle.dispose());
    const replacement = renderSlot(footerSlot, {}, options);
    await waitFor(() => expect(getComputedStyle(row).display).toBe("none"));
    expect(replacement.inspection.navigateCalls).toEqual([]);
  });
  it.each([0, 72, 100])(
    "shows %i percent with account scope before opening the dashboard",
    async (percentage) => {
      const { button, sidebar } = footerFixture();
      const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
      disposers.push(() => scripts.lifecycle.dispose());
      const config = {
        rpc: {
          machineAccountsV2: () => resolveSyncFixture(() => accountResult(fresh(percentage))),
        },
      };
      mountRefresh(config);
      renderSlot(footerSlot, {}, config);
      await waitFor(() =>
        expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe(
          `${percentage}%`,
        ),
      );
      const value = requireFixtureValue(
        button.querySelector<HTMLElement>("[data-codex-quota-badge] > [title]"),
      );
      expect(getComputedStyle(value).minWidth).toBe("4ch");
      expect(getComputedStyle(value).width).toBe("auto");
      expect(getComputedStyle(value).whiteSpace).toBe("nowrap");
      expect(
        within(sidebar).getByRole("button", {
          description: new RegExp(
            `My Mac.*fresh.*${percentage}% remaining.*5 hours.*observed`,
            "u",
          ),
          name: "Quota",
        }),
      ).toBe(button);
      await act(() =>
        resolveSyncFixture(() => {
          button.focus();
        }),
      );
      expect(within(document.body).getByRole("tooltip").textContent).toMatch(/My Mac/u);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(within(document.body).queryByRole("tooltip")).toBeNull();
    },
  );
  it.each([
    ["network", "stale", "verified", "Allowance refresh failed"],
    ["auth-required", "unavailable", "unknown", "Pi Codex sign-in required"],
    ["host-offline", "unavailable", "verified", "Machine offline"],
    ["identity-changed", "unavailable", "unknown", "Account sign-in changed"],
    ["identity-unavailable", "unavailable", "unknown", "Account identity unavailable"],
  ] as const)(
    "explains %s in the focused footer and its accessible description",
    async (reason, state, identity, explanation) => {
      const { button, sidebar } = footerFixture();
      const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
      disposers.push(() => scripts.lifecycle.dispose());
      const data = accountResult({
        reason,
        snapshot: state === "stale" ? fresh(72).snapshot : null,
        state,
      });
      data.accounts[0].identity = identity;
      if (reason === "host-offline") {
        data.machines[0].status = "disconnected";
      }
      const config = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
      mountRefresh(config);
      renderSlot(footerSlot, {}, config);
      await waitFor(() =>
        expect(
          within(sidebar).getByRole("button", {
            description: new RegExp(`${state}; ${explanation};`, "u"),
            name: "Quota",
          }),
        ).toBe(button),
      );
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe(
        state === "stale" ? "72%" : "—",
      );
      if (identity === "unknown") {
        expect(
          within(sidebar).getByRole("button", {
            description: /account identity unverified/u,
            name: "Quota",
          }),
        ).toBe(button);
      }
      await act(() => resolveSyncFixture(() => button.focus()));
      const tooltip = within(document.body).getByRole("tooltip");
      expect(within(tooltip).getByText(`${state} · ${explanation}`).textContent).toBe(
        `${state} · ${explanation}`,
      );
      expect(
        state === "stale"
          ? within(tooltip).getByText("72%").textContent
          : within(tooltip).getByLabelText("Unavailable").textContent,
      ).toBe(state === "stale" ? "72%" : "—");
    },
  );
  it("rejects an unknown RPC reason without exposing its raw text or retaining a current allowance", async () => {
    const { button, sidebar } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const initial = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
    const api = vi
      .fn()
      .mockResolvedValueOnce(accountResult(fresh(72)))
      .mockResolvedValueOnce({
        ...accountResult(fresh(72)),
        accounts: [
          {
            ...accountResult(fresh(72)).accounts[0],
            quota: {
              reason: "private-error-secret-sentinel",
              snapshot: null,
              state: "unavailable",
            },
          },
        ],
      });
    const config = { rpc: { machineAccountsV2: api } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("72%"),
    );
    clock.mockReturnValue(initial + 61_000);
    fireEvent.focus(window);
    await waitFor(() =>
      expect(
        within(sidebar).getByRole("button", {
          description: /stale; Allowance refresh failed;/u,
          name: "Quota",
        }),
      ).toBe(button),
    );
    expect(api).toHaveBeenCalledTimes(2);
    expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("72%");
    await act(() => resolveSyncFixture(() => button.focus()));
    expect(within(document.body).getByRole("tooltip").textContent).toContain(
      "stale · Allowance refresh failed",
    );
    expect(document.body.textContent).not.toContain("private-error-secret-sentinel");
    expect(button.innerHTML).not.toContain("private-error-secret-sentinel");
  });
  it("shares pending reads and freshness clock across footer, icon, and dashboard", async () => {
    const { button } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const initial = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
    const timers = vi.spyOn(globalThis, "setInterval");
    let resolvePending!: (value: ReturnType<typeof accountResult>) => void;
    const api = vi.fn(() => {
      const gate = Promise.withResolvers<ReturnType<typeof accountResult>>();
      resolvePending = gate.resolve;
      return gate.promise;
    });
    const config = { rpc: { machineAccountsV2: api } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    const Battery = app.icons[0].component;
    const icon = render(<Battery />);
    renderSlot(app.navPanels[0], { subPath: "" }, config);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    await act(() =>
      resolveSyncFixture(() => {
        resolvePending(accountResult(fresh(72)));
      }),
    );
    expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("72%");
    await act(() => resolveSyncFixture(() => button.focus()));
    let tooltip = within(document.body).getByRole("tooltip");
    expect(within(tooltip).getByText("72%").textContent).toBe("72%");
    expect(tooltip.textContent).not.toMatch(/\bok\b|refresh failed|sign-in required|Observation/u);
    expect(
      within(document.body).getByRole("button", {
        description: /My Mac; fresh; 72% remaining; 5 hours;.*observed/u,
        name: "Quota",
      }),
    ).toBe(button);
    expect(
      icon.container.querySelector<SVGElement>("[data-battery-fill]")?.dataset.batteryFill,
    ).toBe("72");
    const clocks = timers.mock.calls.filter((args) => args[1] === 1000);
    expect(clocks).toHaveLength(1);
    clock.mockReturnValue(initial + 6 * 60_000);
    act(() => {
      (clocks[0][0] as () => void)();
    });
    expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("72%");
    expect(icon.container.querySelector("[data-battery-fill]")).toBeNull();
    tooltip = within(document.body).getByRole("tooltip");
    expect(
      within(tooltip).getByText("stale · Observation at least 5 minutes old").textContent,
    ).toBe("stale · Observation at least 5 minutes old");
    expect(within(tooltip).getByText("72%").textContent).toBe("72%");
    expect(
      within(document.body).getByRole("button", {
        description: /stale; Observation at least 5 minutes old; 72% remaining;.*observed/u,
        name: "Quota",
      }),
    ).toBe(button);
    clock.mockReturnValue(initial + 86_400_001);
    act(() => (clocks[0][0] as () => void)());
    expect(within(tooltip).getByText("unavailable · Observation expired").textContent).toBe(
      "unavailable · Observation expired",
    );
    expect(within(tooltip).getByLabelText("Unavailable").textContent).toBe("—");
    expect(tooltip.textContent).not.toContain("72%");
    expect(
      within(document.body).getByRole("button", {
        description: /unavailable; Observation expired; unknown% remaining;.*no observation/u,
        name: "Quota",
      }),
    ).toBe(button);
    expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("—");
    expect(api).toHaveBeenCalledTimes(1);
  });
  it("shows inline Codex and Antigravity readouts in the footer and aligned tooltip rows", async () => {
    const { button, sidebar } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const data = accountResult(fresh(12));
    data.accounts.push({
      activity: data.accounts[0].activity,
      identity: "local",
      key: "antigravity-host_1",
      machines: [host.id],
      provider: "antigravity",
      quota: fresh(99),
    });
    const config = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe(
        "12%·99%",
      ),
    );
    const badgeHost = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge]"),
    );
    expect(badgeHost.dataset.bbPlugin).toBe("codex-quota");
    const badge = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge] > [title]"),
    );
    const codexIcon = requireFixtureValue(badge.querySelector('[data-provider-icon="codex"]'));
    const antigravityIcon = requireFixtureValue(
      badge.querySelector('[data-provider-icon="antigravity"]'),
    );
    expect(codexIcon.getAttribute("aria-hidden")).toBe("true");
    expect(codexIcon.getAttribute("width")).toBe("14");
    expect(codexIcon.getAttribute("height")).toBe("14");
    expect(antigravityIcon.getAttribute("aria-hidden")).toBe("true");
    expect(antigravityIcon.getAttribute("width")).toBe("14");
    expect(antigravityIcon.getAttribute("height")).toBe("14");
    expect(within(badge).getByText("12%").parentElement?.className).toContain("text-destructive");
    expect(within(badge).getByText("99%").parentElement?.className).not.toContain(
      "text-destructive",
    );
    expect(badge.getAttribute("title")).not.toContain("Lowest known");
    expect(badge.getAttribute("title")).not.toContain("account identity unverified");
    expect(
      within(sidebar).getByRole("button", {
        description: /Codex 12%, Antigravity 99%.*Antigravity; My Mac; fresh; 99% remaining/u,
        name: "Quota",
      }),
    ).toBe(button);
    await act(() => resolveSyncFixture(() => button.focus()));
    const tooltip = within(document.body).getByRole("tooltip");
    expect(within(tooltip).queryByText("Partial")).toBeNull();
    expect(within(tooltip).queryByText("Shared account")).toBeNull();
    expect(within(tooltip).queryByText("Google Antigravity")).toBeNull();
    expect(within(tooltip).getByText("Codex").textContent).toBe("Codex");
    expect(within(tooltip).getByText("Antigravity").textContent).toBe("Antigravity");
    expect(within(tooltip).getAllByText("My Mac")).toHaveLength(2);
    expect(within(tooltip).getByText("12%").className).toContain("text-destructive");
    expect(within(tooltip).getByText("99%").textContent).toBe("99%");
  });

  it("shows only Antigravity weekly window in dual-provider badge, description, and tooltip even when 5-hour is lower", async () => {
    const { button, sidebar } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const now = Date.UTC(2026, 9, 1, 12);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const data = accountResult(fresh(12));
    data.accounts.push({
      activity: data.accounts[0].activity,
      identity: "local",
      key: "antigravity-host_1",
      machines: [host.id],
      provider: "antigravity",
      quota: freshDual(10, 92, now),
    });
    const config = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe(
        "12%·92%",
      ),
    );
    const badgeHost = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge]"),
    );
    expect(badgeHost.dataset.bbPlugin).toBe("codex-quota");
    const badge = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge] > [title]"),
    );
    const codexIcon = requireFixtureValue(badge.querySelector('[data-provider-icon="codex"]'));
    const antigravityIcon = requireFixtureValue(
      badge.querySelector('[data-provider-icon="antigravity"]'),
    );
    expect(codexIcon.getAttribute("aria-hidden")).toBe("true");
    expect(codexIcon.getAttribute("width")).toBe("14");
    expect(codexIcon.getAttribute("height")).toBe("14");
    expect(antigravityIcon.getAttribute("aria-hidden")).toBe("true");
    expect(antigravityIcon.getAttribute("width")).toBe("14");
    expect(antigravityIcon.getAttribute("height")).toBe("14");
    expect(within(badge).getByText("12%").parentElement?.className).toContain("text-destructive");
    expect(within(badge).getByText("92%").parentElement?.className).not.toContain(
      "text-destructive",
    );
    const title = badge.getAttribute("title") ?? "";
    expect(title).toContain("Codex 12%, Antigravity 92%");
    expect(title).toContain("Antigravity; My Mac; fresh; 92% remaining; 7 days; 1 day left");
    expect(title).not.toContain("10%");
    expect(title).not.toContain("Antigravity; My Mac; fresh; 10%");
    expect(
      within(sidebar).getByRole("button", {
        description:
          /Codex 12%, Antigravity 92%.*Antigravity; My Mac; fresh; 92% remaining; 7 days; 1 day left/u,
        name: "Quota",
      }),
    ).toBe(button);
    await act(() => resolveSyncFixture(() => button.focus()));
    const tooltip = within(document.body).getByRole("tooltip");
    expect(within(tooltip).getByText("92%").className).not.toContain("text-destructive");
    expect(within(tooltip).getByText("7d · 1d").textContent).toBe("7d · 1d");
    expect(tooltip.textContent).not.toContain("10%");
    expect(tooltip.textContent).not.toContain("5h · 2h");
  });

  it("marks Antigravity destructive in badge, tooltip, and battery when its weekly window is low", async () => {
    const { button } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const now = Date.UTC(2026, 9, 1, 12);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const data = accountResult(fresh(72));
    data.accounts.push({
      activity: data.accounts[0].activity,
      identity: "local",
      key: "antigravity-host_1",
      machines: [host.id],
      provider: "antigravity",
      quota: freshDual(95, 12, now),
    });
    const config = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    const Battery = app.icons[0].component;
    const icon = render(<Battery />);
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe(
        "72%·12%",
      ),
    );
    const badgeHost = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge]"),
    );
    expect(badgeHost.dataset.bbPlugin).toBe("codex-quota");
    const badge = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge] > [title]"),
    );
    const codexIcon = requireFixtureValue(badge.querySelector('[data-provider-icon="codex"]'));
    const antigravityIcon = requireFixtureValue(
      badge.querySelector('[data-provider-icon="antigravity"]'),
    );
    expect(codexIcon.getAttribute("aria-hidden")).toBe("true");
    expect(codexIcon.getAttribute("width")).toBe("14");
    expect(codexIcon.getAttribute("height")).toBe("14");
    expect(antigravityIcon.getAttribute("aria-hidden")).toBe("true");
    expect(antigravityIcon.getAttribute("width")).toBe("14");
    expect(antigravityIcon.getAttribute("height")).toBe("14");
    expect(within(badge).getByText("72%").parentElement?.className).not.toContain(
      "text-destructive",
    );
    expect(within(badge).getByText("12%").parentElement?.className).toContain("text-destructive");
    expect(
      icon.container.querySelector<SVGElement>("[data-battery-fill]")?.dataset.batteryFill,
    ).toBe("12");
    await act(() => resolveSyncFixture(() => button.focus()));
    const tooltip = within(document.body).getByRole("tooltip");
    expect(within(tooltip).getByText("12%").className).toContain("text-destructive");
    expect(within(tooltip).getByText("7d · 1d").textContent).toBe("7d · 1d");
    expect(tooltip.textContent).not.toContain("95%");
  });

  it("shows only Antigravity weekly window for single-provider Antigravity badge, tooltip, and battery", async () => {
    const { button, sidebar } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    const now = Date.UTC(2026, 9, 1, 12);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const data = accountResult(freshDual(10, 92, now));
    data.accounts[0] = {
      activity: data.accounts[0].activity,
      identity: "local",
      key: "antigravity-host_1",
      machines: [host.id],
      provider: "antigravity",
      quota: freshDual(10, 92, now),
    };
    const config = { rpc: { machineAccountsV2: () => Promise.resolve(data) } };
    mountRefresh(config);
    renderSlot(footerSlot, {}, config);
    const Battery = app.icons[0].component;
    const icon = render(<Battery />);
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("92%"),
    );
    const badge = requireFixtureValue(
      button.querySelector<HTMLElement>("[data-codex-quota-badge] > [title]"),
    );
    expect(badge.className).not.toContain("text-destructive");
    expect(
      icon.container.querySelector<SVGElement>("[data-battery-fill]")?.dataset.batteryFill,
    ).toBe("92");
    expect(
      within(sidebar).getByRole("button", {
        description:
          /Lowest account allowance; 92%\. Antigravity; My Mac; fresh; 92% remaining; 7 days; 1 day left/u,
        name: "Quota",
      }),
    ).toBe(button);
    await act(() => resolveSyncFixture(() => button.focus()));
    const tooltip = within(document.body).getByRole("tooltip");
    expect(within(tooltip).getByText("92%").className).not.toContain("text-destructive");
    expect(within(tooltip).getByText("7d · 1d").textContent).toBe("7d · 1d");
    expect(tooltip.textContent).not.toContain("10%");
    expect(tooltip.textContent).not.toContain("5h ·");
  });
  it("ignores an old owner's late account result after a new owner starts", async () => {
    const { button } = footerFixture();
    const scripts = await mountPluginContentScripts(app, { pluginId: "codex-quota" });
    disposers.push(() => scripts.lifecycle.dispose());
    let resolvePending!: (value: ReturnType<typeof accountResult>) => void;
    const old = vi.fn(() => {
      const gate = Promise.withResolvers<ReturnType<typeof accountResult>>();
      resolvePending = gate.resolve;
      return gate.promise;
    });
    const owner = mountRefresh({ rpc: { machineAccountsV2: old } });
    renderSlot(footerSlot, {}, options);
    await waitFor(() => expect(old).toHaveBeenCalledTimes(1));
    owner.lifecycle.unmount();
    mountRefresh({
      rpc: { machineAccountsV2: () => resolveSyncFixture(() => accountResult(fresh(25))) },
    });
    await waitFor(() =>
      expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("25%"),
    );
    await act(() =>
      resolveSyncFixture(() => {
        resolvePending(accountResult(fresh(88)));
      }),
    );
    expect(button.querySelector("[data-codex-quota-badge] > [title]")?.textContent).toBe("25%");
  });
  it.each([6 * 60_000, 86_400_001])(
    "keeps icons neutral after owner disposal and %i ms",
    async (elapsed) => {
      const initial = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
      const owner = mountRefresh({
        rpc: { machineAccountsV2: () => resolveSyncFixture(() => accountResult(fresh(72))) },
      });
      const Battery = app.icons[0].component;
      const icon = render(<Battery />);
      await waitFor(() => expect(icon.container.querySelector("[data-battery-fill]")).toBeTruthy());
      owner.lifecycle.unmount();
      clock.mockReturnValue(initial + elapsed);
      const later = render(<Battery />);
      expect(icon.container.querySelector("[data-battery-fill]")).toBeNull();
      expect(later.container.querySelector("[data-battery-fill]")).toBeNull();
    },
  );
});
