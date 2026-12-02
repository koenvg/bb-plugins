// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CalendarReportPanel } from "./calendar-panel.js";
import { calendarSnapshot } from "./calendar-test-support.js";
import type { CalendarQuery } from "./calendar-contract.js";
import { QuotaDashboard } from "../../quota/quota-view.js";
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

const now = Date.parse("2026-10-01T12:00:00Z");
afterEach(cleanup);
it("puts the remaining allowance before the chart", () => {
  render(
    <QuotaDashboard
      view={{
        reason: "ok",
        snapshot: {
          additional: [],
          bankedResets: 0,
          bindingRemainingPercent: 31,
          bindingWindowId: "primary_window",
          general: [{ id: "primary_window", name: "7 days", remainingPercent: 31, resetAt: null }],
          observedAt: new Date(now).toISOString(),
          plan: null,
        },
        state: "fresh",
      }}
      hosts={[]}
      selectedHostId="host_a"
      now={now}
      onHostChange={vi.fn()}
      onRefresh={vi.fn()}
    >
      <div data-testid="chart">Chart</div>
    </QuotaDashboard>,
  );
  const allowance = screen.getByRole("region", { name: "Codex allowance summary" });
  expect(
    allowance.compareDocumentPosition(screen.getByTestId("chart")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByRole("heading", { name: "31% remaining" }).className).toContain("text-3xl");
});
it.each([true, false])(
  "accepts a reordered report only when the options match (includeUncertain=%s)",
  async (includeUncertain) => {
    render(
      <CalendarReportPanel
        selection={{ generation: 1, hostId: "host_a" }}
        now={now}
        read={fixtureReply(({ query }) => {
          const dates = { startDate: query.startDate, timezone: query.timezone };
          return calendarSnapshot({
            ...dates,
            group: query.group,
            includeUncertain,
            scope: query.scope,
          });
        })}
      />,
    );
    if (includeUncertain) {
      await screen.findByRole("group", { name: "Daily recorded values" });
    } else {
      await screen.findByText("The calendar report is unavailable in this host/plugin version.");
    }
  },
);
it("removes secondary reports and instruction text from the primary view", async () => {
  render(
    <CalendarReportPanel
      selection={{ generation: 1, hostId: "host_a" }}
      now={now}
      read={fixtureReply(({ query }) => calendarSnapshot(query))}
    />,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  for (const label of [
    "Breakdown",
    "Report limits",
    "Report options",
    "Select a day. Dashed bars mean missing data.",
    "Inspect a date",
  ]) {
    expect(screen.queryByText(label)).toBeNull();
  }
  expect(screen.queryByRole("combobox", { name: "Report grouping" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Report comparison" })).toBeNull();
  expect(screen.queryByLabelText("Range summary")).toBeNull();
});
it("puts a background-free refresh icon after the allowance heading", () => {
  const onRefresh = vi.fn();
  render(
    <QuotaDashboard
      view={{ reason: "auth-required", snapshot: null, state: "unavailable" }}
      hosts={[]}
      selectedHostId="host_a"
      now={now}
      onHostChange={vi.fn()}
      onRefresh={onRefresh}
    />,
  );
  const heading = screen.getByRole("heading", { name: "Allowance unavailable" });
  const refresh = screen.getByRole("button", { name: "Refresh allowance" });
  expect(heading.nextElementSibling).toBe(refresh);
  expect(refresh.classList.contains("bg-transparent")).toBe(true);
  expect(refresh.classList.contains("border-0")).toBe(true);
  expect(refresh.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  expect(refresh.textContent).toBe("");
  fireEvent.click(refresh);
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it("gives both native dropdowns inset, centred decorative arrows without changing selection", async () => {
  const onHostChange = vi.fn();
  const read = vi.fn(
    fixtureReply(({ query }: { query: CalendarQuery }) => calendarSnapshot(query)),
  );
  render(
    <>
      <QuotaDashboard
        view={{ reason: "auth-required", snapshot: null, state: "unavailable" }}
        hosts={[
          { id: "host_a", name: "Host A", status: "connected" },
          { id: "host_b", name: "Host B", status: "disconnected" },
        ]}
        selectedHostId="host_a"
        now={now}
        onHostChange={onHostChange}
        onRefresh={vi.fn()}
      />
      <CalendarReportPanel selection={{ generation: 1, hostId: "host_a" }} now={now} read={read} />
    </>,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  const host = screen.getByRole("combobox", { name: "Codex host" });
  const metric = screen.getByRole("combobox", { name: "Report metric" });
  for (const select of [host, metric]) {
    expect(select.tagName).toBe("SELECT");
    for (const token of ["appearance-none", "h-9", "pr-8", "py-0"]) {
      expect(select.classList.contains(token)).toBe(true);
    }
    const arrow = requireFixtureValue(
      requireFixtureValue(select.parentElement).querySelector('svg[aria-hidden="true"]'),
    );
    expect(arrow).not.toBeNull();
    for (const token of [
      "pointer-events-none",
      "absolute",
      "right-3",
      "top-1/2",
      "-translate-y-1/2",
      "h-4",
      "w-4",
    ]) {
      expect(arrow.classList.contains(token)).toBe(true);
    }
    expect(arrow.getAttribute("focusable")).toBe("false");
  }
  expect(requireFixtureValue(host.parentElement).classList.contains("@[32rem]:w-44")).toBe(true);
  fireEvent.change(host, { target: { value: "host_b" } });
  expect(onHostChange).toHaveBeenCalledWith("host_b");
  fireEvent.change(metric, { target: { value: "cost" } });
  expect((metric as HTMLSelectElement).value).toBe("cost");
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Host B (offline)")).toBeTruthy();
});
