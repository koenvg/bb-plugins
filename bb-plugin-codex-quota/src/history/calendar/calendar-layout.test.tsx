// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CalendarValues, UsageTooltip } from "./calendar-view.js";
import { CalendarReportPanel } from "./calendar-panel.js";
import { calendarSnapshot } from "./calendar-test-support.js";
import { axisValue, chartData } from "./calendar-chart-data.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";
import type { CalendarQuery } from "./calendar-contract.js";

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
const query = {
  group: "workspace" as const,
  scope: { kind: "host" as const },
  startDate: "2026-09-01",
  timezone: "UTC",
};
afterEach(cleanup);
it("renders the real library's axes and keyboard-accessible chart", () => {
  const page = render(<CalendarValues view={calendarSnapshot(query)} metric="tokens" />);
  expect(screen.getByRole("img")).toBeTruthy();
  expect(page.container.querySelector("[data-ts-key='x-axis']")).toBeTruthy();
  expect(page.container.querySelector("[data-ts-key^='y-tick-label:']")).toBeTruthy();
  expect(page.container.querySelectorAll("[data-ts-key^='x-tick-label:']").length).toBeGreaterThan(
    0,
  );
  expect(page.container.querySelector("[data-ts-key^='x-tick-label:']")?.textContent).toMatch(
    /Mon|Tue|Wed|Thu|Fri|Sat|Sun/u,
  );
  expect(
    screen.getByRole("table", { name: "Daily recorded usage" }).querySelectorAll("tbody tr"),
  ).toHaveLength(30);
  expect(screen.queryByRole("region", { name: "Daily detail" })).toBeNull();
});
it("names the focusable chart for the current metric without replacing it", () => {
  const view = calendarSnapshot(query);
  const page = render(<CalendarValues view={view} metric="tokens" />);
  const chart = screen.getByRole("img", { name: "Daily usage chart: Tokens" });
  expect(chart.tagName.toLowerCase()).toBe("svg");
  expect(chart.getAttribute("tabindex")).toBe("0");
  page.rerender(<CalendarValues view={view} metric="cost" />);
  expect(screen.getByRole("img", { name: "Daily usage chart: USD estimate" })).toBe(chart);
  expect(screen.queryByRole("img", { name: "Daily usage chart: Tokens" })).toBeNull();
  expect(
    screen.getByRole("table", { name: "Daily recorded usage" }).querySelectorAll("tbody tr"),
  ).toHaveLength(30);
});
it("keeps just date navigation and two local metrics", async () => {
  const read = vi.fn(
    fixtureReply(({ query: inputQuery }: { query: CalendarQuery }) => calendarSnapshot(inputQuery)),
  );
  render(
    <CalendarReportPanel selection={{ generation: 1, hostId: "host_a" }} now={now} read={read} />,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  const metric = screen.getByRole("combobox", { name: "Report metric" });
  expect(
    within(metric)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["Tokens", "Estimated cost"]);
  fireEvent.change(metric, { target: { value: "cost" } });
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Previous 30 days" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Next 30 days" })).toBeTruthy();
  expect(screen.queryByText("Report options")).toBeNull();
});
it("keeps missing data null rather than drawing invented usage", () => {
  const view = calendarSnapshot(query);
  const data = chartData(view.days, "tokens");
  expect(data.rows[0].value).toBeNull();
  expect(data.rows[0].height).toBeNull();
  expect(data.rows[14].value).toBe(600);
  expect(data.rows[14].height).toBe(1);
  render(<CalendarValues view={view} metric="tokens" />);
  const first = requireFixtureValue(
    screen.getByRole("table", { name: "Daily recorded usage" }).querySelector("tbody tr"),
  );
  expect(first.textContent).toContain("Unavailable");
  expect(first.textContent).toContain("Unknown, uncovered gap");
});
it("stacks models separately from uncertainty and retains token class facts", () => {
  const view = calendarSnapshot({ ...query, includeUncertain: true });
  view.days[14].classes = {
    cacheRead: 200,
    cacheWrite: 20,
    input: 40,
    output: 340,
    reasoning: 100,
    state: "available",
  };
  view.days[14].models = {
    named: [
      { model: "gpt-5", totalTokens: 400 },
      { model: "gpt-6", totalTokens: 200 },
    ],
    otherTokens: 0,
  };
  view.days[14].uncertain = { records: 1, totalTokens: 300 };
  const data = chartData(view.days, "tokens");
  expect(data.maximum).toBe(900);
  expect(data.rows[14].modelHeights).toEqual({
    m0: 400 / 900,
    m1: 200 / 900,
  });
  expect(
    Object.values(data.rows[14].modelHeights).reduce<number>(
      (sum, value) => sum + (value ?? 0),
      0,
    ) + data.rows[14].uncertainHeight,
  ).toBeCloseTo(1);
  expect(Object.values(data.rows[0].modelHeights).every((value) => value === null)).toBe(true);
  render(<CalendarValues view={view} metric="tokens" />);
  expect(screen.getByLabelText("Models").textContent).toContain("gpt-5");
  expect(screen.getByLabelText("Models").textContent).not.toContain("Cache write");
  const { 14: row } = screen
    .getByRole("table", { name: "Daily recorded usage" })
    .querySelectorAll("tbody tr");
  expect(Array.from(row.children, (cell) => cell.textContent).slice(1, 9)).toEqual([
    "600",
    "40",
    "340",
    "200",
    "20",
    "100",
    "0",
    "300",
  ]);
});
it.each([
  { available: false, remainder: 500, state: "inconsistent", total: 500 },
  { available: true, remainder: 200, state: "partial", total: 800 },
  { available: false, remainder: 800, state: "missing", total: 800 },
  { available: true, remainder: 0, state: "complete", total: 600 },
])(
  "preserves $total recorded tokens with $state category detail",
  ({ state, total, available, remainder }) => {
    const view = calendarSnapshot(query);
    const { 14: day } = view.days;
    day.totalTokens = total;
    view.summary.totalTokens = total;
    if (state === "missing") {
      day.classes = { state: "unavailable" };
    }
    // Otherwise retain the recorded example: 40 input + 360 output + 200 cache read.
    // Its 100 reasoning tokens are part of output, not another contribution to the total.
    const data = chartData(view.days, "tokens");
    const { 14: row } = data.rows;
    expect(data.maximum).toBe(total);
    expect(row.value).toBe(total);
    expect(row.height).toBe(1);
    expect(
      Object.values(row.modelFacts).reduce<number>((sum, value) => sum + (value ?? 0), 0),
    ).toBe(total);
    expect(row.modelHeights).toEqual({ unknown: 1 });
    render(
      <>
        <CalendarValues view={view} metric="tokens" />
        <UsageTooltip day={day} metric="tokens" />
      </>,
    );
    const definitions = Array.from(
      screen.getByRole("tooltip").querySelectorAll("dl > div"),
      (candidateRow) => [
        candidateRow.querySelector("dt")?.textContent,
        candidateRow.querySelector("dd")?.textContent,
      ],
    );
    expect(definitions).toEqual([
      ["Recorded tokens", String(total)],
      ...(remainder ? [["Unclassified tokens", String(remainder)]] : []),
      ["Excluded tokens", "2"],
    ]);
    const cells = screen
      .getByRole("table", { name: "Daily recorded usage" })
      .querySelectorAll("tbody tr")[14].children;
    expect(Array.from(cells, (cell) => cell.textContent)).toEqual([
      day.date,
      String(total),
      ...(available
        ? ["40", "360", "200", "0", "100"]
        : Array.from({ length: 5 }, () => "Unavailable")),
      String(remainder),
      "Partial, recorded usage",
      "2 excluded tokens",
      // The model-based graph and table keep the authoritative total.
      String(total),
    ]);
  },
);
it("shows only the recorded total and caveats in the tooltip", () => {
  const { 14: day } = calendarSnapshot(query).days;
  render(<UsageTooltip day={day} metric="tokens" />);
  const definitions = Array.from(
    screen.getByRole("tooltip").querySelectorAll("dl > div"),
    (row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent],
  );
  expect(definitions).toEqual([
    ["Recorded tokens", "600"],
    ["Excluded tokens", "2"],
  ]);
});
it("keeps the total and unclassified caveat without unavailable category detail", () => {
  const { 14: day } = calendarSnapshot(query).days;
  day.classes = { state: "unavailable" };
  render(<UsageTooltip day={day} metric="tokens" />);
  const definitions = Array.from(
    screen.getByRole("tooltip").querySelectorAll("dl > div"),
    (row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent],
  );
  expect(definitions).toEqual([
    ["Recorded tokens", "600"],
    ["Unclassified tokens", "600"],
    ["Excluded tokens", "2"],
  ]);
});
it("rounds captured prices and keeps model pricing details in the title", () => {
  const view = calendarSnapshot(query);
  const { 14: day } = view.days;
  day.money = {
    capturedCost: 0.39813160000000003,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "missing-prices",
    records: 3,
    state: "partial",
  };
  render(<UsageTooltip day={day} metric="cost" />);
  expect(screen.getAllByText("$0.40", { exact: true })).toHaveLength(2);
  const tip = screen.getByRole("tooltip");
  expect(within(tip).getByText("Tue, Sep 15, 2026")).toBeTruthy();
  expect(within(tip).getByLabelText("Captured cost by model").textContent).toBe(
    "Unknown modelPartial$0.40",
  );
  expect(within(tip).getByRole("listitem").getAttribute("title")).toBe(
    "$0.40 · 1 of 3 records priced · pricing partial; captured USD 0.39813160000000003",
  );
  expect(tip.textContent).not.toMatch(/accepted records priced|priced active entities/iu);
  expect(within(tip).queryByText("Captured estimate, not billed charges.")).toBeNull();
});
it("shows weekdays and exact values without zero-estimate clutter", () => {
  const { 14: day } = calendarSnapshot(query).days;
  day.uncertain = { records: 0, totalTokens: 0 };
  render(<UsageTooltip day={day} metric="tokens" />);
  const tip = screen.getByRole("tooltip");
  expect(tip.querySelector("time")?.dateTime).toBe("2026-09-15");
  expect(within(tip).getByText("Tue, Sep 15, 2026")).toBeTruthy();
  expect(within(tip).getByText("Recorded tokens")).toBeTruthy();
  expect(tip.querySelector("dl dd")?.textContent).toBe("600");
  expect(within(tip).getByText("Excluded tokens")).toBeTruthy();
  expect(within(tip).getByText("2")).toBeTruthy();
  expect(within(tip).queryByText("Uncertain estimate")).toBeNull();
  expect(within(tip).queryByText("Duplicate checks are approximate.")).toBeNull();
});
it.each(["tokens", "cost"] as const)(
  "keeps positive estimates distinct and token-only for %s",
  (metric) => {
    const { 14: day } = calendarSnapshot(query).days;
    day.uncertain = { records: 1, totalTokens: 350 };
    render(<UsageTooltip day={day} metric={metric} />);
    const tip = screen.getByRole("tooltip");
    expect(!!within(tip).queryByText("350 tokens")).toBe(metric === "tokens");
    expect(within(tip).queryByText("Duplicate checks are approximate.")).toBeNull();
    expect(tip.textContent).not.toContain("Partial, recorded usage");
  },
);
it.each([
  [0.39813160000000003, "<$1", "$0.40"],
  [1.384036, "$1", "$1.38"],
  [287.24, "$287", "$287.24"],
  [1_234_567.89, "$1M", "$1,234,567.89"],
  [Number.MAX_SAFE_INTEGER, "$9007T", "$9,007,199,254,740,991.00"],
  [0.0000001, "<$1", "<$0.01"],
  [Number.MIN_VALUE, "<$1", "<$0.01"],
] as const)("formats axis estimates without rounding %s to zero", (value, expected, displayed) => {
  expect(axisValue(value, "cost")).toBe(expected);
  const view = calendarSnapshot(query);
  view.days[14].money = {
    capturedCost: value,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "ok",
    records: 1,
    state: "available",
  };
  const data = chartData(view.days, "cost");
  expect(data.maximum).toBe(value);
  expect(data.rows[14].height).toBe(1);
  render(<CalendarValues view={view} metric="cost" />);
  expect(screen.getByRole("img")).toBeTruthy();
  const captured = screen
    .getByRole("table", { name: "Daily recorded usage" })
    .querySelectorAll("tbody tr")[14].textContent;
  expect(captured).toContain(displayed);
});
it("keeps billing limits and daily attribution exclusions in the screen-reader table", () => {
  const view = calendarSnapshot(query);
  const { 14: day } = view.days;
  day.money = {
    capturedCost: 0.39813160000000003,
    pricedEntities: 1,
    pricedRecords: 1,
    reason: "missing-prices",
    records: 60,
    state: "partial",
  };
  day.excludedTokens = 2;
  render(<CalendarValues view={view} metric="cost" />);
  const table = screen.getByRole("table", { name: "Daily recorded usage" });
  expect(table.querySelector("caption")?.textContent).toContain(
    "Captured estimate, not billed charges.",
  );
  expect(within(table).getByRole("columnheader", { name: "Recorded exclusions" })).toBeTruthy();
  const { 14: row } = table.querySelectorAll("tbody tr");
  expect(row.textContent).toContain("$0.40");
  expect(row.textContent).toContain(
    "1 of 60 accepted records priced; 1 priced active entities; pricing partial",
  );
  expect(within(row as HTMLElement).getByRole("cell", { name: "2 excluded tokens" })).toBeTruthy();
});
it("keeps date arrows visually compact with larger coarse-pointer hit areas", async () => {
  render(
    <CalendarReportPanel
      selection={{ generation: 1, hostId: "host_a" }}
      now={now}
      read={fixtureReply(({ query: inputQuery }: { query: CalendarQuery }) =>
        calendarSnapshot(inputQuery),
      )}
    />,
  );
  await screen.findByRole("group", { name: "Daily recorded values" });
  for (const label of ["Previous 30 days", "Next 30 days"]) {
    const button = screen.getByRole("button", { name: label });
    for (const token of [
      "size-8",
      "pointer-coarse:size-11",
      "inline-flex",
      "items-center",
      "justify-center",
      "shrink-0",
    ]) {
      expect(button.classList.contains(token)).toBe(true);
    }
    for (const token of ["h-8", "px-3", "py-2"]) {
      expect(button.classList.contains(token)).toBe(false);
    }
    expect(button.querySelector("svg")?.classList.contains("shrink-0")).toBe(true);
    expect(button.querySelector("span")?.classList.contains("size-8")).toBe(true);
    expect(button.classList.contains("text-muted-foreground")).toBe(true);
  }
  expect(screen.getByRole("combobox", { name: "Report metric" }).classList.contains("h-9")).toBe(
    true,
  );
});
it.each([
  [1_174_600_000, "1B"],
  [587_300_000, "587M"],
  [293_650_000, "294M"],
  [1000.5, "1K"],
  [0, "0"],
] as const)("shows whole-number token axis labels for %s", (value, expected) => {
  expect(axisValue(value, "tokens")).toBe(expected);
});
it("rounds displayed token averages without changing the chart values", () => {
  const view = calendarSnapshot(query);
  view.days[14].totalTokens = 1000;
  view.days[14].activeEntities = 3;
  const data = chartData(view.days, "per-entity");
  expect(data.rows[14].value).toBe(1000 / 3);
  render(<CalendarValues view={view} metric="per-entity" />);
  const { 14: row } = screen
    .getByRole("table", { name: "Daily recorded usage" })
    .querySelectorAll("tbody tr");
  expect(within(row as HTMLElement).getByRole("cell", { name: "333" })).toBeTruthy();
  expect(view.days[14].totalTokens).toBe(1000);
});
it("uses the same model counts and labels in legend, tooltip, and accessible daily cells", () => {
  const view = calendarSnapshot(query);
  view.days[14].models = { named: [{ model: "gpt.5[fast]", totalTokens: 400 }], otherTokens: 100 };
  render(
    <>
      <CalendarValues view={view} metric="tokens" />
      <UsageTooltip day={view.days[14]} metric="tokens" />
    </>,
  );
  expect(screen.getByLabelText("Models").textContent).toBe("gpt.5[fast]Other modelsUnknown model");
  const models = screen.getByLabelText("Tokens by model");
  expect(models.querySelectorAll("li")).toHaveLength(3);
  expect(
    Array.from(models.querySelectorAll("li [title]"), (node) => node.getAttribute("title")),
  ).toEqual(["400 tokens", "100 tokens", "100 tokens"]);
  const table = screen.getByRole("table", { name: "Daily recorded usage" });
  expect(
    Array.from(table.querySelectorAll("thead th"), (node) => node.textContent).slice(-3),
  ).toEqual(["gpt.5[fast] tokens", "Other models tokens", "Unknown model tokens"]);
  expect(
    Array.from(table.querySelectorAll("tbody tr")[14].children, (node) => node.textContent).slice(
      -3,
    ),
  ).toEqual(["400", "100", "100"]);
});
it.each([14, 0])(
  "omits duplicate or empty model details for day %s in a mixed-model range",
  (index) => {
    const view = calendarSnapshot(query);
    view.days[15] = {
      ...view.days[14],
      date: view.days[15].date,
      models: { named: [{ model: "gpt-5.4", totalTokens: 600 }], otherTokens: 0 },
    };
    const chart = chartData(view.days, "tokens");
    render(
      <>
        <CalendarValues view={view} metric="tokens" />
        <UsageTooltip
          day={view.days[index]}
          metric="tokens"
          modelView={{ series: chart.models, values: chart.rows[index].modelFacts }}
        />
      </>,
    );
    expect(screen.getByLabelText("Models").textContent).toBe("gpt-5.4Unknown model");
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelector("dl dd")?.textContent).toBe(index === 14 ? "600" : "Unavailable");
    expect(within(tooltip).queryByLabelText("Tokens by model")).toBeNull();
    const cells = screen
      .getByRole("table", { name: "Daily recorded usage" })
      .querySelectorAll("tbody tr")[index].children;
    expect(requireFixtureValue(cells.item(cells.length - 1)).textContent).toBe(
      index === 14 ? "600" : "Unavailable",
    );
  },
);
