// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryReadinessPanel } from "../history-view.js";
import type { CollectorRequest, HistoryReadiness } from "../history-contract.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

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
const missing: HistoryReadiness = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
};
const installed: HistoryReadiness = {
  collection: {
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
  writer: "unconfirmed",
};
const readMissing = () => Promise.resolve(missing);
const selection = { generation: 1, hostId: "host_a" };
it("does no installation on mount/disclosure; explicit install, repair, pause and resume show honest state", async () => {
  const control = vi.fn(
    fixtureReply(({ action }: CollectorRequest) => ({
      ...installed,
      collection: {
        ...requireFixtureValue(installed.collection),
        enabled: action !== "pause",
        pauseCount: 1,
      },
    })),
  );
  render(
    <HistoryReadinessPanel
      selection={selection}
      read={() => Promise.resolve(missing)}
      control={control}
    />,
  );
  await screen.findByText("History not configured on this host.");
  expect(control).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Collection and privacy"));
  expect(control).not.toHaveBeenCalled();
  await [
    ["Install collector", "install"],
    ["Repair collector", "repair"],
    ["Pause capture", "pause"],
    ["Resume capture", "resume"],
  ].reduce(async (previous, [name, action]) => {
    await previous;
    await act(
      fixtureReply(() => {
        fireEvent.click(screen.getByRole("button", { name }));
      }),
    );
    expect(control).toHaveBeenLastCalledWith({ ...selection, action });
  }, Promise.resolve());
  expect(screen.getByText(/No captured usage yet/)).toBeTruthy();
  expect(screen.getByText(/not per-thread totals/)).toBeTruthy();
  expect(screen.getByText(/Writer activation: unconfirmed/)).toBeTruthy();
});
it("cancels queued controls at selection transition and at disposal", async () => {
  const control = vi.fn(() => Promise.resolve(installed));
  const f = render(
    <HistoryReadinessPanel selection={selection} read={readMissing} control={control} />,
  );
  await screen.findByText("History not configured on this host.");
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Install collector" }));
    f.rerender(
      <HistoryReadinessPanel
        selection={selection}
        selectionPending
        selectionRevision={1}
        read={readMissing}
        control={control}
      />,
    );
  });
  await act(async () => {});
  expect(control).not.toHaveBeenCalled();
  f.rerender(
    <HistoryReadinessPanel
      selection={selection}
      selectionRevision={2}
      read={readMissing}
      control={control}
    />,
  );
  await screen.findByText("History not configured on this host.");
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Install collector" }));
    f.unmount();
  });
  await act(async () => {});
  expect(control).not.toHaveBeenCalled();
});
it("excludes late control results after switching away/back to same selection revision", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const control = vi.fn(() => pending);
  const f = render(
    <HistoryReadinessPanel selection={selection} read={readMissing} control={control} />,
  );
  await screen.findByText("History not configured on this host.");
  fireEvent.click(screen.getByRole("button", { name: "Install collector" }));
  await waitFor(() => expect(control).toHaveBeenCalledOnce());
  f.rerender(
    <HistoryReadinessPanel
      selection={selection}
      selectionPending
      selectionRevision={1}
      read={readMissing}
      control={control}
    />,
  );
  expect(
    (screen.getByRole("button", { name: "Install collector" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  f.rerender(
    <HistoryReadinessPanel
      selection={selection}
      selectionRevision={2}
      read={readMissing}
      control={control}
    />,
  );
  await act(
    fixtureReply(() => {
      finish(installed);
    }),
  );
  expect(screen.queryByText(/Selected-host workspace totals/)).toBeNull();
  await screen.findByText("History not configured on this host.");
});
