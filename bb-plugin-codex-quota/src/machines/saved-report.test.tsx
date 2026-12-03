// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dashboardFixture } from "./app.test-support.js";
import { reportsFixture } from "./machines.test-support.js";
import { resolveSyncFixture } from "../fixture-reply.test-support.js";
import { useMachineReport } from "./use-report.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { calendarEmptySnapshot } from "../history/calendar/calendar-test-support.js";
import { latestStart, shiftDate } from "../history/calendar/calendar-time.js";

const now = Date.parse("2026-10-01T12:00:00Z");
const query: CalendarQuery = {
  group: "workspace",
  includeUncertain: true,
  scope: { kind: "host" },
  startDate: "2026-09-02",
  timezone: "UTC",
};
const deferred = <T,>() => {
  return Promise.withResolvers<T>();
};
const observation = function observation(q: CalendarQuery, tokens = 1200, cached = false) {
  const value = reportsFixture(q, now);
  for (const row of value.machines) {
    row.cached = cached;
    if (row.report.state === "unavailable") {
      throw new Error("Fixture unavailable");
    }
    const { report } = row;
    const reportTokens = tokens / 2;
    report.summary.totalTokens = reportTokens;
    report.days[14].totalTokens = reportTokens;
    report.days[14].classes = { state: "unavailable" };
  }
  return value;
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("renders saved 1200 and cost 6 in the real dashboard before live and preparation settle", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const f = await dashboardFixture();
  const live = deferred<unknown>();
  const prepare = deferred<unknown>();
  const threads = deferred<unknown>();
  f.machinePreparation.mockReturnValue(prepare.promise);
  f.machineReports.mockImplementation(() => live.promise);
  f.machineReportSnapshot.mockImplementation((input) => {
    const q = (input as { query: CalendarQuery }).query;
    return q.group === "thread" ? threads.promise : Promise.resolve(observation(q, 1200, true));
  });
  const page = f.page();
  const q = within(page.container);
  await waitFor(() =>
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand"),
  );
  expect(q.getByLabelText("Recorded token subtotal").title).toBe("1,200 tokens");
  expect(q.getByLabelText("Captured cost subtotal").textContent).toBe("$6.00");
  expect(q.queryByText(/Last-known summaries/u)).toBeNull();
  expect(q.getByText("Refreshing…").textContent).toBe("Refreshing…");
  expect((q.getByRole("button", { name: "Previous 30 days" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  const count = f.machineReports.mock.calls.length;
  fireEvent.click(q.getByRole("button", { name: "Cost" }));
  expect(f.machineReports.mock.calls.length).toBe(count);
  await act(() =>
    resolveSyncFixture(() =>
      live.resolve(
        observation((f.machineReports.mock.calls[0][0] as { query: CalendarQuery }).query, 1800),
      ),
    ),
  );
  await waitFor(() =>
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.8 thousand"),
  );
  expect(q.queryByText(/Last-known summaries/u)).toBeNull();
  expect([
    f.historyReadiness.mock.calls.length,
    f.collectorControl.mock.calls.length,
    f.historicalImport.mock.calls.length,
  ]).toEqual([0, 0, 0]);
  page.lifecycle.unmount();
});

it("does not let a hanging saved lookup delay a cold live report or let a late snapshot overwrite it", async () => {
  const saved = deferred<unknown>();
  const read = vi.fn(() => resolveSyncFixture(() => observation(query, 1800)));
  const hook = renderHook(() => useMachineReport(query, 0, read, () => saved.promise));
  await waitFor(() =>
    expect(hook.result.current.view?.summary).toMatchObject({ capturedCost: 6, totalTokens: 1800 }),
  );
  await act(() => resolveSyncFixture(() => saved.resolve(observation(query, 1200, true))));
  expect(hook.result.current.view?.summary.totalTokens).toBe(1800);
  expect(hook.result.current.current?.machines.map((row) => row.cached)).toEqual([false, false]);
});

it("retains same-query known marked values on rejection and clears them on authoritative removal", async () => {
  let revision = 0;
  const read = vi.fn((): Promise<unknown> => resolveSyncFixture(() => observation(query, 1800)));
  const hook = renderHook(() =>
    useMachineReport(query, revision, read, () =>
      resolveSyncFixture(() => observation(query, 1200, true)),
    ),
  );
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(1800));
  read.mockRejectedValueOnce(new Error("transient"));
  revision += 1;
  hook.rerender();
  await waitFor(() => expect(hook.result.current.failed).toBe(true));
  expect(hook.result.current.view?.summary).toMatchObject({ capturedCost: 6, totalTokens: 1800 });
  expect(hook.result.current.current?.machines.map((row) => row.cached)).toEqual([true, true]);
  read.mockResolvedValueOnce({ cache: "saved", machines: [], truncated: false });
  await act(() => resolveSyncFixture(() => hook.result.current.retry()));
  await waitFor(() => expect(hook.result.current.failed).toBe(false));
  expect(hook.result.current.view).toBeNull();
  expect(hook.result.current.current?.machines).toEqual([]);
});

it("retires both saved and live A-to-B-to-A responses and cannot publish after unmount", async () => {
  const aSaved = deferred<unknown>();
  const aLive = deferred<unknown>();
  const bSaved = deferred<unknown>();
  const bLive = deferred<unknown>();
  const read = vi
    .fn()
    .mockReturnValueOnce(aLive.promise)
    .mockReturnValueOnce(bLive.promise)
    .mockResolvedValue(observation(query, 1800));
  const saved = vi
    .fn()
    .mockReturnValueOnce(aSaved.promise)
    .mockReturnValueOnce(bSaved.promise)
    .mockResolvedValue(observation(query, 1200, true));
  let selected = query;
  const hook = renderHook(() => useMachineReport(selected, 0, read, saved));
  await waitFor(() => expect(read.mock.calls.length).toBe(1));
  selected = { ...query, startDate: "2026-08-03" };
  hook.rerender();
  await waitFor(() => expect(read.mock.calls.length).toBe(2));
  selected = query;
  hook.rerender();
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(1800));
  await act(() =>
    resolveSyncFixture(() => {
      aSaved.resolve(observation(query, 1200, true));
      aLive.resolve(observation(query, 1200));
      bSaved.resolve(observation(selected, 2400, true));
      bLive.resolve(observation(selected, 2400));
    }),
  );
  expect(hook.result.current.view?.summary.totalTokens).toBe(1800);
  const pending = deferred<unknown>();
  read.mockReturnValueOnce(pending.promise);
  act(() => hook.result.current.retry());
  await waitFor(() => expect(read.mock.calls.length).toBe(4));
  hook.unmount();
  await act(() => resolveSyncFixture(() => pending.resolve(observation(query, 2400))));
  expect(hook.result.current.view?.summary.totalTokens).toBe(1800);
});

it("performs one trailing live read when preparation settles during an outstanding read", async () => {
  const first = deferred<unknown>();
  const next = deferred<unknown>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  let revision = 0;
  const hook = renderHook(() =>
    useMachineReport(query, revision, read, () =>
      resolveSyncFixture(() => observation(query, 1200, true)),
    ),
  );
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(1200));
  revision = 1;
  hook.rerender();
  revision = 2;
  hook.rerender();
  expect(read.mock.calls.length).toBe(1);
  await act(() => resolveSyncFixture(() => first.resolve(observation(query, 1800))));
  await waitFor(() => expect(read.mock.calls.length).toBe(2));
  expect(hook.result.current.view?.summary.totalTokens).toBe(1800);
  await act(() => resolveSyncFixture(() => next.resolve(observation(query, 2400))));
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(2400));
});

