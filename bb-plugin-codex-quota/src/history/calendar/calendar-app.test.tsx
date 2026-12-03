// @vitest-environment jsdom
import { act, cleanup, fireEvent, within, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dashboardFixture, reportFixture } from "../../machines/app.test-support.js";
import { reportsFixture } from "../../machines/machines.test-support.js";
import { resolveSyncFixture } from "../../fixture-reply.test-support.js";
import { calendarEmptySnapshot, calendarSnapshot } from "./calendar-test-support.js";
import { latestStart, shiftDate } from "./calendar-time.js";
import type { CalendarQuery } from "./calendar-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

it("keeps the chart clear of generic notices during preparation", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  const f = await dashboardFixture();
  f.machinePreparation.mockResolvedValue({ progress: "synthetic-pending", state: "pending" });
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("table", { name: "Daily recorded usage" });
  expect(q.queryByText(/Preparing newly recorded history/u)).toBeNull();
  expect(q.queryByText(/Calendar dates use/u)).toBeNull();
  expect(q.queryByText(/Unknown dates are not certified zero/u)).toBeNull();
  expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const requested = (input: unknown) => (input as { query: CalendarQuery }).query;
const pageFixture = async function pageFixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  const f = await dashboardFixture();
  const page = f.page();
  return { ...f, q: within(page.container), view: page };
};
it("opens the latest thirty dates through today", async () => {
  const f = await pageFixture();
  await f.q.findByRole("table", { name: "Daily recorded usage" });
  expect(requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]).startDate).toBe(
    latestStart(Date.now(), "UTC"),
  );
  expect(f.q.getByText("Sep 2 – Oct 1").getAttribute("title")).toBe("2026-09-02 – 2026-10-01");
  expect(f.q.queryByText(/Preparing newly/u)).toBeNull();
});
it("navigates the retained chart without opening collection or import controls", async () => {
  const f = await pageFixture();
  await f.q.findByRole("group", { name: "Daily recorded values" });
  const old = requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]);
  fireEvent.click(f.q.getByRole("button", { name: "Previous 30 days" }));
  await waitFor(() =>
    expect(requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]).startDate).toBe(
      shiftDate(old.startDate, -30),
    ),
  );
  fireEvent.click(f.q.getByRole("button", { name: "Latest" }));
  await waitFor(() =>
    expect(requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]).startDate).toBe(
      old.startDate,
    ),
  );
  expect(f.selectHost).not.toHaveBeenCalled();
  expect(f.historyReadiness).not.toHaveBeenCalled();
  expect(f.collectorControl).not.toHaveBeenCalled();
  expect(f.historicalImport).not.toHaveBeenCalled();
  expect(
    f.machineReports.mock.calls.every(
      ([input]) =>
        !(input as { prepare: boolean }).prepare && !(input as { refresh: boolean }).refresh,
    ),
  ).toBe(true);
});
it("changes metrics locally without another report or preparation request", async () => {
  const f = await pageFixture();
  await f.q.findByRole("group", { name: "Daily recorded values" });
  const reads = f.machineReports.mock.calls.length;
  const preparations = f.machinePreparation.mock.calls.length;
  fireEvent.click(f.q.getByRole("button", { name: "Cost" }));
  expect(f.machineReports).toHaveBeenCalledTimes(reads);
  expect(f.machinePreparation).toHaveBeenCalledTimes(preparations);
  expect(f.q.queryByText("Daily values")).toBeNull();
});
it("hides the previous date range immediately and ignores its late response", async () => {
  const f = await pageFixture();
  await f.q.findByRole("group", { name: "Daily recorded values" });
  let done!: (value: unknown) => void;
  f.machineReports.mockImplementationOnce(() => {
    const gate = Promise.withResolvers<unknown>();
    done = gate.resolve;
    return gate.promise;
  });
  fireEvent.click(f.q.getByRole("button", { name: "Previous 30 days" }));
  await waitFor(() => expect(done).toBeTypeOf("function"));
  expect(f.q.queryByRole("group", { name: "Daily recorded values" })).toBeNull();
  const oldQuery = requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]);
  fireEvent.click(f.q.getByRole("button", { name: "Latest" }));
  await f.q.findByRole("group", { name: "Daily recorded values" });
  const old = reportsFixture(oldQuery);
  old.machines[0].report = { reason: "host-offline", state: "unavailable" };
  await act(() =>
    resolveSyncFixture(() => {
      done(old);
    }),
  );
  expect(f.q.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand");
});
it("makes a missing viewer time zone explicit and sends no report or ingestion request", async () => {
  const f = await dashboardFixture();
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
    throw new Error("Timezone unavailable");
  });
  const page = f.page();
  await within(page.container).findByText(/Viewer time zone unavailable/u);
  expect(f.machineReports).not.toHaveBeenCalled();
  expect(f.machinePreparation).not.toHaveBeenCalled();
});
it.each(["unknown", "observed-inactivity"] as const)(
  "keeps %s dates distinct from invented zero usage",
  async (state) => {
    const f = await dashboardFixture();
    f.machineReports.mockImplementation((input) =>
      resolveSyncFixture(() => reportFixture(calendarEmptySnapshot(requested(input), state))),
    );
    const page = f.page();
    const q = within(page.container);
    await q.findByRole("table", { name: "Daily recorded usage" });
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe(
      state === "unknown" ? "Unknown" : "0",
    );
    expect(
      within(q.getByRole("table", { name: "Daily recorded usage" })).getAllByRole("row").length,
    ).toBe(31);
  },
);
it("does not draw monetary zero when accepted records have no captured prices", async () => {
  const f = await dashboardFixture();
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() => reportFixture(calendarSnapshot(requested(input)))),
  );
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("table", { name: "Daily recorded usage" });
  fireEvent.click(q.getByRole("button", { name: "Cost" }));
  expect(q.getByLabelText("Captured cost subtotal").textContent).toBe("Unknown");
  expect(q.getAllByText(/0 of 60 accepted records priced/u)).toBeTruthy();
  expect(q.queryByText(/Recorded usage can be incomplete/u)).toBeNull();
  expect(
    q.queryByText(/Dollar values are captured estimates, not subscription spending/u),
  ).toBeNull();
  expect(q.queryByText(/tokens excluded\.$/u)).toBeNull();
});
it("retains recorded offline values without cached summary notice", async () => {
  const f = await dashboardFixture();
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() => {
      const data = reportsFixture(requested(input));
      data.machines[0].cached = true;
      data.machines[0].machine.status = "disconnected";
      return data;
    }),
  );
  const page = f.page();
  const q = within(page.container);
  await waitFor(() =>
    expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand"),
  );
  expect(q.queryByText(/Last-known summaries retained/u)).toBeNull();
  expect(q.queryByText(/newer usage is unknown/u)).toBeNull();
});
it("does not turn absent history into zero, or hide independently available account allowance", async () => {
  const f = await dashboardFixture();
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() => {
      const data = reportsFixture(requested(input));
      for (const row of data.machines) {
        row.report = { reason: "host-offline", state: "unavailable" };
      }
      return data;
    }),
  );
  const page = f.page();
  const q = within(page.container);
  await q.findByText(/No usable recorded history/u);
  expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("—");
  expect(q.getByText("63%")).toBeTruthy();
});
it("retries a chart failure without refreshing allowance or installing collection", async () => {
  const f = await dashboardFixture();
  f.machineReports.mockRejectedValue(new Error("private diagnostic"));
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("button", { name: "Retry chart" });
  expect(page.container.textContent).not.toContain("private diagnostic");
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() => reportsFixture(requested(input))),
  );
  fireEvent.click(q.getByRole("button", { name: "Retry chart" }));
  await q.findByRole("group", { name: "Daily recorded values" });
  expect(f.machineAccounts).toHaveBeenCalledTimes(1);
  expect(f.collectorControl).not.toHaveBeenCalled();
  expect(f.historicalImport).not.toHaveBeenCalled();
});
it("keeps the chart visible without stopped-preparation controls when preparation stops, and restarts via header Refresh", async () => {
  const f = await dashboardFixture();
  f.machinePreparation.mockResolvedValue({
    progress: "",
    reason: "unsupported",
    state: "unavailable",
  });
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("group", { name: "Daily recorded values" });
  await waitFor(() => expect(f.machinePreparation).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(f.machineAccounts).toHaveBeenCalledTimes(1));
  await act(async () => {
    await Promise.resolve();
  });
  expect(q.queryByText(/History preparation stopped/u)).toBeNull();
  expect(q.queryByRole("button", { name: "Retry preparation" })).toBeNull();
  const refreshButton = q.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
  await waitFor(() => expect(refreshButton.disabled).toBe(false));
  const reportsBefore = f.machineReports.mock.calls.length;
  fireEvent.click(refreshButton);
  await waitFor(() => {
    expect(f.machinePreparation).toHaveBeenCalledTimes(2);
    expect(f.machineReports).toHaveBeenCalledTimes(reportsBefore + 1);
    expect(f.machineAccounts).toHaveBeenCalledTimes(2);
  });
  expect(f.machineAccounts).toHaveBeenLastCalledWith({ includeActivity: false, refresh: true });
  expect(f.historyReadiness).not.toHaveBeenCalled();
  expect(f.collectorControl).not.toHaveBeenCalled();
  expect(f.historicalImport).not.toHaveBeenCalled();
});
it("ignores report completion after the public slot unmounts", async () => {
  const f = await dashboardFixture();
  let done!: (value: unknown) => void;
  f.machineReports.mockImplementation(() => {
    const gate = Promise.withResolvers<unknown>();
    done = gate.resolve;
    return gate.promise;
  });
  const page = f.page();
  await waitFor(() => expect(done).toBeTypeOf("function"));
  const query = requested(requireFixtureValue(f.machineReports.mock.lastCall)[0]);
  page.lifecycle.unmount();
  await act(() =>
    resolveSyncFixture(() => {
      done(reportsFixture(query));
    }),
  );
  expect(page.container.textContent).toBe("");
});
it("keeps a previous valid subtotal after a malformed response for the same range", async () => {
  const f = await dashboardFixture();
  let finish!: (value: unknown) => void;
  let reads = 0;
  f.machinePreparation.mockImplementationOnce(() => {
    const gate = Promise.withResolvers<unknown>();
    finish = gate.resolve;
    return gate.promise;
  });
  f.machineReports.mockImplementation((input) =>
    resolveSyncFixture(() =>
      (reads += 1) === 1 ? reportsFixture(requested(input)) : { machines: "invalid" },
    ),
  );
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("group", { name: "Daily recorded values" });
  await act(() =>
    resolveSyncFixture(() => {
      finish({ progress: "ready", state: "settled" });
    }),
  );
  await q.findByRole("button", { name: "Retry chart" });
  expect(q.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand");
  expect(q.queryByText(/Recorded values are out of date/u)).toBeNull();
});
