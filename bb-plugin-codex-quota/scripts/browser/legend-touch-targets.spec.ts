import { test, expect, capture, jsonEvidence, reportTheme, runInOrder } from "./fixtures.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

for (const coarse of [false, true]) {
  test.describe(coarse ? "coarse pointer" : "fine pointer", () => {
    test.use({ hasTouch: coarse });
    for (const width of [375, 1280]) {
      for (const theme of ["light", "dark"] as const) {
        test(`legend targets ${width}px ${theme}`, async ({ page }, info) => {
          await page.setViewportSize({ height: 1100, width });
          await page.goto("/calendar.html?state=model-totals");
          await reportTheme(page, theme);
          expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(coarse);
          const legend = page.getByRole("group", { exact: true, name: "Models" });
          const model = legend.getByRole("button", { exact: true, name: "gpt-6.1-sol" });
          await expect(model).toHaveAttribute("aria-pressed", "true");
          const measurements: unknown[] = [];
          await runInOrder([100, 200], async (scale) => {
            await page.evaluate((fontScale) => {
              document.documentElement.style.fontSize = `${fontScale}%`;
            }, scale);
            await expect(legend.getByRole("button")).toHaveText(["gpt-6.1", "gpt-6.1-sol"]);
            await expect(legend.getByRole("button").first()).toHaveAccessibleName("gpt-6.1");
            await expect(model).toHaveAccessibleName("gpt-6.1-sol");
            let expectedHeight;
            if (coarse) {
              expectedHeight = 44;
            } else if (scale === 100) {
              expectedHeight = 16;
            } else {
              expectedHeight = 32;
            }
            const boxes = await legend.getByRole("button").evaluateAll((nodes) =>
              nodes.map((node) => {
                const box = node.getBoundingClientRect();
                const style = getComputedStyle(node);
                const element = node.querySelector("span");
                if (element === null) {
                  throw new Error('Missing browser fixture value: node.querySelector("span")');
                }
                const swatch = element.getBoundingClientRect();
                return {
                  background: style.backgroundColor,
                  border: style.borderWidth,
                  font: style.fontSize,
                  height: box.height,
                  lineHeight: style.lineHeight,
                  padding: style.padding,
                  swatchHeight: swatch.height,
                  swatchWidth: swatch.width,
                  width: box.width,
                  x: box.x,
                  y: box.y,
                };
              }),
            );
            expect(boxes).toHaveLength(2);
            for (const box of boxes) {
              expect(box.x).toBeGreaterThanOrEqual(0);
              expect(box.x + box.width).toBeLessThanOrEqual(width);
              expect(box.height).toBe(expectedHeight);
              if (coarse) {
                expect(box.width).toBeGreaterThanOrEqual(44);
              }
              expect(box).toMatchObject({
                background: "rgba(0, 0, 0, 0)",
                border: "0px",
                font: scale === 100 ? "12px" : "24px",
                lineHeight: scale === 100 ? "16px" : "32px",
                padding: "0px",
                swatchHeight: scale === 100 ? 10 : 20,
                swatchWidth: scale === 100 ? 10 : 20,
              });
            }
            for (let first = 0; first < boxes.length; first += 1) {
              for (const second of boxes.slice(first + 1)) {
                const box = boxes[first];
                expect(
                  box.x + box.width <= second.x ||
                    second.x + second.width <= box.x ||
                    box.y + box.height <= second.y ||
                    second.y + second.height <= box.y,
                  "legend targets do not overlap",
                ).toBe(true);
              }
            }
            measurements.push({ boxes, scale });
            if (scale === 100) {
              await capture(
                page,
                info,
                `legend-${coarse ? "touch" : "mouse"}-${width}-${theme}`,
                false,
              );
            }
            const box = requireFixtureValue(await model.boundingBox());
            const position = { x: box.width / 2, y: box.height - 2 };
            await (coarse ? model.tap({ position }) : model.click({ position }));
            await expect(model).toHaveAttribute("aria-pressed", "false");
            const restore = legend.getByRole("button", { exact: true, name: "Restore all series" });
            const restoreBox = requireFixtureValue(await restore.boundingBox());
            expect(restoreBox.height).toBe(expectedHeight);
            if (coarse) {
              expect(restoreBox.width).toBeGreaterThanOrEqual(44);
            }
            await (coarse
              ? restore.tap({ position: { x: restoreBox.width / 2, y: restoreBox.height - 2 } })
              : restore.click());
            await expect(model).toHaveAttribute("aria-pressed", "true");
            await expect(model).toBeFocused();
            await expect(restore).toHaveCount(0);
            await page.keyboard.press("Space");
            await expect(model).toHaveAttribute("aria-pressed", "false");
            await expect(model).toBeFocused();
            await page.keyboard.press("Tab");
            await expect(restore).toBeFocused();
            await page.keyboard.press("Enter");
            await expect(model).toHaveAttribute("aria-pressed", "true");
            await expect(model).toBeFocused();
            await expect(restore).toHaveCount(0);
          });
          await jsonEvidence(info, "legend-targets.json", { coarse, measurements, theme, width });
        });
      }
    }
  });
}
