// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createSnoozeClient, SnoozeOwner } from "./snooze-client";
import { thread, snoozeSnapshot, archivedReady } from "./fixtures";

afterEach(cleanup);

it("owns one snooze reader, clears controls on cleanup, and ignores old generation responses", async () => {
  const client = createSnoozeClient();
  const { promise: pending, resolve: finish } =
    Promise.withResolvers<ReturnType<typeof snoozeSnapshot>>();
  const mount = (listSnoozes: () => unknown) =>
    renderSlot(
      { component: () => <SnoozeOwner client={client} /> },
      {},
      {
        rpc: { listSnoozes, snooze: () => ({}), wake: () => ({}) },
        sidebarThreads: { experimental_archived: archivedReady, threads: [thread()] },
      },
    );
  const first = mount(() => pending);
  expect(client.getSnapshot().snoozesReady).toBe(false);
  expect(first.inspection.rpcCalls).toHaveLength(1);
  first.lifecycle.unmount();
  expect(client.getSnapshot().controls).toBeNull();
  const second = mount(() => snoozeSnapshot());
  await waitFor(() => expect(client.getSnapshot().snoozesReady).toBe(true));
  await act(() => Promise.try(() => finish(snoozeSnapshot({ t1: Date.now() + 100_000 }))));
  expect(client.getSnapshot().snoozes).toEqual({});
  const retained =
    client.getSnapshot().controls ?? missingValue("Expected client.getSnapshot().controls");
  second.lifecycle.unmount();
  await act(async () => {
    await retained.snooze("t1", Date.now() + 100_000);
    await retained.wake("t1");
  });
  await second.behavior.emitRealtime("snoozes.changed", {});
  expect(second.inspection.rpcCalls).toHaveLength(1);
  expect(client.getSnapshot().threadsReady).toBe(false);
});

it("keeps one early-wake operation in flight across realtime refreshes", async () => {
  const client = createSnoozeClient();
  const wake = vi.fn(() => Promise.withResolvers<unknown>().promise);
  const slot = renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: { listSnoozes: () => snoozeSnapshot({ t1: Date.now() + 100_000 }), wake },
      sidebarThreads: {
        experimental_archived: archivedReady,
        threads: [thread({ hasPendingInteraction: true })],
      },
    },
  );
  await waitFor(() => expect(wake).toHaveBeenCalledOnce());
  await slot.behavior.emitRealtime("snoozes.changed", {});
  expect(wake).toHaveBeenCalledOnce();
  expect(slot.inspection.rpcCalls.filter(({ method }) => method === "listSnoozes")).toHaveLength(2);
});

it("keeps the full group's effective state awake with one request while multiple members need attention", async () => {
  const client = createSnoozeClient();
  const wake = vi.fn(() => Promise.withResolvers<unknown>().promise);
  const later = Date.now() + 100_000;
  const slot = renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: {
        listSnoozes: () =>
          snoozeSnapshot(
            { child: later, parent: later, quiet: later },
            { child: "g", parent: "g", quiet: "g" },
          ),
        wake,
      },
      sidebarThreads: {
        experimental_archived: archivedReady,
        threads: [
          thread({ id: "parent", queuedWork: "failed" }),
          thread({ hasPendingInteraction: true, id: "child", parentThreadId: "parent" }),
          thread({ id: "quiet", parentThreadId: "parent" }),
        ],
      },
    },
  );
  await waitFor(() => expect(wake).toHaveBeenCalledOnce());
  expect(
    (client.getSnapshot().controls ?? missingValue("Expected client.getSnapshot().controls"))
      .snoozed.size,
  ).toBe(0);
  await slot.behavior.emitRealtime("snoozes.changed", {});
  expect(wake).toHaveBeenCalledOnce();
});

it("fails closed when a server snapshot is missing group membership", async () => {
  const client = createSnoozeClient();
  const snooze = vi.fn();
  const slot = renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: { listSnoozes: () => ({ snoozes: {} }), snooze },
      sidebarThreads: { experimental_archived: archivedReady, threads: [thread()] },
    },
  );
  await act(async () => {});
  expect(client.getSnapshot().snoozesReady).toBe(false);
  expect(
    (
      client.getSnapshot().controls ?? missingValue("Expected client.getSnapshot().controls")
    ).canSnooze("t1"),
  ).toBe(false);
  await act(async () => {
    await (
      client.getSnapshot().controls ?? missingValue("Expected client.getSnapshot().controls")
    ).snooze("t1", Date.now() + 100_000);
  });
  expect(snooze).not.toHaveBeenCalled();
  slot.lifecycle.unmount();
});

it("retries a failed group wake on the next realtime refresh", async () => {
  const client = createSnoozeClient();
  const wake = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
  const later = Date.now() + 100_000;
  const slot = renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: { listSnoozes: () => snoozeSnapshot({ child: later }, { child: "g" }), wake },
      sidebarThreads: {
        experimental_archived: archivedReady,
        threads: [thread({ hasPendingInteraction: true, id: "child" })],
      },
    },
  );
  await waitFor(() => expect(wake).toHaveBeenCalledOnce());
  await slot.behavior.emitRealtime("snoozes.changed", {});
  await waitFor(() => expect(wake).toHaveBeenCalledTimes(2));
});

it.each([
  null,
  { ...archivedReady, status: "loading" as const },
  { ...archivedReady, hasNextPage: true },
  { ...archivedReady, isFetchNextPageError: true },
])("blocks mutations with incomplete archived relationship data: %j", async (archived) => {
  const client = createSnoozeClient();
  const snooze = vi.fn();
  renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: { listSnoozes: () => snoozeSnapshot(), snooze },
      sidebarThreads: { experimental_archived: archived, threads: [thread()] },
    },
  );
  await waitFor(() => expect(client.getSnapshot().snoozesReady).toBe(true));
  expect(client.getSnapshot().threadsReady).toBe(false);
  await (
    client.getSnapshot().controls ?? missingValue("Expected client.getSnapshot().controls")
  ).snooze("t1", Date.now() + 100_000);
  expect(snooze).not.toHaveBeenCalled();
});

it("loads additional archived pages for complete descendant eligibility", async () => {
  const client = createSnoozeClient();
  const fetchNextPage = vi.fn().mockResolvedValue(undefined);
  renderSlot(
    { component: () => <SnoozeOwner client={client} /> },
    {},
    {
      rpc: { listSnoozes: () => snoozeSnapshot() },
      sidebarThreads: {
        experimental_archived: { ...archivedReady, fetchNextPage, hasNextPage: true },
        threads: [thread()],
      },
    },
  );
  await waitFor(() => expect(fetchNextPage).toHaveBeenCalledOnce());
  expect(client.getSnapshot().threadsReady).toBe(false);
});
