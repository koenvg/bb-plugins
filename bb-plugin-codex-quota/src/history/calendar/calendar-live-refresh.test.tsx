// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dashboardFixture } from "../../machines/app.test-support.js";
import { reportsFixture } from "../../machines/machines.test-support.js";
import { resolveSyncFixture } from "../../fixture-reply.test-support.js";
import type { CalendarQuery } from "./calendar-contract.js";

const tickMicrotasks = async (remaining: number): Promise<void> => {
  if (remaining <= 0) {
    return;
  }
  await Promise.resolve();
  await tickMicrotasks(remaining - 1);
};
const flush = async () => {
  await act(async () => {
    await tickMicrotasks(20);
  });
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("refreshes the visible graph on its own cadence without adding account owners or collection actions", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  const f = await dashboardFixture();
  f.data.accounts[0].quota = { reason: "auth-required", snapshot: null, state: "unavailable" };
  const page = f.page();
  const settings = f.settings();
  await flush();
  expect(within(page.container).getByRole("group", { name: "Daily recorded values" })).toBeTruthy();
  expect(f.machineAccounts).toHaveBeenCalledTimes(1);
  const chartReads = f.machineReports.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(f.machinePreparation).toHaveBeenCalledTimes(3);
  expect(f.machineReports).toHaveBeenCalledTimes(chartReads + 2);
  expect(
    f.machineReports.mock.calls.every(
      ([input]) => (input as { query: CalendarQuery }).query.group === "workspace",
    ),
  ).toBe(true);
  expect(
    f.machineAccounts.mock.calls.every(([input]) => !(input as { refresh: boolean }).refresh),
  ).toBe(true);
  expect(f.selectHost).not.toHaveBeenCalled();
  expect(f.collectorControl).not.toHaveBeenCalled();
  expect(f.historicalImport).not.toHaveBeenCalled();
  expect(
    settings.inspection.rpcCalls.filter((call) => call.method === "machineReports"),
  ).toHaveLength(0);
  page.lifecycle.unmount();
  settings.lifecycle.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(vi.getTimerCount()).toBe(0);
}, 15_000);
it("keeps the chart visible without refresh or stopped-preparation controls while stopped, and stops on unmount", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  const f = await dashboardFixture();
  f.machinePreparation.mockResolvedValue({
    progress: "",
    reason: "storage-unavailable",
    state: "unavailable",
  });
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() => reportsFixture((input as { query: CalendarQuery }).query, Date.now())),
  );
  const page = f.page();
  const q = within(page.container);
  await flush();
  expect(q.getByRole("group", { name: "Daily recorded values" })).toBeTruthy();
  expect(q.queryByText(/History preparation stopped/u)).toBeNull();
  expect(q.queryByRole("button", { name: "Retry preparation" })).toBeNull();
  expect(q.queryByRole("button", { name: "Refresh chart" })).toBeNull();
  expect(q.queryByText(/Recorded values are out of date/u)).toBeNull();
  await act(() =>
    resolveSyncFixture(() => {
      vi.advanceTimersByTime(301_000);
    }),
  );
  await flush();
  expect(q.getByRole("group", { name: "Daily recorded values" })).toBeTruthy();
  expect(q.queryByText(/History preparation stopped/u)).toBeNull();
  expect(q.queryByRole("button", { name: "Retry preparation" })).toBeNull();
  expect(q.queryByRole("button", { name: "Refresh chart" })).toBeNull();
  expect(q.queryByText(/Recorded values are out of date/u)).toBeNull();
  expect(f.machinePreparation).toHaveBeenCalledTimes(1);
  expect(f.machineReports).toHaveBeenCalledTimes(1);
  f.machinePreparation.mockResolvedValue({ progress: "ready", state: "settled" });
  fireEvent.click(q.getByRole("button", { name: "Refresh" }));
  await flush();
  expect(f.machinePreparation).toHaveBeenCalledTimes(2);
  expect(f.machinePreparation).toHaveBeenLastCalledWith({ refresh: true });
  expect(f.machineReports).toHaveBeenCalledTimes(3);
  fireEvent.click(q.getByRole("button", { name: "Refresh" }));
  await flush();
  expect(f.machinePreparation).toHaveBeenCalledTimes(3);
  expect(f.machinePreparation).toHaveBeenLastCalledWith({ refresh: true });
  expect(f.machineReports).toHaveBeenCalledTimes(5);
  page.lifecycle.unmount();
  const calls = page.inspection.rpcCalls.length;
  await act(() =>
    resolveSyncFixture(() => {
      vi.advanceTimersByTime(300_000);
    }),
  );
  fireEvent(document, new Event("visibilitychange"));
  fireEvent(window, new Event("focus"));
  await flush();
  expect(page.inspection.rpcCalls).toHaveLength(calls);
  expect(vi.getTimerCount()).toBe(0);
}, 15_000);