it("uses a replacement reader on retry without restarting the same query", async () => {
  const first = vi.fn().mockResolvedValue(observation(query, 1200));
  const replacement = vi.fn().mockResolvedValue(observation(query, 2400));
  const hook = renderHook(({ selected, read }) => useMachineReport(selected, 0, read), {
    initialProps: { read: first, selected: query },
  });
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(1200));
  hook.rerender({ read: replacement, selected: { ...query } });
  expect(replacement).not.toHaveBeenCalled();

  act(() => hook.result.current.retry());
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(2400));
  expect(first).toHaveBeenCalledTimes(1);
  expect(replacement).toHaveBeenCalledExactlyOnceWith({ prepare: false, query, refresh: false });
});

it("preserves a certified zero while its live reread is pending", async () => {
  const zero = reportsFixture(query, now);
  for (const row of zero.machines) {
    row.report = calendarEmptySnapshot(query, "observed-inactivity");
  }
  const held = deferred<unknown>();
  const read = vi.fn().mockResolvedValueOnce(zero).mockReturnValueOnce(held.promise);
  let revision = 0;
  const hook = renderHook(() => useMachineReport(query, revision, read));
  await waitFor(() => expect(hook.result.current.view?.summary.totalTokens).toBe(0));
  revision = 1;
  hook.rerender();
  await waitFor(() => expect(read.mock.calls.length).toBe(2));
  expect(hook.result.current.refreshing).toBe(true);
  expect(hook.result.current.view?.days.every((day) => day.coverage.zero)).toBe(true);
  expect(hook.result.current.current?.machines.map((row) => row.cached)).toEqual([false, false]);
});

