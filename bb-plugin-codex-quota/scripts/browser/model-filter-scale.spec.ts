import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.js";
import { chart, rows } from "./calendar-driver.js";

const bars = (page: Page) =>
  page.locator(".ts-chart__bar rect").evaluateAll((nodes) =>
    nodes
      .filter((node) => Number(node.getAttribute("height")) > 0)
      .map((node) => ({
        height: Number(node.getAttribute("height")),
        key: node.getAttribute("data-ts-key"),
      })),
  );

for (const scenario of [
  {
    filteredTicks: ["0", "25", "50", "75", "100"],
    fullTicks: ["0", "150", "300", "450", "600"],
    growth: 6,
    hide: "gpt-6.1-sol",
    metric: "Tokens",
    modelFacts: ["100", "500"],
    state: "model-totals",
    subtotal: "Recorded token subtotal",
    total: "600",
  },
  {
    filteredTicks: ["$0", "$1", "$2", "$3", "$4"],
    fullTicks: ["$0", "$3", "$5", "$8", "$10"],
    growth: 2.5,
    hide: "B",
    metric: "Cost",
    modelFacts: [
      "$4.00 · 1 of 59 records priced · pricing partial",
      "$6.00 · 1 of 1 records priced · pricing available",
    ],
    state: "model-costs",
    subtotal: "Captured cost subtotal",
    total: "$10.00",
  },
]) {
  test(`model filtering rescales and restores ${scenario.metric}`, async ({ page }) => {
    await page.setViewportSize({ height: 1100, width: 1280 });
    await page.goto(`/calendar.html?state=${scenario.state}`);
    await chart(page);
    await page
      .getByRole("group", { name: "Chart metric" })
      .getByRole("button", { exact: true, name: scenario.metric })
      .click();
    const ticks = page.locator("[data-ts-key^='y-tick-label:']");
    await expect(ticks).toHaveText(scenario.fullTicks);
    const daily = await rows(page);
    expect(daily[14].slice(-2)).toEqual(scenario.modelFacts);
    const subtotal = page.getByLabel(scenario.subtotal, { exact: true });
    await expect(subtotal).toHaveText(scenario.total);
    const initial = await bars(page);
    expect(initial).toHaveLength(2);

    const model = page
      .getByRole("group", { exact: true, name: "Models" })
      .getByRole("button", { exact: true, name: scenario.hide });
    await model.click();
    await expect(model).toHaveAttribute("aria-pressed", "false");
    await expect(ticks).toHaveText(scenario.filteredTicks);
    await expect
      .poll(async () => {
        const items = await bars(page);
        return items.length;
      })
      .toBe(1);
    const result = await bars(page);
    const remaining = result[0];
    expect(remaining.key).toBe(initial[0].key);
    expect(remaining.height / initial[0].height).toBeCloseTo(scenario.growth, 2);
    expect(await rows(page)).toEqual(daily);
    await expect(subtotal).toHaveText(scenario.total);

    await page.getByRole("button", { exact: true, name: "Restore all series" }).click();
    await expect(model).toHaveAttribute("aria-pressed", "true");
    await expect(ticks).toHaveText(scenario.fullTicks);
    await expect.poll(() => bars(page)).toEqual(initial);
    expect(await rows(page)).toEqual(daily);
    await expect(subtotal).toHaveText(scenario.total);
  });
}
