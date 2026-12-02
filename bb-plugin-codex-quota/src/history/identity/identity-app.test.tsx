// @vitest-environment jsdom
import { cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import type { rpcContract } from "../../plugin/server.js";
import { makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { setHistoryManagementOpen } from "../history-test-support.js";
import { metadataFixture } from "../../machines/app.test-support.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";
import { resolveSyncFixture } from "../../machines/machines.test-support.js";

function promiseFixture<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args) => resolveSyncFixture(() => build(...args));
}

const app = await loadPluginApp(() => import("../../plugin/app.js"));

afterEach(cleanup);
it("uses public BB navigation and clears verified totals during a host switch", async () => {
  let selected: { hostId: string | null; generation: number } = { generation: 1, hostId: "host_a" };
  let quotaReads = 0;
  const options: RenderSlotOptions<
    Pick<
      typeof rpcContract,
      "selection" | "selectHost" | "read" | "historyReadiness" | "machineAccountsV2"
    >
  > = {
    rpc: {
      historyReadiness: promiseFixture(({ hostId }) => ({
        collection: {
          attribution:
            hostId === "host_a"
              ? {
                  backlog: false,
                  discovery: "complete",
                  grades: [],
                  threads: [
                    {
                      events: 1,
                      label: "Verified synthetic thread",
                      state: "available",
                      threadId: "thr_verified",
                      totalTokens: 3,
                    },
                  ],
                  truncated: false,
                }
              : { backlog: true, discovery: "partial", grades: [], threads: [], truncated: false },
          backlog: false,
          conflictingEntries: 0,
          enabled: true,
          firstObservedAt: "2026-10-01T00:00:00.000Z",
          invalidRecords: 0,
          pauseCount: 0,
          truncated: false,
          unconfirmedEvents: 0,
          workspaces: [],
        },
        collector: "compatible-v1",
        reason: "ok",
        state: "available",
        storage: "compatible",
        writer: "observed",
      })),
      machineAccountsV2: promiseFixture(() => metadataFixture()),
      read: promiseFixture(() => {
        quotaReads += 1;
        return { reason: "auth-required", snapshot: null, state: "unavailable" };
      }),
      selectHost: promiseFixture(({ hostId }) => {
        selected = { generation: 2, hostId };
        return selected;
      }),
      selection: () => Promise.resolve(selected),
    },
    sdk: {
      hosts: {
        list: promiseFixture(() => [
          makeHostResponse({ id: "host_a" }),
          makeHostResponse({ id: "host_b" }),
        ]),
      },
    },
  };
  const owner = renderSlot(
    requireFixtureValue(app.appOverlays.find((s) => s.id === "quota-refresh")),
    {},
    options,
  );
  const panel = renderSlot(app.settingsSections[0], {}, options);
  const q = within(panel.container);
  await setHistoryManagementOpen(panel.container);
  fireEvent.click(await q.findByRole("button", { name: "Open thread thr_verified" }));
  expect(panel.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_verified" },
  ]);
  fireEvent.click(q.getAllByRole("button", { name: "Manage history" })[1]);
  expect(q.queryByRole("button", { name: "Open thread thr_verified" })).toBeNull();
  await q.findByText(/Identity discovery: partial/u);
  expect(q.queryByText("Verified synthetic thread")).toBeNull();
  expect(quotaReads).toBeLessThanOrEqual(2);
  panel.lifecycle.unmount();
  owner.lifecycle.unmount();
});