it("keeps Next enabled when Previous loads an overlapping latest snapshot or an unavailable range", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const yesterday = Date.parse("2026-09-30T18:00:00Z");
  vi.setSystemTime(now);
  const f = await dashboardFixture();
  const livePrev = deferred<unknown>();
  f.machineReportSnapshot.mockImplementation((input) => {
    const q = (input as { query: CalendarQuery }).query;
    const latest = latestStart(now, q.timezone);
    if (q.startDate === shiftDate(latest, -30)) {
      const yesterdaySnapshot = observation({ ...q, startDate: shiftDate(latest, -1) }, 1200, true);
      for (const row of yesterdaySnapshot.machines) {
        if (row.report.state !== "unavailable") {
          row.report.observedAt = new Date(yesterday).toISOString();
          row.report.next = false;
          row.report.previous = true;
        }
      }
      return Promise.resolve(yesterdaySnapshot);
    }
    return Promise.resolve(observation(q, 1200, true));
  });
  f.machineReports.mockImplementation((input) => {
    const q = (input as { query: CalendarQuery }).query;
    const latest = latestStart(now, q.timezone);
    if (q.startDate === shiftDate(latest, -30)) {
      return livePrev.promise;
    }
    const result = observation(q, 1800, false);
    for (const row of result.machines) {
      if (row.report.state !== "unavailable") {
        row.report.next = q.startDate < latest;
        row.report.previous = true;
      }
    }
    return Promise.resolve(result);
  });
  const page = f.page();
  const q = within(page.container);
  await waitFor(() =>
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.8 thousand"),
  );
  const previous = q.getByRole("button", { name: "Previous 30 days" }) as HTMLButtonElement;
  const next = q.getByRole("button", { name: "Next 30 days" }) as HTMLButtonElement;
  expect(next.disabled).toBe(true);
  fireEvent.click(previous);
  await waitFor(() => expect(q.getByText("Refreshing…")).toBeTruthy());
  expect(next.disabled).toBe(false);
  await act(() =>
    resolveSyncFixture(() => livePrev.resolve({ cache: "saved", machines: [], truncated: false })),
  );
  await waitFor(() => expect(q.getByText(/No usable recorded history/u)).toBeTruthy());
  expect(next.disabled).toBe(false);
  fireEvent.click(next);
  await waitFor(() =>
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.8 thousand"),
  );
  expect(next.disabled).toBe(true);
  page.lifecycle.unmount();
});
