// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { flushSync } from "react-dom";
import { makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { importUnavailable } from "./import/import-contract.js";
import { setHistoryManagementOpen } from "./history-test-support.js";
import { metadataFixture, dashboardFixture } from "../machines/app.test-support.js";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { resolveSyncFixture } from "../machines/machines.test-support.js";

const promiseFixture = function promiseFixture<Args extends unknown[], T>(
  build: (...args: Args) => T,
) {
  return (...args: Args) => resolveSyncFixture(() => build(...args));
};

const app = await loadPluginApp(() => import("../plugin/app.js"));
afterEach(cleanup);

it("keeps management idle during chart navigation and opens only the explicitly chosen machine", async () => {
  const f = await dashboardFixture();
  const page = f.page();
  const q = within(page.container);
  await q.findByRole("group", { name: "Daily recorded values" });
  fireEvent.click(q.getByRole("button", { name: "Previous 30 days" }));
  expect(f.selectHost).not.toHaveBeenCalled();
  expect(f.historyReadiness).not.toHaveBeenCalled();
  expect(f.historicalImport).not.toHaveBeenCalled();
  const settings = f.settings();
  await setHistoryManagementOpen(settings.container);
  await waitFor(() => expect(f.historyReadiness).toHaveBeenCalledTimes(1));
  expect(f.selectHost.mock.lastCall?.[0]).toEqual({ hostId: "host_one" });
  expect(f.historyReadiness.mock.lastCall?.[0]).toMatchObject({ hostId: "host_one" });
});

const fixture = function fixture() {
  const missing = {
    collector: "missing",
    reason: "not-configured",
    state: "not-configured",
    storage: "unconfigured",
    writer: "unconfirmed",
  };
  const pending: { method: string; input: unknown; resolve: (value: unknown) => void }[] = [];
  const request = (method: string, input: unknown) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    pending.push({ input, method, resolve });
    return promise;
  };
  const options = {
    rpc: {
      collectorControl: (input: unknown) => request("collectorControl", input),
      historicalImport: (input: unknown) => request("historicalImport", input),
      historyReadiness: (input: unknown) => request("historyReadiness", input),
      machineAccountsV2: promiseFixture(() => metadataFixture()),
      read: () =>
        Promise.resolve({ reason: "auth-required", snapshot: null, state: "unavailable" }),
      selectHost: promiseFixture((input: unknown) => ({
        generation: 2,
        hostId: (input as { hostId: string }).hostId,
      })),
      selection: () => Promise.resolve({ generation: 1, hostId: "host_a" }),
    },
    sdk: {
      hosts: {
        list: promiseFixture(() => [
          makeHostResponse({ id: "host_a", name: "Host A" }),
          makeHostResponse({ id: "host_b", name: "Host B" }),
        ]),
      },
    },
  };
  const owner = renderSlot(
    requireFixtureValue(app.appOverlays.find((slot) => slot.id === "quota-refresh")),
    {},
    options,
  );
  const page = renderSlot(app.settingsSections[0], {}, options);
  const q = within(page.container);
  return {
    missing,
    page,
    pending,
    q,
    settle: () =>
      act(
        promiseFixture(() => {
          for (const call of pending) {
            call.resolve(
              call.method === "historicalImport" ? importUnavailable("not-configured") : missing,
            );
          }
        }),
      ),
    stop: () => {
      page.lifecycle.unmount();
      owner.lifecycle.unmount();
    },
  };
};

it.each(["close", "unmount"])(
  "does not dispatch management reads if %s occurs before the queued request",
  async (action) => {
    const f = fixture();
    await f.q.findAllByText("Host A");
    await act(
      promiseFixture(() => {
        const details = requireFixtureValue(
          f.q.getByText("Machine status and collection settings").closest("details"),
        );
        flushSync(() => {
          details.open = true;
          fireEvent(details, new Event("toggle"));
        });
        if (action === "unmount") {
          f.page.lifecycle.unmount();
        } else {
          flushSync(() => {
            details.open = false;
            fireEvent(details, new Event("toggle"));
          });
        }
      }),
    );
    expect(f.pending).toEqual([]);
    f.stop();
  },
);

it("discards closed-host results and refreshes readiness and import status on reopen", async () => {
  const f = fixture();
  await f.q.findAllByText("Host A");
  await setHistoryManagementOpen(f.page.container);
  await waitFor(() => expect(f.pending).toHaveLength(2));
  const old = [...f.pending];
  await setHistoryManagementOpen(f.page.container, false);
  expect(f.q.queryByRole("region", { name: "History readiness" })).toBeNull();
  fireEvent.click(f.q.getByText("Machine status and collection settings"));
  fireEvent.click(f.q.getAllByRole("button", { name: "Manage history" })[1]);
  expect(f.pending).toHaveLength(2);
  await waitFor(() => expect(f.pending).toHaveLength(4));
  expect(f.pending.slice(2).map((call) => call.input)).toEqual(
    expect.arrayContaining([
      { generation: 2, hostId: "host_b" },
      { command: { action: "status" }, generation: 2, hostId: "host_b" },
    ]),
  );
  await act(
    promiseFixture(() => {
      old[0].resolve({
        ...f.missing,
        collector: "incompatible",
        reason: "collector-incompatible",
        state: "unavailable",
      });
      old[1].resolve(importUnavailable("storage-incompatible"));
    }),
  );
  expect(f.q.queryByText(/Collector is incompatible/u)).toBeNull();
  expect(f.q.queryByText(/Import storage is incompatible/u)).toBeNull();
  await f.settle();
  await f.q.findByText("History not configured on this host.");
  await setHistoryManagementOpen(f.page.container, false);
  await setHistoryManagementOpen(f.page.container);
  await waitFor(() => expect(f.pending).toHaveLength(6));
  await f.settle();
  await f.q.findByText("History not configured on this host.");
  f.stop();
});

