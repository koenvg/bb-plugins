// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryReadinessPanel } from "../history-view.js";
import type { HistoryReadiness, CollectorRequest } from "../history-contract.js";

afterEach(cleanup);
const token = "00000000-0000-4000-8000-000000000001";
const view = function view(
  enabled = false,
  phase: "required" | "awaiting-confirmation" | "ingesting" = "awaiting-confirmation",
  challenge = token,
): HistoryReadiness {
  return {
    collection: {
      backlog: false,
      conflictingEntries: 0,
      enabled,
      firstObservedAt: "2026-10-01T00:00:00.000Z",
      invalidRecords: 0,
      pauseCount: 1,
      truncated: false,
      unconfirmedEvents: 0,
      workspaces: [],
    },
    collector: "compatible-v1",
    health: {
      compactFrom: "2026-06-22T00:00:00.000Z",
      detailFrom: "2026-08-17T12:00:00.000Z",
      legacyLogsPending: true,
      legacyRetirement: {
        phase,
        ...(phase === "awaiting-confirmation"
          ? { expiresAt: "2026-10-01T12:15:00.000Z", token: challenge }
          : {}),
      },
      pending: true,
      recoveryGaps: [],
      state: "maintenance",
    },
    reason: "ok",
    state: "available",
    storage: "compatible",
    writer: "unconfirmed",
  };
};
it("requires paused capture and an explicit unchecked stop acknowledgment", async () => {
  const control = vi.fn((_input: CollectorRequest) => Promise.resolve(view(false, "ingesting")));
  render(
    <HistoryReadinessPanel
      selection={{ generation: 1, hostId: "host_a" }}
      read={() => Promise.resolve(view())}
      control={control}
    />,
  );
  const retire = await screen.findByRole("button", { name: "Retire stopped legacy logs" });
  expect((retire as HTMLButtonElement).disabled).toBe(true);
  const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  fireEvent.click(retire);
  await waitFor(() => expect(control).toHaveBeenCalledOnce());
  expect(control.mock.calls[0][0]).toEqual({
    action: "retire-legacy",
    confirmation: { legacyWritersStopped: true, token },
    generation: 1,
    hostId: "host_a",
  });
});
it("disables preparation and acknowledgment while capture is enabled", async () => {
  render(
    <HistoryReadinessPanel
      selection={{ generation: 1, hostId: "host_a" }}
      read={() => Promise.resolve(view(true))}
      control={() => Promise.resolve(view())}
    />,
  );
  expect(
    (
      (await screen.findByRole("button", {
        name: "Prepare legacy stop proof",
      })) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
});
it("clears acknowledgment when a readiness check returns a different challenge", async () => {
  let challenge = token;
  render(
    <HistoryReadinessPanel
      selection={{ generation: 1, hostId: "host_a" }}
      read={() => Promise.resolve(view(false, "awaiting-confirmation", challenge))}
      control={() => Promise.resolve(view())}
    />,
  );
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(
    (screen.getByRole("button", { name: "Retire stopped legacy logs" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  challenge = "00000000-0000-4000-8000-000000000002";
  fireEvent.click(screen.getByRole("button", { name: "Check readiness" }));
  await waitFor(() =>
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false),
  );
  expect(
    (screen.getByRole("button", { name: "Retire stopped legacy logs" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
it("cancels queued retirement before dispatch when selection becomes pending", async () => {
  const control = vi.fn(() => Promise.resolve(view()));
  const page = render(
    <HistoryReadinessPanel
      selection={{ generation: 1, hostId: "host_a" }}
      read={() => Promise.resolve(view())}
      control={control}
    />,
  );
  fireEvent.click(await screen.findByRole("checkbox"));
  await act(() => {
    try {
      fireEvent.click(screen.getByRole("button", { name: "Retire stopped legacy logs" }));
      page.rerender(
        <HistoryReadinessPanel
          selection={{ generation: 1, hostId: "host_a" }}
          selectionPending
          read={() => Promise.resolve(view())}
          control={control}
        />,
      );
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  });
  expect(control).not.toHaveBeenCalled();
});
