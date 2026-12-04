import { test, expect, jsonEvidence } from "./fixtures.js";
import { chart, rows, tooltip } from "./calendar-driver.js";
import { layout } from "./chart-layout.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

test("large mobile token tooltip fits when the cost subtotal wraps", async ({ page }) => {
  await page.setViewportSize({ height: 812, width: 375 });
  await page.goto("/calendar.html?state=huge");
  // Reproduce CI's wider system-font metrics wrapping the subtotal onto two lines.
  await page.addStyleTag({
    content: '[aria-label="Captured cost subtotal"] { display: inline-block; max-width: 72px; }',
  });
  await chart(page);
  expect(
    requireFixtureValue(await page.getByLabel("Captured cost subtotal").boundingBox()).height,
  ).toBeGreaterThan(24);
  await tooltip(page, "tokens", await rows(page));
  const result = await layout(page);
  expect(result.tooltipContained).toBe(true);
});

test("large-value hover proof keeps the chart in the viewport", async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 375 });
  await page.goto("/calendar.html?state=huge");
  await chart(page);
  await page.getByRole("img", { name: /^Daily usage chart:/u }).scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY);
  const facts = await tooltip(page, "tokens", await rows(page));
  expect(facts.pointer).not.toBeNull();
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
});

declare global {
  interface Window {
    tooltipFrameCounts: number[];
    tooltipLayoutShift?: { before: number; after: number; trusted: boolean };
  }
}
test("metric switch waits for keyboard frames before proving hover", async ({ page }, info) => {
  await page.goto("/calendar.html?state=partial");
  await chart(page);
  await tooltip(page, "tokens", await rows(page));
  await page
    .getByRole("group", { name: "Chart metric" })
    .getByRole("button", { exact: true, name: "Cost" })
    .click();
  await chart(page);
  const dailyRows = await rows(page);

  // Keep real input and rendering, but defer frames to expose the CI input race.
  await page.evaluate(() => {
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const frames = new Map<number, { timer?: number; frame?: number }>();
    let nextId = 0;
    window.tooltipFrameCounts = [];
    document.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") {
        window.tooltipFrameCounts.push(frames.size);
      }
    });
    window.requestAnimationFrame = (onFrame) => {
      nextId += 1;
      const id = nextId;
      const pending: { timer?: number; frame?: number } = {};
      pending.timer = window.setTimeout(() => {
        delete pending.timer;
        pending.frame = request((time) => {
          frames.delete(id);
          onFrame(time);
        });
      }, 500);
      frames.set(id, pending);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      const pending = frames.get(id);
      if (!pending) {
        return cancel(id);
      }
      if (pending.timer !== undefined) {
        window.clearTimeout(pending.timer);
      }
      if (pending.frame !== undefined) {
        cancel(pending.frame);
      }
      frames.delete(id);
    };
  });
  await page.locator(".ts-chart__bar :is(rect,path)").filter({ visible: true }).first().hover();

  const facts = await tooltip(page, "cost", dailyRows);
  const keyboardFrames = await page.evaluate(() => window.tooltipFrameCounts);
  expect(keyboardFrames.length).toBeGreaterThan(0);
  expect(keyboardFrames.every((pending) => pending === 0)).toBe(true);
  expect(facts.pointer).not.toBeNull();
  expect(facts.pointer.fromDate).toBe(dailyRows[13][0]);
  await jsonEvidence(info, "deferred-frame-tooltip.json", facts);
});

for (const metric of ["tokens", "cost"] as const) {
  test(`${metric} hover follows the bar after a keyboard-time layout shift`, async ({
    page,
  }, info) => {
    await page.goto("/calendar.html?state=stale");
    await chart(page);
    await expect(page.getByText("History preparation stopped.", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("button", { exact: true, name: "Retry preparation" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("button", { exact: true, name: "Refresh chart" })).toHaveCount(0);
    await page
      .getByRole("group", { name: "Chart metric" })
      .getByRole("button", { exact: true, name: metric === "tokens" ? "Tokens" : "Cost" })
      .click();
    await chart(page);
    const dailyRows = await rows(page);

    // Reproduce the CI banner's 60px shift after the old driver caches bar coordinates.
    await page.evaluate((targetDate) => {
      const shift = (event: KeyboardEvent) => {
        if (
          event.key !== "ArrowLeft" ||
          document.querySelector(".calendar-tooltip time")?.getAttribute("datetime") !== targetDate
        ) {
          return;
        }
        const container = document.querySelector<HTMLElement>(".ts-chart-host");
        if (container === null) {
          throw new Error(
            'Missing browser fixture value: document.querySelector<HTMLElement>(".ts-chart-host")',
          );
        }
        const before = container.getBoundingClientRect().top;
        const parentElement2 = container.parentElement;
        if (parentElement2 === null) {
          throw new Error("Missing browser fixture value: container.parentElement");
        }
        parentElement2.style.paddingTop = "60px";
        window.tooltipLayoutShift = {
          after: container.getBoundingClientRect().top,
          before,
          trusted: event.isTrusted,
        };
        document.removeEventListener("keydown", shift, true);
      };
      document.addEventListener("keydown", shift, true);
    }, dailyRows[14][0]);

    const facts = await tooltip(page, metric, dailyRows);
    const shift = await page.evaluate(() => window.tooltipLayoutShift);
    expect(shift).toBeDefined();
    expect(requireFixtureValue(shift).after - requireFixtureValue(shift).before).toBe(60);
    expect(requireFixtureValue(shift).trusted).toBe(true);
    expect(facts.pointer).not.toBeNull();
    expect(facts.pointer.fromDate).toBe(dailyRows[13][0]);
    await expect(page.locator(".calendar-tooltip time")).toHaveAttribute(
      "datetime",
      dailyRows[14][0],
    );
    await jsonEvidence(info, "layout-shift-tooltip.json", { facts, metric, shift });
  });
}
