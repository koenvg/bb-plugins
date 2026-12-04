import { test, expect, noOverflow, capture, runInOrder } from "./fixtures.js";
import { chart } from "./calendar-driver.js";
import { layout } from "./chart-layout.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

for (const width of [320, 375, 430, 1280]) {
  test(`quota layout ${width} keeps controls readable and axes whole`, async ({ page }, info) => {
    await page.setViewportSize({ height: 900, width });
    await page.goto("/calendar.html?state=huge");
    await chart(page);
    await expect(page.getByRole("combobox", { name: "Codex host" })).toHaveCount(0);
    const check = async () => {
      const boxes = await page.evaluate(
        (selectors) =>
          Object.fromEntries(
            Object.entries(selectors).map(([name, selector]) => {
              const element = document.querySelector(selector);
              if (element === null) {
                throw new Error("Missing browser fixture value: document.querySelector(selector)");
              }
              const { right, width: elementWidth, y } = element.getBoundingClientRect();
              return [name, { right, width: elementWidth, y }];
            }),
          ),
        {
          chart: ".ts-chart",
          latest: '[aria-label="Previous 30 days"] + button + button',
          next: '[aria-label="Next 30 days"]',
          plot: ".ts-chart__grid",
          previous: '[aria-label="Previous 30 days"]',
        },
      );
      expect(boxes.next.y).toBeCloseTo(boxes.previous.y, 0);
      expect(boxes.latest.y).toBeCloseTo(boxes.previous.y, 0);
      expect(boxes.plot.width / boxes.chart.width).toBeGreaterThan(0.68);
      // The panel can scroll internally even when the document does not overflow.
      const main = page.getByRole("main");
      expect(await main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      await noOverflow(page);
    };
    await check();
    if (width === 1280) {
      // A narrow BB panel must reflow even on a wide desktop viewport.
      await page.getByRole("main").evaluate((element) => {
        element.style.width = "375px";
      });
      await expect
        .poll(async () => requireFixtureValue(await page.locator(".ts-chart").boundingBox()).width)
        .toBe(311);
      await check();
    }
    await runInOrder(["Tokens", "Cost"], async (metric) => {
      await page
        .getByRole("group", { name: "Chart metric" })
        .getByRole("button", { exact: true, name: metric })
        .click();
      const measurements = await layout(page);
      expect(measurements.y.every((label) => !label.includes("."))).toBe(true);
      expect(measurements.axisSpacing?.contained).toBe(true);
      expect(requireFixtureValue(measurements.axisSpacing).gap).toBeGreaterThanOrEqual(8);
    });
    await capture(page, info, `quota-layout-${width}`);
  });
}

test("coarse-pointer controls have 44px touch targets", async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 375 });
  await page.goto("/calendar.html?state=partial");
  await chart(page);
  await runInOrder(
    [
      ...(await page.getByRole("group", { name: "Chart metric" }).getByRole("button").all()),
      page.getByRole("button", { name: "Previous 30 days" }),
      page.getByRole("button", { name: "Next 30 days" }),
      page.getByRole("button", { exact: true, name: "Latest" }),
      page.getByRole("button", { name: "Refresh" }),
    ],
    async (control) => {
      expect(requireFixtureValue(await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    },
  );
  await expect(page.getByText("Inspect a date", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Inspect /u })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh" }).tap();
  await expect
    .poll(() =>
      page.evaluate(
        "calendarFixture.calls.filter(c => c.method === 'machineAccountsV2' && c.input.refresh).length",
      ),
    )
    .toBe(1);
  await page.getByRole("button", { name: "Previous 30 days" }).tap();
  const next = page.getByRole("button", { name: "Next 30 days" });
  await expect(next).toBeEnabled();
  await next.tap();
  await expect(next).toBeDisabled();
});
