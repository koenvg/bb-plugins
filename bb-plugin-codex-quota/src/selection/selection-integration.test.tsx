// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { dashboardFixture } from "../machines/app.test-support.js";
import { setHistoryManagementOpen } from "../history/history-test-support.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

afterEach(cleanup);
const deferred = <T,>() => {
  let resolvePending!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePending = resolve;
  });
  return { promise, resolve: resolvePending };
};
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "isolates management changes from combined usage, switch back=%s late readiness=%s",
  async (back, late) => {
    const f = await dashboardFixture();
    const selection = deferred<{ hostId: string; generation: number }>();
    const stale = deferred<unknown>();
    const ready = requireFixtureValue(f.historyReadiness.getMockImplementation());
    let selected = 0;
    f.selectHost.mockImplementation(async (raw) => {
      const { hostId } = raw as { hostId: string };
      if ((selected += 1) === 1) {
        return { generation: 1, hostId };
      }
      if (hostId === "host_two") {
        return selection.promise;
      }
      return { generation: 3, hostId };
    });
    const dashboard = within(f.page().container);
    const settings = f.settings();
    const q = within(settings.container);
    await dashboard.findByText("63%", { exact: false });
    await setHistoryManagementOpen(settings.container);
    await q.findByText("History not configured on this host.");
    if (late) {
      f.historyReadiness.mockImplementationOnce(async () => stale.promise);
      fireEvent.click(q.getByRole("button", { name: "Check readiness" }));
      await waitFor(() => expect(f.historyReadiness.mock.calls.length).toBe(2));
    }
    fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[1]);
    expect(q.queryByRole("region", { name: "History readiness" })).toBeNull();
    expect(dashboard.getByText("63%", { exact: false }).textContent).toBe("63%");
    expect(dashboard.getByLabelText("Recorded token subtotal").textContent).toBe("1.2 thousand");
    if (back) {
      fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[0]);
    }
    await act(
      fixtureReply(() => {
        if (late) {
          stale.resolve({
            collection: null,
            collector: "incompatible",
            reason: "collector-incompatible",
            state: "unavailable",
            storage: "unavailable",
            writer: "unavailable",
          });
        }
        selection.resolve({ generation: 2, hostId: "host_two" });
      }),
    );
    await q.findByText("History not configured on this host.");
    expect(requireFixtureValue(f.historyReadiness.mock.lastCall)[0]).toEqual({
      generation: back ? 3 : 2,
      hostId: back ? "host_one" : "host_two",
    });
    expect(q.queryByText(/Collector is incompatible/u)).toBeNull();
    expect(f.collectorControl).not.toHaveBeenCalled();
    expect(
      f.historicalImport.mock.calls.every(
        ([input]) => (input as { command: { action: string } }).command.action === "status",
      ),
    ).toBe(true);
    expect(ready).toBeTypeOf("function");
  },
);
it("does not dispatch management reads while an explicit machine choice is pending", async () => {
  const f = await dashboardFixture();
  const pending = deferred<{ hostId: string; generation: number }>();
  f.selectHost
    .mockImplementationOnce(() => Promise.resolve({ generation: 1, hostId: "host_one" }))
    .mockImplementationOnce(async () => pending.promise);
  const page = f.settings();
  const q = within(page.container);
  await setHistoryManagementOpen(page.container);
  await q.findByText("History not configured on this host.");
  const reads = f.historyReadiness.mock.calls.length;
  fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[1]);
  await q.findByText("Opening machine history…");
  expect(f.historyReadiness).toHaveBeenCalledTimes(reads);
  expect(f.collectorControl).not.toHaveBeenCalled();
  await act(
    fixtureReply(() => {
      pending.resolve({ generation: 2, hostId: "host_two" });
    }),
  );
  await q.findByText("History not configured on this host.");
  expect(requireFixtureValue(f.historyReadiness.mock.lastCall)[0]).toEqual({
    generation: 2,
    hostId: "host_two",
  });
});
it("blocks a queued collector request when a same-turn machine choice starts", async () => {
  const f = await dashboardFixture();
  const pending = deferred<{ hostId: string; generation: number }>();
  f.selectHost
    .mockImplementationOnce(() => Promise.resolve({ generation: 1, hostId: "host_one" }))
    .mockImplementationOnce(async () => pending.promise);
  const page = f.settings();
  const q = within(page.container);
  await setHistoryManagementOpen(page.container);
  await q.findByText("History not configured on this host.");
  requireFixtureValue(q.getByText("Collection and privacy").closest("details")).open = true;
  const install = q.getByRole("button", { name: "Install collector" });
  await act(async () => {
    fireEvent.click(install);
    fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[1]);
    await Array.from({ length: 10 }).reduce(async (previous) => {
      await previous;
      await Promise.resolve();
    }, Promise.resolve());
  });
  expect(f.collectorControl).not.toHaveBeenCalled();
  await act(
    fixtureReply(() => {
      pending.resolve({ generation: 2, hostId: "host_two" });
    }),
  );
});
