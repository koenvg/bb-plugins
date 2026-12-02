// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryReadinessPanel } from "./history-view.js";
import { QuotaDashboard } from "../quota/quota-view.js";
import type { HistoryReadiness, HistoryRequest } from "./history-contract.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const missing: HistoryReadiness = {
  collector: "missing",
  reason: "not-configured",
  state: "not-configured",
  storage: "unconfigured",
  writer: "unconfirmed",
};
afterEach(cleanup);

describe("visible history readiness independent from quota", () => {
  it("shows no selection without a history request or setup side effect", () => {
    const read = vi.fn();
    render(<HistoryReadinessPanel selection={{ generation: 0, hostId: null }} read={read} />);
    expect(screen.getByText(/Select a host to check history readiness/)).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /install|import/i })).toBeNull();
  });
  it("shows a fixed unavailable state but leaves quota, refresh, countdown and official link usable", async () => {
    const refresh = vi.fn();
    const now = Date.UTC(2026, 9, 3, 12);
    render(
      <QuotaDashboard
        selectedHostId="host_a"
        hosts={[{ id: "host_a", name: "A", status: "connected" }]}
        view={{
          reason: "ok",
          snapshot: {
            additional: [],
            bankedResets: null,
            bindingRemainingPercent: 42,
            bindingWindowId: "primary_window",
            general: [
              {
                id: "primary_window",
                name: "Primary",
                remainingPercent: 42,
                resetAt: new Date(now + 3_600_000).toISOString(),
              },
            ],
            observedAt: new Date(now).toISOString(),
            plan: null,
          },
          state: "fresh",
        }}
        now={now}
        onRefresh={refresh}
        onHostChange={() => {}}
        history={
          <HistoryReadinessPanel
            selection={{ generation: 1, hostId: "host_a" }}
            read={fixtureReply(() => ({
              ...missing,
              reason: "storage-unavailable",
              state: "unavailable",
              storage: "unavailable",
            }))}
          />
        }
      />,
    );
    expect(await screen.findByText(/History storage is unavailable/)).toBeTruthy();
    expect(screen.getByText("42% remaining")).toBeTruthy();
    expect(screen.getAllByText(/1 hour.*left/).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: /Open Codex Usage/ }).getAttribute("href")).toBe(
      "https://chatgpt.com/settings/usage?tab=overview",
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh allowance" }));
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("clears previous-host display immediately and excludes late results even when switching back", async () => {
    let complete!: (value: HistoryReadiness) => void;
    const pending = new Promise<HistoryReadiness>((resolve) => {
      complete = resolve;
    });
    const read = vi.fn((input: HistoryRequest) =>
      input.generation === 1 ? pending : Promise.resolve(missing),
    );
    const view = render(
      <HistoryReadinessPanel selection={{ generation: 1, hostId: "host_a" }} read={read} />,
    );
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    view.rerender(
      <HistoryReadinessPanel selection={{ generation: 2, hostId: "host_b" }} read={read} />,
    );
    await screen.findByText(/Collector: missing/);
    view.rerender(
      <HistoryReadinessPanel selection={{ generation: 3, hostId: "host_a" }} read={read} />,
    );
    await act(
      fixtureReply(() => {
        complete({
          ...missing,
          collector: "incompatible",
          reason: "collector-incompatible",
          state: "unavailable",
        });
      }),
    );
    expect(screen.queryByText(/Collector is incompatible/)).toBeNull();
    expect(screen.getByText(/Collector: missing/)).toBeTruthy();
  });
  it("does not request quota or create a polling timer when checking readiness", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const read = vi.fn(() => Promise.resolve(missing));
    let view!: ReturnType<typeof render>;
    await act(
      fixtureReply(() => {
        view = render(
          <HistoryReadinessPanel selection={{ generation: 1, hostId: "host_a" }} read={read} />,
        );
      }),
    );
    await act(
      fixtureReply(() => {
        fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
      }),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(intervals).not.toHaveBeenCalled();
    view.unmount();
    intervals.mockRestore();
  });
  it.each(["healthy", "maintenance", "recovered"] as const)(
    "shows bounded %s storage status and unavailable expired classes",
    async (state) => {
      const read = vi.fn(
        fixtureReply(() => ({
          collector: "compatible-v1",
          health: {
            compactFrom: "2026-06-22T00:00:00.000Z",
            detailFrom: "2026-08-17T12:00:00.000Z",
            legacyLogsPending: true,
            pending: state === "maintenance",
            recoveryGaps:
              state === "recovered"
                ? [{ end: "2026-10-01T12:00:00.000Z", start: "2026-06-22T00:00:00.000Z" }]
                : [],
            state,
          },
          reason: "ok",
          state: "available",
          storage: "compatible",
          writer: "unconfirmed",
        })),
      );
      render(<HistoryReadinessPanel selection={{ generation: 1, hostId: "host_a" }} read={read} />);
      const summary = await screen.findByText("Storage health and retention");
      expect(summary.closest("details")?.open).toBe(false);
      fireEvent.click(summary);
      expect(screen.getByText(new RegExp(`Storage health: ${state}`))).toBeTruthy();
      expect(screen.getByText(/Older token classes are unavailable, not zero/)).toBeTruthy();
      expect(screen.getByText(/Legacy retirement: required/)).toBeTruthy();
      expect(
        screen.getByText(/Quiet files, repair and one new event are not stop proof/),
      ).toBeTruthy();
      if (state === "recovered") {
        expect(screen.getByText(/Recovery gap:/)).toBeTruthy();
      }
      if (state === "maintenance") {
        expect(screen.getByText(/Bounded retention or backfill work remains/)).toBeTruthy();
      }
      expect(read).toHaveBeenCalledOnce();
    },
  );
});
