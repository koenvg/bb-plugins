import type { Page } from "@playwright/test";
import { expect, runInOrder } from "./fixtures.js";
import { accessibleFacts, verifyTooltip } from "./proof.js";
import type { Metric, AxNode } from "./proof.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

export interface Call {
  method: string;
  input: {
    hostId?: string;
    query?: { group: string; scope: unknown; comparison?: unknown; includeUncertain?: boolean };
  };
}
declare global {
  interface Window {
    calendarFixture: { calls: Call[]; errors: string[]; pending: () => number };
  }
}
export const calls = (page: Page): Promise<Call[]> =>
  page.evaluate(() => window.calendarFixture.calls);
export const rows = (page: Page): Promise<string[][]> =>
  page
    .locator('table[aria-label="Daily recorded usage"] tbody tr')
    .evaluateAll((elements) =>
      elements.map((row) => Array.from(row.children, (cell) => cell.textContent ?? "")),
    );
export const chart = async function chart(page: Page) {
  await expect(page.locator('.ts-chart[role="img"]')).toBeVisible();
  await page.waitForFunction(() => {
    const element = document.querySelector(".ts-chart-host");
    if (element == null) {
      throw new Error('Missing browser fixture value: document.querySelector(".ts-chart-host")');
    }
    const container = element.getBoundingClientRect();
    const element2 = document.querySelector(".ts-chart");
    if (element2 == null) {
      throw new Error('Missing browser fixture value: document.querySelector(".ts-chart")');
    }
    const surface = element2.getBoundingClientRect();
    return container.width > 250 && Math.abs(container.width - surface.width) < 1;
  });
};
const tooltipFacts = async function tooltipFacts(
  page: Page,
  metric: Metric,
  row: string[],
  fromDate?: string | null,
) {
  const definitions = await page.locator(".calendar-tooltip dl > div").evaluateAll((elements) =>
    elements.map((e) => {
      const element3 = e.querySelector("dt");
      if (element3 == null) {
        throw new Error('Missing browser fixture value: e.querySelector("dt")');
      }
      const element4 = e.querySelector("dd");
      if (element4 == null) {
        throw new Error('Missing browser fixture value: e.querySelector("dd")');
      }
      return [element3.textContent, element4.textContent];
    }),
  );
  const lines = await page
    .locator(
      '.calendar-tooltip [role="tooltip"] > div:not([aria-label="Tokens by model"]):not([aria-label="Captured cost by model"]) p',
    )
    .allTextContents();
  const date = await page.locator(".calendar-tooltip time").getAttribute("datetime");
  verifyTooltip(row, metric, date, definitions, lines, fromDate);
  return {
    definitions,
    lines,
    row,
    tooltip: await page.locator(".calendar-tooltip").textContent(),
    ...(fromDate === undefined ? {} : { fromDate }),
  };
};
export const pointAtDate = async function pointAtDate(
  page: Page,
  index: number,
  position: "top" | "baseline" = "baseline",
) {
  const point = await page.locator(".ts-chart").evaluate(
    (surface, { index, position }) => {
      const bounds = surface.getBoundingClientRect();
      const grid = surface.querySelector<SVGLineElement>("[data-ts-key^='y-grid:']");
      if (grid == null) {
        throw new Error(
          "Missing browser fixture value: surface.querySelector<SVGLineElement>(\"[data-ts-key^='y-grid:']\")",
        );
      }
      const left = grid.x1.baseVal.value;
      const right = grid.x2.baseVal.value;
      const lines = Array.from(
        surface.querySelectorAll<SVGLineElement>("[data-ts-key^='y-grid:']"),
      );
      const top = Math.min(...lines.map((line) => line.y1.baseVal.value));
      const baseline = Math.max(...lines.map((line) => line.y1.baseVal.value));
      const plotWidth = right - left;
      const step = plotWidth / 30.2;
      return {
        x: bounds.left + left + step * (index + 0.6),
        y: bounds.top + (position === "top" ? top + 2 : baseline - 2),
      };
    },
    { index, position },
  );
  const viewport = requireFixtureValue(page.viewportSize());
  expect(point.x).toBeGreaterThan(0);
  expect(point.x).toBeLessThan(viewport.width);
  expect(point.y).toBeGreaterThan(0);
  expect(point.y).toBeLessThan(viewport.height);
  await page.mouse.move(point.x, point.y);
};
const renderedInputFrames = async function renderedInputFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
};
export const tooltip = async function tooltip(page: Page, metric: Metric, dailyRows: string[][]) {
  const surface = page.locator('.ts-chart[role="img"]');
  await page.mouse.move(0, 0);
  await surface.focus();
  await renderedInputFrames(page);
  await page.keyboard.press("Home");
  const date = page.locator(".calendar-tooltip time");
  await expect(date).toHaveAttribute("datetime", dailyRows[0][0]);
  await runInOrder(Array.from({ length: 14 }), async (_, step) => {
    await renderedInputFrames(page);
    await page.keyboard.press("ArrowRight");
    await expect(date).toHaveAttribute("datetime", dailyRows[step + 1][0]);
  });
  const keyboard = await tooltipFacts(page, metric, dailyRows[14]);
  await renderedInputFrames(page);
  await page.keyboard.press("ArrowLeft");
  await expect(date).toHaveAttribute("datetime", dailyRows[13][0]);
  const fromDate = await date.getAttribute("datetime");
  await renderedInputFrames(page);
  await pointAtDate(page, 14);
  await expect(date).toHaveAttribute("datetime", dailyRows[14][0]);
  const pointer = await tooltipFacts(page, metric, dailyRows[14], fromDate);
  return { ...keyboard, pointer };
};
export const axFacts = async function axFacts(page: Page, dailyRows: string[][], metric: Metric) {
  const session = await page.context().newCDPSession(page);
  try {
    const result = await session.send("Accessibility.getFullAXTree");
    const headers = await page
      .locator('table[aria-label="Daily recorded usage"] thead th')
      .allTextContents();
    return accessibleFacts(
      result.nodes as AxNode[],
      dailyRows,
      metric,
      "UTC",
      headers.slice(metric === "tokens" ? 11 : 5),
    );
  } finally {
    await session.detach();
  }
};
export const interactions = async function interactions(page: Page, state: string, suite: string) {
  const click = (name: string) => page.getByRole("button", { exact: true, name }).click();
  const daily = page.locator('table[aria-label="Daily recorded usage"]');
  const chartReads = async () => {
    const requests = await calls(page);
    return requests.filter(
      (call) =>
        call.method === "machineReports" &&
        requireFixtureValue(call.input.query).group === "workspace",
    ).length;
  };
  if (state === "partial" && suite === "calendar") {
    const start = await chartReads();
    await runInOrder(["2026-08-03", "2026-07-04"], async (date) => {
      await click("Previous 30 days");
      await expect(daily).toContainText(date);
    });
    await expect(
      page.getByRole("button", { exact: true, name: "Previous 30 days" }),
    ).toBeDisabled();
    await runInOrder(["2026-08-03", "2026-09-02"], async (date) => {
      await click("Next 30 days");
      await expect(daily).toContainText(date);
    });
    expect(await chartReads()).toBe(start + 4);
  }
  if (state === "retry") {
    const start = await chartReads();
    await click("Retry chart");
    await chart(page);
    expect(await chartReads()).toBe(start + 1);
  }
  if (state === "stale") {
    const start = await chartReads();
    await click("Refresh chart");
    await expect(
      page.getByText("Recorded values are out of date.", { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole("button", { exact: true, name: "Retry chart" })).toBeEnabled();
    expect(await chartReads()).toBe(start + 1);
    const visibleRows = await rows(page);
    expect(visibleRows[14][1]).not.toMatch(/^(Unavailable|0)$/);
  }
  if (["latest", "cancel"].includes(state)) {
    const start = await chartReads();
    await click("Previous 30 days");
    await expect.poll(chartReads).toBe(start + 1);
    await expect(daily).toHaveCount(0);
    if (state === "latest") {
      await expect(
        page.getByText("No usable recorded history for this range.", { exact: false }),
      ).toBeVisible();
    } else {
      await page.waitForFunction(() => window.calendarFixture.pending() > 0);
    }
    await click("Latest");
    await chart(page);
    const visibleRows = await rows(page);
    expect(visibleRows[0][0]).toBe("2026-09-02");
    expect(await chartReads()).toBe(start + 2);
    if (state === "cancel") {
      const before = await rows(page);
      await click("Release pending responses");
      // Observe delayed obsolete response completion.
      await page.waitForTimeout(200);
      expect(await rows(page)).toEqual(before);
    }
  }
  if (state === "offline") {
    await expect(
      page.getByText("Last-known summaries retained for Host B", { exact: false }),
    ).toBeVisible();
    await expect(page.getByLabel("Recorded token subtotal")).toHaveText("1.2 thousand");
    const requests = await calls(page);
    expect(requests.some((call) => call.method === "selectHost")).toBe(false);
  }
  if (state === "settings") {
    const managementReads = () =>
      calls(page).then((items) =>
        items.filter((call) => ["historyReadiness", "historicalImport"].includes(call.method)),
      );
    expect(await managementReads()).toHaveLength(0);
    await click("Show usage settings");
    await expect(page.getByLabel("Usage collection settings")).toBeVisible();
    expect(await managementReads()).toHaveLength(0);
    await page.locator("summary", { hasText: "Machine status and collection settings" }).click();
    expect(await managementReads()).toHaveLength(0);
    const management = page.getByRole("button", { exact: true, name: "Manage history" });
    await management.nth(0).click();
    await page.waitForFunction(() => window.calendarFixture.pending() === 2);
    await management.nth(0).click();
    await expect(page.getByLabel("History readiness")).toHaveCount(0);
    await management.nth(1).click();
    await page.waitForFunction(() => window.calendarFixture.pending() === 4);
    await click("Release pending responses");
    await expect(
      page.getByText("History not configured on this host.", { exact: false }),
    ).toBeVisible();
    const requests = await managementReads();
    expect(requests).toHaveLength(4);
    expect(requests.slice(0, 2).every((call) => call.input.hostId === "host_a")).toBe(true);
    expect(requests.slice(2).every((call) => call.input.hostId === "host_b")).toBe(true);
    await click("Show chart");
    await chart(page);
  }
};
