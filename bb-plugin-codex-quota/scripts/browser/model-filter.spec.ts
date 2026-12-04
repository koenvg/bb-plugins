import type { Page } from "@playwright/test";
import {
  test,
  expect,
  noOverflow,
  capture,
  jsonEvidence,
  reportTheme,
  runInOrder,
  waitFrames,
} from "./fixtures.js";
import { chart, rows, calls, tooltip } from "./calendar-driver.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

const series = (page: Page, name: string) =>
  page
    .getByRole("group", { exact: true, name: "Models" })
    .getByRole("button", { exact: true, name });
const restore = (page: Page) =>
  page.getByRole("button", { exact: true, name: "Restore all series" });
const bars = (page: Page) =>
  page.locator(".ts-chart__bar :is(rect,path)").evaluateAll((nodes) => {
    const groups = new Map<
      string,
      {
        height: number;
        y: number;
        fill: string;
        uncertain: boolean;
      }[]
    >();
    for (const node of nodes) {
      const height = Number(node.getAttribute("height"));
      if (height <= 0) {
        continue;
      }
      const key = node.dataset.tsKey;
      if (key === undefined) {
        throw new Error('Missing browser fixture value: node.getAttribute("data-ts-key")');
      }
      const { 1: identity } = JSON.parse(key.slice(key.indexOf("[")));
      const group = groups.get(identity) ?? [];
      group.push({
        fill: getComputedStyle(node).fill,
        height,
        uncertain: node.getAttribute("stroke-dasharray") === "3 2",
        y: Number(node.getAttribute("y")),
      });
      groups.set(identity, group);
    }
    return [...groups.values()].toSorted((left, right) => right[0].y - left[0].y);
  });