it.each(["close", "unmount"])(
  "blocks queued collector and import commands after %s",
  async (action) => {
    const f = fixture();
    await f.q.findAllByText("Host A");
    await setHistoryManagementOpen(f.page.container);
    await waitFor(() => expect(f.pending).toHaveLength(2));
    await f.settle();
    const privacy = requireFixtureValue(f.q.getByText("Collection and privacy").closest("details"));
    privacy.open = true;
    const imports = requireFixtureValue(f.q.getByText(/^Historical import$/u).closest("details"));
    imports.open = true;
    await act(
      promiseFixture(() => {
        fireEvent.click(f.q.getByRole("button", { name: "Install collector" }));
        fireEvent.click(f.q.getByRole("button", { name: "Check import status" }));
        if (action === "unmount") {
          f.page.lifecycle.unmount();
        } else {
          flushSync(() => {
            const details = requireFixtureValue(
              f.q.getByText("Machine status and collection settings").closest("details"),
            );
            details.open = false;
            fireEvent(details, new Event("toggle"));
          });
        }
      }),
    );
    expect(f.pending).toHaveLength(2);
    f.stop();
  },
);

it("does not publish a late collector or import result after closing and reopening", async () => {
  const f = fixture();
  await f.q.findAllByText("Host A");
  await setHistoryManagementOpen(f.page.container);
  await waitFor(() => expect(f.pending).toHaveLength(2));
  await f.settle();
  requireFixtureValue(f.q.getByText("Collection and privacy").closest("details")).open = true;
  requireFixtureValue(f.q.getByText(/^Historical import$/u).closest("details")).open = true;
  fireEvent.click(f.q.getByRole("button", { name: "Install collector" }));
  fireEvent.click(f.q.getByRole("button", { name: "Check import status" }));
  await waitFor(() => expect(f.pending).toHaveLength(4));
  await setHistoryManagementOpen(f.page.container, false);
  await setHistoryManagementOpen(f.page.container);
  await waitFor(() => expect(f.pending).toHaveLength(6));
  await act(
    promiseFixture(() => {
      f.pending[2].resolve({
        ...f.missing,
        collector: "incompatible",
        reason: "collector-incompatible",
        state: "unavailable",
      });
      f.pending[3].resolve(importUnavailable("storage-incompatible"));
    }),
  );
  expect(f.q.queryByText(/Collector is incompatible/u)).toBeNull();
  expect(f.q.queryByText(/Import storage is incompatible/u)).toBeNull();
  await f.settle();
  await f.q.findByText("History not configured on this host.");
  f.stop();
});

it.each(["commands", "host"])(
  "blocks %s requests during native close before toggle delivery",
  async (action) => {
    const f = fixture();
    await f.q.findAllByText("Host A");
    const summary = f.q.getByText("Machine status and collection settings");
    await setHistoryManagementOpen(f.page.container);
    await waitFor(() => expect(f.pending).toHaveLength(2));
    await f.settle();
    requireFixtureValue(f.q.getByText("Collection and privacy").closest("details")).open = true;
    requireFixtureValue(f.q.getByText(/^Historical import$/u).closest("details")).open = true;
    await act(async () => {
      if (action === "commands") {
        fireEvent.click(f.q.getByRole("button", { name: "Install collector" }));
        fireEvent.click(f.q.getByRole("button", { name: "Check import status" }));
      }
      fireEvent.click(summary);
      expect(requireFixtureValue(summary.closest("details")).open).toBe(false);
      if (action === "host") {
        fireEvent.click(
          requireFixtureValue(summary.closest("details")).querySelectorAll("button")[1],
        );
      }
      // Native toggle is delivered in a later task. Let request microtasks run first.
      await Array.from({ length: 10 }).reduce(async (previous) => {
        await previous;
        await Promise.resolve();
      }, Promise.resolve());
    });
    expect(f.page.inspection.rpcCalls.filter((call) => call.method === "selectHost")).toHaveLength(
      1,
    );
    expect(f.pending).toHaveLength(2);
    await waitFor(() =>
      expect(f.q.queryByRole("region", { name: "History readiness" })).toBeNull(),
    );
    await setHistoryManagementOpen(f.page.container);
    await waitFor(() => expect(f.pending).toHaveLength(4));
    expect(f.pending[2].input).toMatchObject({ hostId: "host_a" });
    await f.settle();
    f.stop();
  },
);
