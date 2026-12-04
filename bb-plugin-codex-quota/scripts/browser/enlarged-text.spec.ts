import {
  test,
  expect,
  capture,
  jsonEvidence,
  noOverflow,
  reportTheme,
  runInOrder,
  waitFrames,
} from "./fixtures.js";
import type { Locator, Page } from "@playwright/test";

const controlsFit = async function controlsFit(page: Page, panel: Locator, coarse: boolean) {
  await noOverflow(page);
  expect(
    await page.getByRole("main").evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBe(0);
  const measurements = await panel.evaluate((element) => {
    const panelRect = element.getBoundingClientRect();
    return Array.from(
      element.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select"),
      (control) => {
        const box = control.getBoundingClientRect();
        const style = getComputedStyle(control);
        const range = document.createRange();
        range.selectNodeContents(control);
        const textBoxes = control.tagName === "SELECT" ? null : range.getClientRects();
        let textContained = true;
        if (textBoxes) {
          for (let index = 0; index < textBoxes.length; index += 1) {
            const text = textBoxes.item(index);
            if (
              !text ||
              !(
                text.left >= box.left &&
                text.right <= box.right &&
                text.top >= box.top &&
                text.bottom <= box.bottom
              )
            ) {
              textContained = false;
              break;
            }
          }
        }
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d");
        if (context === null) {
          throw new Error('Missing browser fixture value: canvas.getContext("2d")');
        }
        context.font = style.font;
        const select = control as HTMLSelectElement;
        return {
          contained:
            box.left >= panelRect.left && box.right <= panelRect.right && box.right <= innerWidth,
          height: box.height,
          label: control.getAttribute("aria-label") ?? control.textContent?.trim(),
          selectedLabelFits:
            control.tagName !== "SELECT" ||
            context.measureText(select.selectedOptions[0].text).width <=
              box.width -
                Number(style.paddingLeft.replace(/px$/u, "")) -
                Number(style.paddingRight.replace(/px$/u, "")) -
                2,
          textContained,
          width: box.width,
        };
      },
    );
  });
  for (const control of measurements) {
    expect(control.contained, control.label ?? "control").toBe(true);
    expect(control.textContained, `${control.label} text`).toBe(true);
    expect(control.selectedLabelFits, `${control.label} selected label`).toBe(true);
    if (coarse) {
      expect(control.width).toBeGreaterThanOrEqual(44);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
  }
  const date = panel.locator("span[aria-label*=' to ']");
  if (await date.count()) {
    expect(
      await date.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const rects = range.getClientRects();
        for (let index = 0; index < rects.length; index += 1) {
          const text = rects.item(index);
          if (
            !text ||
            !(
              text.left >= box.left &&
              text.right <= box.right &&
              text.top >= box.top &&
              text.bottom <= box.bottom
            )
          ) {
            return false;
          }
        }
        return true;
      }),
      "date label stays readable",
    ).toBe(true);
  }
  return measurements;
};
for (const coarse of [true, false]) {
  test.describe(coarse ? "coarse pointer" : "fine pointer", () => {
    test.use({ hasTouch: coarse });
    for (const scope of ["all", "host"]) {
      test(`${scope} dashboard at 320px keeps 200% text and actions usable`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ height: 900, width: 320 });
        await page.goto(`/native-usage.html?scope=${scope}`);
        await reportTheme(page, "light");
        const panel = page.getByRole("region", {
          name: scope === "all" ? "All-machine recorded usage" : "Calendar token report",
        });
        const previous = panel.getByRole("button", { exact: true, name: "Previous 30 days" });
        const next = panel.getByRole("button", { exact: true, name: "Next 30 days" });
        await expect(previous).toBeEnabled();
        const fontBefore = await previous.evaluate((element) =>
          Number(getComputedStyle(element).fontSize.replace(/px$/u, "")),
        );
        expect(fontBefore).toBeGreaterThan(0);
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "200%";
        });
        expect(
          await previous.evaluate((element) =>
            Number(getComputedStyle(element).fontSize.replace(/px$/u, "")),
          ),
        ).toBe(fontBefore * 2);
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(coarse);
        const initial = await controlsFit(page, panel, coarse);
        await previous.focus();
        await expect(previous).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(next).toBeEnabled();
        await expect(previous).toBeFocused();
        expect(
          await previous.evaluate((element) => getComputedStyle(element).outlineStyle),
        ).not.toBe("none");
        await page.keyboard.press("Tab");
        await expect(next).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(next).toBeDisabled();
        const total = scope === "all" ? "900" : "450";
        const daily = panel.getByRole("table", { exact: true, name: "Daily recorded usage" });
        const recordedDay = daily.getByRole("row", { name: /^2026-09-15 /u });
        await expect(recordedDay.locator("td").first()).toHaveText(total);
        const surface = panel.getByRole("img", { exact: true, name: "Daily usage chart: Tokens" });
        await surface.focus();
        await page.keyboard.press("Home");
        await runInOrder(Array.from({ length: 13 }), async () => {
          await waitFrames(page, 1);
          await page.keyboard.press("ArrowRight");
        });
        const tooltip = page.getByRole("tooltip");
        await expect(tooltip.locator("time")).toHaveAttribute("datetime", "2026-09-15");
        await expect(tooltip.locator("dd").first()).toBeVisible();
        await expect(tooltip.locator("dd").first()).toHaveText(total);
        await expect(tooltip.locator("dd").first()).toHaveAttribute("title", `${total} tokens`);
        if (scope === "all") {
          const metrics = panel.getByRole("group", { name: "Chart metric" });
          await metrics.getByRole("button", { exact: true, name: "Tokens" }).focus();
          await page.keyboard.press("Tab");
          const cost = metrics.getByRole("button", { exact: true, name: "Cost" });
          await expect(cost).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(cost).toHaveAttribute("aria-pressed", "true");
          await previous.click();
          await expect(next).toBeEnabled();
          await panel.getByRole("button", { exact: true, name: "Latest" }).click();
          await expect(next).toBeDisabled();
        } else {
          const metric = panel.getByRole("combobox", { name: "Report metric" });
          await metric.focus();
          await expect(metric).toBeFocused();
          await metric.selectOption("cost");
          await expect(metric).toHaveValue("cost");
        }
        const changed = await controlsFit(page, panel, coarse);
        // Repeat navigation with pointer input, after the layout has wrapped.
        await (coarse ? previous.tap() : previous.click());
        await expect(next).toBeEnabled();
        await (coarse ? next.tap() : next.click());
        await expect(next).toBeDisabled();
        await controlsFit(page, panel, coarse);
        await capture(page, info, `${scope}-320-text200-${coarse ? "coarse" : "fine"}`);
        await jsonEvidence(info, "control-layout.json", {
          changed,
          initial,
          rootFontSize: await page.evaluate(
            () => getComputedStyle(document.documentElement).fontSize,
          ),
          viewport: 320,
        });
      });
    }
  });
}
