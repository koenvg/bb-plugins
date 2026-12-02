// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CalendarReportPanel } from "./calendar-panel.js";
import { calendarSnapshot } from "./calendar-test-support.js";
import type { PreparationRequest } from "../report-preparation-contract.js";
import type { CalendarQuery } from "./calendar-contract.js";

const now = Date.parse("2026-10-01T12:00:00Z");
const selection = { generation: 1, hostId: "host_a" };
const pending = (progress: string) => ({ progress, state: "pending" });
const settled = { progress: "done", state: "settled" };

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

function readReport(input: { query: CalendarQuery }) {
  try {
    return Promise.resolve(calendarSnapshot(input.query));
  } catch (error) {
    return Promise.reject(error);
  }
}
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("finishes 158 bounded batches on one open, keeps the chart usable, and refreshes on clock expiry", async () => {
  vi.useFakeTimers();
  let batch = 0;
  const prepare = vi.fn(
    fixtureReply((_input: PreparationRequest) =>
      (batch += 1) < 158 ? pending(String(batch)) : settled,
    ),
  );
  const read = vi.fn(readReport);
  render(<CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />);
  await flush();
  expect(screen.getByRole("group", { name: "Daily recorded values" })).toBeTruthy();
  expect(screen.queryByText("Preparing history. The chart remains available.")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Report metric" }), {
    target: { value: "cost" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Previous 30 days" }));
  await flush();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(157 * 250);
  });
  expect(prepare).toHaveBeenCalledTimes(158);
  expect(screen.queryByText("Preparing history. The chart remains available.")).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(prepare).toHaveBeenCalledTimes(159);
  expect(prepare.mock.calls[0][0]).toMatchObject({ ...selection, refresh: true });
  expect(prepare.mock.calls[1][0]).toMatchObject({ ...selection, refresh: false });
});

it.each(["host", "hidden", "unmount"])(
  "retires held responses on %s cancellation",
  async (cancel) => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    const prepare = vi.fn(() => {
      const gate = Promise.withResolvers<unknown>();
      finish = gate.resolve;
      return gate.promise;
    });
    const read = vi.fn(readReport);
    const page = render(
      <CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />,
    );
    await flush();
    if (cancel === "host") {
      page.rerender(
        <CalendarReportPanel
          selection={selection}
          selectionPending
          now={now}
          read={read}
          prepare={prepare}
        />,
      );
    }
    if (cancel === "hidden") {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
    }
    if (cancel === "unmount") {
      page.unmount();
    }
    await act(
      fixtureReply(() => {
        finish(pending("late"));
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  },
);

it("waits for a held request after visibility return and ignores late settlement after a host switch", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const prepare = vi
    .fn()
    .mockImplementationOnce(() => {
      const gate = Promise.withResolvers<unknown>();
      finish = gate.resolve;
      return gate.promise;
    })
    .mockResolvedValue(settled);
  const read = vi.fn(readReport);
  const page = render(
    <CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />,
  );
  await flush();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  visible.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await flush();
  expect(prepare).toHaveBeenCalledTimes(1);
  page.rerender(
    <CalendarReportPanel
      selection={{ generation: 2, hostId: "host_b" }}
      selectionRevision={1}
      now={now}
      read={read}
      prepare={prepare}
    />,
  );
  await flush();
  const reads = read.mock.calls.length;
  await act(
    fixtureReply(() => {
      finish(settled);
    }),
  );
  expect(read).toHaveBeenCalledTimes(reads);
});

it.each(["stalled", "unknown", "failure"])(
  "stops bounded continuation on %s and offers an explicit retry",
  async (mode) => {
    vi.useFakeTimers();
    const prepare = vi.fn(
      fixtureReply(() => {
        if (mode === "failure") {
          throw new Error("offline");
        }
        return mode === "unknown"
          ? { progress: "", reason: "identity-unavailable", state: "unavailable" }
          : pending("same");
      }),
    );
    render(
      <CalendarReportPanel selection={selection} now={now} read={readReport} prepare={prepare} />,
    );
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
    expect(
      screen.getByText("History preparation stopped. Recorded values remain available."),
    ).toBeTruthy();
    const calls = prepare.mock.calls.length;
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    visible.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("focus"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(prepare).toHaveBeenCalledTimes(calls);
    fireEvent.click(screen.getByRole("button", { name: "Retry preparation" }));
    await flush();
    expect(prepare).toHaveBeenCalledTimes(calls + 1);
  },
);

it("stops a progressing but oversized round at its absolute batch limit", async () => {
  vi.useFakeTimers();
  let batch = 0;
  const prepare = vi.fn(fixtureReply(() => pending(String((batch += 1)))));
  render(
    <CalendarReportPanel selection={selection} now={now} read={readReport} prepare={prepare} />,
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2048 * 250);
  });
  expect(prepare).toHaveBeenCalledTimes(2048);
  expect(screen.getByRole("button", { name: "Retry preparation" })).toBeTruthy();
});

it("cancels a queued initial dispatch before leaving the selected host", async () => {
  const prepare = vi.fn(() => Promise.resolve(settled));
  const read = vi.fn(readReport);
  const page = render(
    <CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />,
  );
  page.rerender(
    <CalendarReportPanel
      selection={selection}
      selectionPending
      now={now}
      read={read}
      prepare={prepare}
    />,
  );
  await flush();
  expect(prepare).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("continues a hidden in-flight round without overlapping requests or resetting progress", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const prepare = vi
    .fn()
    .mockImplementationOnce(() => {
      const gate = Promise.withResolvers<unknown>();
      finish = gate.resolve;
      return gate.promise;
    })
    .mockResolvedValue(settled);
  const read = vi.fn(readReport);
  render(<CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />);
  await flush();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  visible.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
  await act(
    fixtureReply(() => {
      finish(settled);
    }),
  );
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prepare.mock.calls[1][0]).toMatchObject({ ...selection, refresh: false });
  expect(read).toHaveBeenCalledTimes(2);
});

it("resumes at most one due round after suspension and does not refresh early", async () => {
  vi.useFakeTimers();
  const prepare = vi.fn(() => Promise.resolve(settled));
  const read = vi.fn(readReport);
  render(<CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />);
  await flush();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  visible.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
  visible.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300_000);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
  visible.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(prepare).toHaveBeenCalledTimes(2);
});

it("retires queued activation and successful-round timers on close", async () => {
  vi.useFakeTimers();
  const prepare = vi.fn(() => Promise.resolve(settled));
  const read = vi.fn(readReport);
  const queued = render(
    <CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />,
  );
  queued.unmount();
  await flush();
  expect(prepare).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  const active = render(
    <CalendarReportPanel selection={selection} now={now} read={read} prepare={prepare} />,
  );
  await flush();
  expect(prepare).toHaveBeenCalledTimes(1);
  active.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300_000);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
});
