// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CalendarReportPanel } from "./calendar-panel.js";
import { calendarSnapshot } from "./calendar-test-support.js";
import { chartData } from "./calendar-chart-data.js";
import { ImportPanel } from "../import/import-view.js";
import type { CalendarQuery } from "./calendar-contract.js";
import type { ImportCommand, ImportView } from "../import/import-contract.js";

const fixtureReply = function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
};

afterEach(cleanup);
const now = Date.parse("2026-10-01T12:00:00Z");
const snapshot = function snapshot(query: CalendarQuery) {
  const view = calendarSnapshot(query, now);
  if (query.includeUncertain) {
    view.days[14].uncertain = { records: 3, totalTokens: 300 };
    view.summary.uncertain = { records: 3, totalTokens: 300 };
  }
  return view;
};
it("includes uncertain tokens by default without toggles, status clutter or extra cost", async () => {
  const read = vi.fn(fixtureReply(({ query }: { query: CalendarQuery }) => snapshot(query)));
  render(
    <CalendarReportPanel
      selection={{ generation: 1, hostId: "host-a" }}
      now={now}
      read={read}
      prepare={() => Promise.resolve({ progress: "first", state: "pending" })}
    />,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  expect(read.mock.calls[0][0].query.includeUncertain).toBe(true);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByLabelText("Estimated token summary")).toBeNull();
  for (const copy of [
    "Include uncertain history",
    "Token estimates only.",
    "Preparing history. The chart remains available.",
    "Today is in progress. Values are recorded so far.",
    "Partial history",
  ]) {
    expect(screen.queryByText(copy)).toBeNull();
  }
  expect(screen.getByRole("columnheader", { name: "Uncertain token estimate" })).toBeTruthy();
  const calls = read.mock.calls.length;
  fireEvent.change(screen.getByRole("combobox", { name: "Report metric" }), {
    target: { value: "cost" },
  });
  expect(read.mock.calls.length).toBe(calls);
  expect(screen.queryByRole("columnheader", { name: "Uncertain token estimate" })).toBeNull();
});

it("includes estimates for each selected host while discarding late responses from another host", async () => {
  let release!: (value: ReturnType<typeof snapshot>) => void;
  const read = vi.fn(({ hostId, query }: { hostId: string; query: CalendarQuery }) => {
    if (hostId === "host-a") {
      const gate = Promise.withResolvers<ReturnType<typeof snapshot>>();
      release = gate.resolve;
      return gate.promise;
    }
    return Promise.resolve(snapshot(query));
  });
  const ui = render(
    <CalendarReportPanel selection={{ generation: 1, hostId: "host-a" }} now={now} read={read} />,
  );
  await waitFor(() => expect(release).toBeTruthy());
  const oldQuery = read.mock.calls[0][0].query;
  ui.rerender(
    <CalendarReportPanel selection={{ generation: 2, hostId: "host-b" }} now={now} read={read} />,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  const old = snapshot(oldQuery);
  old.days[14].uncertain = { records: 1, totalTokens: 999 };
  old.summary.uncertain = { records: 1, totalTokens: 999 };
  await act(fixtureReply(() => release(old)));
  expect(screen.queryByText("999")).toBeNull();
  expect(read.mock.calls.at(-1)?.[0]).toMatchObject({
    hostId: "host-b",
    query: { includeUncertain: true },
  });
});

it("shows an uncertain-only day without treating missing recorded history as zero or adding uncertain cost", () => {
  const view = snapshot({
    group: "workspace",
    includeUncertain: true,
    scope: { kind: "host" },
    startDate: "2026-09-01",
    timezone: "UTC",
  });
  view.days[0].uncertain = { records: 1, totalTokens: 900 };
  const tokens = chartData(view.days, "tokens");
  expect(tokens.maximum).toBe(900);
  expect(tokens.rows[0]).toMatchObject({ height: 0, uncertainHeight: 1, value: null });
  expect(tokens.rows[14]).toMatchObject({ height: 600 / 900, uncertainHeight: 300 / 900 });
  const cost = chartData(view.days, "cost");
  expect(cost.maximum).toBe(0);
  expect(cost.rows.every((row) => row.uncertainHeight === 0)).toBe(true);
});

it("starts manual imports with uncertain recovery by default and keeps Resume frozen", async () => {
  const configured: ImportView = {
    configuration: { bbRoot: "/source", ordinaryRoots: [], workspaces: ["/work"] },
    generation: null,
    reason: "ok",
  };
  const call = vi.fn((_input: { command: ImportCommand }) => Promise.resolve(configured));
  const ui = render(<ImportPanel selection={{ generation: 1, hostId: "host-a" }} call={call} />);
  (ui.container.querySelector("details") as HTMLDetailsElement).open = true;
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: `Start import` }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(call.mock.calls[0][0].command).toEqual({ action: "status" });
  const stopped: ImportView = {
    ...configured,
    generation: {
      bytes: 0,
      candidates: 1,
      coverage: "partial",
      diagnostics: [],
      endAt: "2026-10-01T00:00:00.000Z",
      finished: 0,
      id: "00000000-0000-4000-8000-000000000001",
      includeUncertain: true,
      omissions: 0,
      records: 0,
      replayed: 0,
      startAt: "2026-07-01T00:00:00.000Z",
      state: "stopped",
      uncertainRecords: 2,
      workspaces: ["/work"],
    },
  };
  call.mockResolvedValue(stopped);
  fireEvent.click(screen.getByRole("button", { name: `Start import` }));
  await screen.findByText(/2 new uncertain token records retained/u);
  expect(call.mock.calls.at(-1)?.[0].command).toEqual({ action: "start", includeUncertain: true });
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `Resume import` }));
  await waitFor(() => expect(call.mock.calls.at(-1)?.[0].command).toEqual({ action: "resume" }));
});
