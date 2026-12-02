// @vitest-environment jsdom
import { act, cleanup, fireEvent, within, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { dashboardFixture } from "../machines/app.test-support.js";
import { setHistoryManagementOpen } from "./history-test-support.js";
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
it("keeps one account owner and the official link while history is unconfigured", async () => {
  const f = await dashboardFixture();
  const page = f.page();
  const settings = f.settings();
  const q = within(settings.container);
  await setHistoryManagementOpen(settings.container);
  await q.findByText("History not configured on this host.");
  fireEvent.click(q.getByRole("button", { name: "Check readiness" }));
  await waitFor(() => expect(f.historyReadiness).toHaveBeenCalledTimes(2));
  expect(f.machineAccounts).toHaveBeenCalledTimes(1);
  expect(q.getByText("63%")).toBeTruthy();
  expect(q.getByRole("link", { name: "Open Codex Usage" }).getAttribute("href")).toBe(
    "https://chatgpt.com/settings/usage?tab=overview",
  );
  expect(f.collectorControl).not.toHaveBeenCalled();
  expect(within(page.container).queryByRole("region", { name: "History readiness" })).toBeNull();
});
it.each([false, true])(
  "does not block selected-machine management on a held allowance refresh, switch back=%s",
  async (back) => {
    const f = await dashboardFixture();
    const settings = f.settings();
    const q = within(settings.container);
    await setHistoryManagementOpen(settings.container);
    await q.findByText("History not configured on this host.");
    let finish!: (value: unknown) => void;
    f.machineAccounts.mockImplementationOnce(() => {
      const gate = Promise.withResolvers<unknown>();
      finish = gate.resolve;
      return gate.promise;
    });
    fireEvent.click(q.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[1]);
    await q.findByText("History not configured on this host.");
    if (back) {
      fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[0]);
      await q.findByText("History not configured on this host.");
    }
    expect(requireFixtureValue(f.historyReadiness.mock.lastCall)[0]).toMatchObject({
      hostId: back ? "host_one" : "host_two",
    });
    expect((q.getByRole("button", { name: "Check readiness" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(f.collectorControl).not.toHaveBeenCalled();
    await act(
      fixtureReply(() => {
        finish(f.data);
      }),
    );
  },
);