const axis = (page: Page) => page.locator("[data-ts-key^='y-tick-label:']").allTextContents();
const paint = (value: number) => Math.round(value * 100) / 100;
const expectedStack = async function expectedStack(page: Page, values: number[], maximum: number) {
  const bounds = await page.locator(".ts-chart__grid line").evaluateAll((lines) => {
    const positions = lines.map((line) => Number(line.getAttribute("y1")));
    return { bottom: Math.max(...positions), top: Math.min(...positions) };
  });
  let cumulative = 0;
  return values.map((value) => {
    cumulative += value;
    return {
      height: paint(((bounds.bottom - bounds.top) * value) / maximum),
      y: paint(bounds.bottom - ((bounds.bottom - bounds.top) * cumulative) / maximum),
    };
  });
};
const settled = async function settled(page: Page) {
  await chart(page);
  await waitFrames(page);
};
for (const width of [375, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`exact-series filtering ${width}px ${theme}`, async ({ page }, info) => {
      const writes: unknown[] = [];
      await page.exposeFunction("recordFilterStorageWrite", (...args: unknown[]) =>
        writes.push(args),
      );
      await page.addInitScript(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function setItem(key, value) {
          void (
            window as unknown as {
              recordFilterStorageWrite: (...args: unknown[]) => void;
            }
          ).recordFilterStorageWrite(key, value);
          return original.call(this, key, value);
        };
      });
      await page.setViewportSize({ height: 1100, width });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/calendar.html?state=model-totals");
      await reportTheme(page, theme);
      await settled(page);
      const names = ["gpt-6.1", "gpt-6.1-sol"];
      const daily = await rows(page);
      expect(daily[14].slice(-2)).toEqual(["100", "500"]);
      const initial = await bars(page);
      const surface = page.getByRole("img", { name: /^Daily usage chart:/u });
      const origin = requireFixtureValue(await surface.boundingBox());
      const bar = requireFixtureValue(
        await page.locator(".ts-chart__bar rect").first().boundingBox(),
      );
      const point = { x: bar.x - origin.x + bar.width / 2, y: bar.y - origin.y + bar.height / 2 };
      expect(initial.map((group) => group.length)).toEqual([1, 1]);
      expect(initial.map((group) => ({ height: group[0].height, y: group[0].y }))).toEqual(
        await expectedStack(page, [100, 500], 600),
      );
      const ticks = await axis(page);
      expect(ticks).toEqual(["0", "150", "300", "450", "600"]);
      const fullTip = await tooltip(page, "tokens", daily);
      const requests = await calls(page);
      const stored = [...writes];
      const allowance = await page.getByLabel("Codex allowance").textContent();
      const summary = await page.getByLabel("Recorded token subtotal").textContent();
      const legend = page.getByRole("group", { exact: true, name: "Models" });
      expect(
        await legend.evaluate((node) => ({
          column: getComputedStyle(node).columnGap,
          margin: getComputedStyle(node).marginTop,
          row: getComputedStyle(node).rowGap,
        })),
      ).toEqual({ column: "16px", margin: "0px", row: "4px" });
      await runInOrder(
        [
          page.getByRole("group", { name: "Daily recorded values" }).locator("output"),
          page.locator(`[id="${await legend.getAttribute("aria-describedby")}"]`),
        ],
        async (node) => {
          expect(
            await node.evaluate((element) => ({
              height: getComputedStyle(element).height,
              position: getComputedStyle(element).position,
              width: getComputedStyle(element).width,
            })),
          ).toEqual({ height: "1px", position: "absolute", width: "1px" });
        },
      );
      const fast = series(page, names[1]);
      await fast.focus();
      await expect(restore(page)).toHaveCount(0);
      await runInOrder(names, async (name) => {
        expect(
          await series(page, name).evaluate((node) => {
            const style = getComputedStyle(node);
            const element = node.querySelector("span");
            if (element === null) {
              throw new Error('Missing browser fixture value: node.querySelector("span")');
            }
            const swatch = getComputedStyle(element);
            return {
              background: style.backgroundColor,
              border: style.borderWidth,
              font: style.fontSize,
              gap: style.gap,
              lineHeight: style.lineHeight,
              margin: style.margin,
              padding: style.padding,
              swatchHeight: swatch.height,
              swatchWidth: swatch.width,
            };
          }),
        ).toEqual({
          background: "rgba(0, 0, 0, 0)",
          border: "0px",
          font: "12px",
          gap: "8px",
          lineHeight: "16px",
          margin: "0px",
          padding: "0px",
          swatchHeight: "10px",
          swatchWidth: "10px",
        });
      });
      await capture(page, info, `compact-default-${width}-${theme}`);
      await settled(page);
      const application = await page.getByRole("img").elementHandle();
      const plotWithinPanel = () =>
        page.getByRole("region", { name: "All-machine recorded usage" }).evaluate((panel) => {
          const base = panel.getBoundingClientRect();
          const chartHost = panel.querySelector(".ts-chart-host");
          if (!chartHost) {
            throw new Error("Missing fixture chart host");
          }
          const rect = chartHost.getBoundingClientRect();
          return { height: rect.height, width: rect.width, x: rect.x - base.x, y: rect.y - base.y };
        });
      const plot = await plotWithinPanel();
      await page.keyboard.press("Space");
      await expect(fast).toHaveAttribute("aria-pressed", "false");
      await expect(fast).toBeFocused();
      await expect(fast).toHaveText(names[1]);
      expect(
        await fast
          .locator("span")
          .last()
          .evaluate((node) => getComputedStyle(node).textDecorationLine),
      ).toBe("line-through");
      expect(
        await application.evaluate((node) => node === document.querySelector('[role="img"]')),
      ).toBe(true);
      expect(await plotWithinPanel()).toEqual(plot);
      expect(
        await fast.evaluate((node) => ({
          outline: getComputedStyle(node).outlineWidth,
          visible: node.matches(":focus-visible"),
        })),
      ).toEqual({ outline: "2px", visible: true });
      const filteredStack = await expectedStack(page, [100], 100);
      await expect.poll(() => bars(page)).toEqual([[{ ...initial[0][0], ...filteredStack[0] }]]);
      expect(await axis(page)).toEqual(["0", "25", "50", "75", "100"]);
      expect(await rows(page)).toEqual(daily);
      await tooltip(page, "tokens", daily);
      await expect(page.getByLabel("Tokens by model", { exact: true }).locator("li")).toHaveText([
        "gpt-6.1100",
        "gpt-6.1-sol500",
      ]);
      await fast.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => bars(page)).toEqual(initial);
      await expect(restore(page)).toHaveCount(0);
      await expect(fast).toBeFocused();
      await runInOrder([0, 1], async (hiddenIndex) => {
        await series(page, names[hiddenIndex]).click();
        const remaining = await bars(page);
        const expected = initial.filter((_group, index) => index !== hiddenIndex);
        const endpoints = await expectedStack(
          page,
          [100, 500].filter((_value, index) => index !== hiddenIndex),
          hiddenIndex === 0 ? 500 : 100,
        );
        expect(remaining).toEqual(
          expected.map((group, index) =>
            group.map((localBar) => ({ ...localBar, ...endpoints[index] })),
          ),
        );
        expect(await axis(page)).toEqual(
          hiddenIndex === 0 ? ["0", "125", "250", "375", "500"] : ["0", "25", "50", "75", "100"],
        );
        expect(await plotWithinPanel()).toEqual(plot);
        await restore(page).click();
        expect(await bars(page)).toEqual(initial);
        expect(
          await application.evaluate((node) => node === document.querySelector('[role="img"]')),
        ).toBe(true);
      });
      await fast.focus();
      await page.keyboard.press("Space");
      await page.keyboard.press("Tab");
      await expect(restore(page)).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(fast).toBeFocused();
      await page
        .getByRole("group", { name: "Chart metric" })
        .getByRole("button", { exact: true, name: "Cost" })
        .click();
      const cost = await bars(page);
      const costFacts = await rows(page);
      await page
        .getByRole("group", { name: "Chart metric" })
        .getByRole("button", { exact: true, name: "Tokens" })
        .click();
      await expect(fast).toHaveAttribute("aria-pressed", "false");
      await restore(page).click();
      await page
        .getByRole("group", { name: "Chart metric" })
        .getByRole("button", { exact: true, name: "Cost" })
        .click();
      expect(await bars(page)).toEqual(cost);
      expect(await rows(page)).toEqual(costFacts);
      await page
        .getByRole("group", { name: "Chart metric" })
        .getByRole("button", { exact: true, name: "Tokens" })
        .click();
      await runInOrder([0, 1], async () => {
        await runInOrder(names, async (name) => {
          await series(page, name).click();
        });
        await expect(
          page.getByRole("group", { name: "Daily recorded values" }).locator("output"),
        ).toHaveText("All model series hidden. Recorded usage is not zero.");
        expect(await bars(page)).toEqual([]);
        expect(await rows(page)).toEqual(daily);
        expect(await axis(page)).toEqual(["0"]);
        const allHiddenTip = await tooltip(page, "tokens", daily);
        expect(allHiddenTip.definitions).toEqual(fullTip.definitions);
        expect(allHiddenTip.tooltip).toBe(fullTip.tooltip);
        await page.mouse.move(0, 0);
        await surface.scrollIntoViewIfNeeded();
        const box = requireFixtureValue(await surface.boundingBox());
        await page.mouse.move(box.x + point.x, box.y + point.y);
        await expect(page.getByRole("tooltip").locator("time")).toHaveAttribute(
          "datetime",
          daily[14][0],
        );
        await expect(page.getByRole("tooltip")).toHaveText(requireFixtureValue(fullTip.tooltip));
        await restore(page).focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => bars(page)).toEqual(initial);
        await expect(series(page, names[1])).toBeFocused();
        await expect(restore(page)).toHaveCount(0);
      });
      expect(await calls(page)).toEqual(requests);
      expect(writes).toEqual(stored);
      expect(await page.getByLabel("Codex allowance").textContent()).toBe(allowance);
      expect(await page.getByLabel("Recorded token subtotal").textContent()).toBe(summary);
      await series(page, names[1]).click();
      await page.getByRole("button", { exact: true, name: "Cost" }).click();
      await page.getByRole("button", { exact: true, name: "Tokens" }).click();
      await expect(series(page, names[1])).toHaveAttribute("aria-pressed", "false");
      await noOverflow(page);
      await capture(page, info, `filtered-${width}-${theme}`);
      await jsonEvidence(info, "filter-geometry.json", {
        daily,
        filtered: await bars(page),
        fullTip,
        initial,
        requests,
        stored,
        ticks,
      });
      await page.reload();
      await settled(page);
      await expect(series(page, names[1])).toHaveAttribute("aria-pressed", "true");
    });
  }
}
test("uncertainty restacks unfiltered on the visible daily scale", async ({ page }, info) => {
  await page.goto("/calendar.html?state=partial");
  await settled(page);
  const daily = await rows(page);
  const initial = await bars(page);
  expect(initial.map((group) => group[0].uncertain)).toEqual([false, true]);
  const ticks = await axis(page);
  expect(ticks).toEqual(["0", "225", "450", "675", "900"]);
  const [, [uncertainty]] = initial;
  const endpoints = await expectedStack(page, [600, 300], 900);
  expect(initial.map((group) => ({ height: group[0].height, y: group[0].y }))).toEqual(endpoints);
  expect(initial[0][0].height / uncertainty.height).toBeCloseTo(
    endpoints[0].height / endpoints[1].height,
    5,
  );
  await series(page, "Unknown model").click();
  const filtered = await bars(page);
  const expected = await expectedStack(page, [300], 300);
  expect(filtered).toEqual([[{ ...uncertainty, ...expected[0] }]]);
  expect(await axis(page)).toEqual(["0", "75", "150", "225", "300"]);
  expect(await rows(page)).toEqual(daily);
  await tooltip(page, "tokens", daily);
  await expect(page.getByRole("tooltip")).toContainText("Recorded tokens600");
  await expect(page.getByRole("tooltip")).toContainText("Uncertain estimate300 tokens");
  await restore(page).click();
  expect(await bars(page)).toEqual(initial);
  await jsonEvidence(info, "uncertainty.json", { daily, filtered, initial, ticks });
});
test("unknown model filter keeps complete attribution", async ({ page }) => {
  await page.goto("/calendar.html?state=unknown-models");
  await settled(page);
  const daily = await rows(page);
  expect(daily[14].slice(-1)).toEqual(["600"]);
  const initial = await bars(page);
  await series(page, "Unknown model").click();
  expect(await bars(page)).toEqual([]);
  await expect(series(page, "Unknown model")).toHaveAttribute("aria-pressed", "false");
  expect(await rows(page)).toEqual(daily);
  await tooltip(page, "tokens", daily);
  await expect(page.getByRole("tooltip")).toContainText("Recorded tokens600");
  await restore(page).click();
  expect(await bars(page)).toEqual(initial);
});
test("stale state keeps selection without refresh controls, range navigation resets it", async ({
  page,
}) => {
  await page.goto("/calendar.html?state=stale");
  await settled(page);
  await series(page, "Unknown model").click();
  await expect(page.getByRole("button", { exact: true, name: "Refresh chart" })).toHaveCount(0);
  await expect(page.getByRole("button", { exact: true, name: "Retry preparation" })).toHaveCount(0);
  await expect(page.getByText("Recorded values are out of date.", { exact: false })).toHaveCount(0);
  await expect(series(page, "Unknown model")).toHaveAttribute("aria-pressed", "false");
  await page.goto("/calendar.html?state=model-totals");
  await settled(page);
  await series(page, "gpt-6.1-sol").click();
  const previous = page.getByRole("button", { name: "Previous 30 days" });
  await previous.click();
  await expect(series(page, "gpt-6.1-sol")).toHaveAttribute("aria-pressed", "true");
  await expect(previous).toBeFocused();
});
for (const width of [375, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`tiny and reserved-name series ${width}px ${theme}`, async ({ page }, info) => {
      await page.setViewportSize({ height: 1100, width });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/calendar.html?state=filter-edges");
      await reportTheme(page, theme);
      await settled(page);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      const names = [
        "Other models named model",
        "Unknown model named model",
        `long-model.${"x".repeat(117)}`,
        "tiny.[model]",
        "unknown",
        "Other models",
        "Unknown model",
      ];
      const legend = page.getByRole("group", { exact: true, name: "Models" });
      await expect(legend.getByRole("button")).toHaveCount(7);
      const daily = await rows(page);
      expect(daily[14].slice(-7)).toEqual(["100", "100", "199", "1", "100", "50", "50"]);
      expect(daily[0][1]).toBe("0");
      expect(daily[1][1]).toBe("Unavailable");
      expect(daily[0][9]).toBe("Observed inactivity");
      expect(daily[14][10]).toBe("2 excluded tokens");
      const initial = await bars(page);
      expect(initial.map((group) => group.length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
      const endpoints = await expectedStack(page, [100, 100, 199, 1, 100, 50, 50, 300], 900);
      expect(initial.map((group) => ({ height: group[0].height, y: group[0].y }))).toEqual(
        endpoints,
      );
      expect(initial[3][0].height / initial[7][0].height).toBeCloseTo(
        endpoints[3].height / endpoints[7].height,
        5,
      );
      expect(initial[3][0].height).toBeLessThan(1);
      const long = series(page, names[2]);
      const box = requireFixtureValue(await long.boundingBox());
      expect(box.height).toBe(width === 375 ? 64 : 44);
      expect(await long.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await runInOrder(names, async (name, index) => {
        await series(page, name).click();
        await expect(series(page, name)).toHaveAttribute("aria-pressed", "false");
        await runInOrder(names.slice(index + 1), async (sibling) => {
          await expect(series(page, sibling)).toHaveAttribute("aria-pressed", "true");
        });
        expect(await rows(page)).toEqual(daily);
      });
      const filtered = await bars(page);
      expect(filtered.map((group) => group[0].uncertain)).toEqual([true]);
      const expected = await expectedStack(page, [300], 300);
      expect(filtered).toEqual([[{ ...initial[7][0], ...expected[0] }]]);
      expect(await axis(page)).toEqual(["0", "75", "150", "225", "300"]);
      await tooltip(page, "tokens", daily);
      await expect(page.getByLabel("Tokens by model", { exact: true }).locator("li")).toHaveCount(
        7,
      );
      await expect(page.getByRole("tooltip")).toContainText("tiny.[model]1");
      await restore(page).focus();
      await page.keyboard.press("Space");
      expect(await bars(page)).toEqual(initial);
      await expect(series(page, names[6])).toBeFocused();
      await expect(restore(page)).toHaveCount(0);
      const labelBox = requireFixtureValue(await long.locator("span").last().boundingBox());
      await page.touchscreen.tap(labelBox.x + labelBox.width - 1, labelBox.y + labelBox.height - 1);
      await expect(long).toHaveAttribute("aria-pressed", "false");
      await runInOrder(
        names.filter((name) => name !== names[2]),
        async (name) => {
          await expect(series(page, name)).toHaveAttribute("aria-pressed", "true");
        },
      );
      await long.click();
      const swatchBox = requireFixtureValue(
        await series(page, names[0]).locator("span").first().boundingBox(),
      );
      await page.touchscreen.tap(swatchBox.x + 5, swatchBox.y + 5);
      await expect(series(page, names[0])).toHaveAttribute("aria-pressed", "false");
      await runInOrder(names.slice(1), async (name) => {
        await expect(series(page, name)).toHaveAttribute("aria-pressed", "true");
      });
      await series(page, names[0]).click();
      await noOverflow(page);
      expect(
        await page.getByRole("main").evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBe(0);
      await capture(page, info, `filter-edges-${width}-${theme}`);
      await jsonEvidence(info, "tiny-series.json", { daily, filtered, initial, long: box });
    });
  }
}
for (const state of ["unknown", "inactive", "filter-uncertain-only"]) {
  test(`no recorded series stays honest and recoverable: ${state}`, async ({ page }) => {
    await page.goto(`/calendar.html?state=${state}`);
    await settled(page);
    const daily = await rows(page);
    expect(daily[14][1]).toBe(state === "inactive" ? "0" : "Unavailable");
    await expect(
      page.getByRole("group", { exact: true, name: "Models" }).getByRole("button"),
    ).toHaveCount(0);
    await expect(
      page.getByRole("group", { name: "Daily recorded values" }).locator("output"),
    ).toHaveText("No recorded model series.");
    await expect(restore(page)).toHaveCount(0);
    expect(await rows(page)).toEqual(daily);
    if (state === "filter-uncertain-only") {
      expect(daily[14][8]).toBe("300");
      expect(await axis(page)).toEqual(["0", "75", "150", "225", "300"]);
      const result = await bars(page);
      expect(result.map((group) => group.map((bar) => bar.uncertain))).toEqual([[true]]);
      await tooltip(page, "tokens", daily);
      await expect(page.getByRole("tooltip")).toContainText("Recorded tokensUnavailable");
      await expect(page.getByRole("tooltip")).toContainText("Uncertain estimate300 tokens");
      await expect(page.getByLabel("Tokens by model", { exact: true })).toHaveCount(0);
    } else {
      expect(await bars(page)).toEqual([]);
    }
  });
}
