import {
  test,
  expect,
  jsonEvidence,
  reportTheme,
  repeatUntil,
  runInOrder,
  waitFrames,
} from "./fixtures.js";
import { chart, calls, rows } from "./calendar-driver.js";
import { layout } from "./chart-layout.js";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

for (const theme of ["light", "dark"] as const) {
  for (const portalMode of ["popover", "fallback"] as const) {
    for (const state of ["model-totals", "tooltip-max"]) {
      for (const metric of ["tokens", "cost"] as const) {
        test(`viewport tooltip ${state} ${metric} ${portalMode} ${theme}`, async ({
          page,
        }, info) => {
          await page.setViewportSize({ height: 812, width: 375 });
          if (portalMode === "fallback") {
            await page.addInitScript(() => {
              Object.defineProperty(HTMLElement.prototype, "showPopover", { value: undefined });
            });
          }
          await page.goto(`/calendar.html?state=${state}`);
          await reportTheme(page, theme);
          await chart(page);
          if (metric === "cost") {
            await page.getByRole("button", { exact: true, name: "Cost" }).click();
            await chart(page);
          }
          await page.evaluate(() => {
            const shell = document.createElement("div");
            shell.id = "scrolling-shell";
            shell.style.cssText = "position:fixed;inset:0;overflow:auto;transform:translateZ(0)";
            const spacer = document.createElement("div");
            spacer.style.height = "900px";
            document.body.append(shell);
            const element2 = document.querySelector("#root");
            if (element2 === null) {
              throw new Error('Missing browser fixture value: document.querySelector("#root")');
            }
            shell.append(spacer, element2);
            const element3 = document.querySelector(".ts-chart");
            if (element3 === null) {
              throw new Error('Missing browser fixture value: document.querySelector(".ts-chart")');
            }
            shell.scrollTop = element3.getBoundingClientRect().top - 492;
          });
          const surface = page.getByRole("img", { name: /^Daily usage chart:/u });
          await expect
            .poll(async () => Math.abs(requireFixtureValue(await surface.boundingBox()).y - 492))
            .toBeLessThanOrEqual(1);
          expect(requireFixtureValue(await surface.boundingBox()).height).toBe(320);
          const beforeCalls = await calls(page);
          const beforeRows = await rows(page);
          const card = page.locator('.calendar-tooltip [role="tooltip"]');
          const native = page.locator(".calendar-tooltip");
          await page.locator(".ts-chart__bar :is(rect,path)").last().tap();
          await expect(native).toHaveAttribute("data-sticky", "true");
          await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
          const touchBounds = await card.boundingBox();
          await jsonEvidence(info, "touch-placement.json", touchBounds);
          await page.screenshot({ path: info.outputPath("touch-pinned.png") });
          expect(
            requireFixtureValue(touchBounds).y + requireFixtureValue(touchBounds).height,
          ).toBeLessThanOrEqual(804);
          await page.keyboard.press("Escape");
          await expect(native).toBeHidden();
          await surface.focus();
          await page.keyboard.press("Home");
          await runInOrder(Array.from({ length: 14 }), async () => {
            await waitFrames(page, 1);
            await page.keyboard.press("ArrowRight");
          });
          await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
          await page.keyboard.press("Enter");
          await expect(native).toHaveAttribute("data-sticky", "true");
          let expected;
          if (metric === "cost") {
            expected = "$0.40";
          } else if (state === "tooltip-max") {
            expected = "3,000 tokens";
          } else {
            expected = "600 tokens";
          }
          const firstValue = expect(card.locator("dd").first());
          await (metric === "tokens"
            ? firstValue.toHaveAttribute("title", expected)
            : firstValue.toHaveText(expected));
          if (metric === "tokens") {
            await expect(card.locator("dl dt")).toHaveText(
              state === "tooltip-max"
                ? [
                    "Recorded tokens",
                    "Unclassified tokens",
                    "Uncertain estimate",
                    "Excluded tokens",
                  ]
                : ["Recorded tokens", "Excluded tokens"],
            );
            const detail = card.getByLabel("Tokens by model").locator("li");
            if (state === "model-totals") {
              await expect(detail).toHaveText(["gpt-6.1100", "gpt-6.1-sol500"]);
            } else {
              await expect(detail).toHaveCount(10);
              await expect(detail.locator("span.tabular-nums")).toHaveText(
                Array.from({ length: 10 }, () => "300"),
              );
              await expect(detail.first()).toHaveText(`model-0-${"x".repeat(120)}300`);
              await expect(detail.nth(7)).toHaveText(`model-7-${"x".repeat(120)}300`);
              await expect(detail.nth(8)).toHaveText("Other models300");
              await expect(detail.last()).toHaveText("Unknown model300");
              await expect(card).toContainText("Unclassified tokens2.4 thousand");
              await expect(card).toContainText("Uncertain estimate300 tokens");
              const rowMetrics = await detail.evaluateAll((items) =>
                items.map((item) => {
                  const label = item.querySelector<HTMLElement>("span.truncate");
                  const value = item.querySelector<HTMLElement>("span.tabular-nums");
                  if (label === null || value === null) {
                    throw new Error("Missing model label or count element");
                  }
                  const labelRect = label.getBoundingClientRect();
                  const valueRect = value.getBoundingClientRect();
                  return {
                    sameLine: Math.abs(valueRect.top - labelRect.top) <= 2,
                    textOverflow: getComputedStyle(label).textOverflow,
                    title: label.getAttribute("title"),
                    truncated: label.scrollWidth > label.clientWidth,
                    valueRight: Math.round(valueRect.right),
                  };
                }),
              );
              for (const row of rowMetrics) {
                expect(row.sameLine).toBe(true);
                expect(row.textOverflow).toBe("ellipsis");
              }
              expect(new Set(rowMetrics.map((row) => row.valueRight)).size).toBe(1);
              for (const [index, row] of rowMetrics.slice(0, 8).entries()) {
                expect(row.truncated).toBe(true);
                expect(row.title).toBe(`model-${index}-${"x".repeat(120)}`);
              }
              expect(rowMetrics[8]).toMatchObject({ title: "Other models", truncated: false });
              expect(rowMetrics[9]).toMatchObject({ title: "Unknown model", truncated: false });
            }
          }
          const geometry = await native.evaluate((element) => {
            const tooltipValue = element.querySelector<HTMLElement>('[role="tooltip"]');
            if (tooltipValue === null) {
              throw new Error(
                "Missing browser fixture value: element.querySelector<HTMLElement>('[role=\"tooltip\"]')",
              );
            }
            const element4 = document.querySelector(".ts-chart-surface");
            if (element4 === null) {
              throw new Error(
                'Missing browser fixture value: document .querySelector(".ts-chart-surface")',
              );
            }
            return {
              card: tooltipValue.getBoundingClientRect().toJSON(),
              clientHeight: tooltipValue.clientHeight,
              native: element.getBoundingClientRect().toJSON(),
              portal: (element as HTMLElement).dataset.tsChartTooltipPortal ?? null,
              scrollHeight: tooltipValue.scrollHeight,
              surface: element4.getBoundingClientRect().toJSON(),
            };
          });
          await jsonEvidence(info, "placement.json", geometry);
          await page.screenshot({ path: info.outputPath("pinned.png") });
          expect(geometry.portal).toBe(portalMode);
          const result = await layout(page);
          const themeFacts = result.tooltipTheme;
          expect(themeFacts.backgroundAlpha).toBe(1);
          expect(themeFacts.opacity).toBe(1);
          for (const text of themeFacts.textContrast) {
            expect(text.ratio).toBeGreaterThanOrEqual(4.5);
          }
          await jsonEvidence(info, "theme.json", themeFacts);
          expect(geometry.card.top).toBeGreaterThanOrEqual(8);
          expect(geometry.card.bottom).toBeLessThanOrEqual(804);
          expect(geometry.card.left).toBeGreaterThanOrEqual(8);
          expect(geometry.card.right).toBeLessThanOrEqual(367);
          if (state === "tooltip-max" && metric === "tokens") {
            // Keep the pinned anchor inside both viewports so resize cannot hide it and drop focus.
            const originalScroll = await page.locator("#scrolling-shell").evaluate((shell) => {
              const original = shell.scrollTop;
              const element5 = document.querySelector(".ts-chart");
              if (element5 === null) {
                throw new Error(
                  'Missing browser fixture value: document.querySelector(".ts-chart")',
                );
              }
              shell.scrollTop += element5.getBoundingClientRect().top - 20;
              return original;
            });
            await expect
              .poll(async () => Math.abs(requireFixtureValue(await surface.boundingBox()).y - 20))
              .toBeLessThanOrEqual(1);
            await page.setViewportSize({ height: 360, width: 375 });
            await page.keyboard.press("Escape");
            await expect(native).toBeHidden();
            await surface.focus();
            await page.keyboard.press("Home");
            await runInOrder(Array.from({ length: 14 }), async () => {
              await waitFrames(page, 1);
              await page.keyboard.press("ArrowRight");
            });
            await page.keyboard.press("Enter");
            await expect(native).toHaveAttribute("data-sticky", "true");
            await expect(card).toBeFocused();
            await expect
              .poll(() => card.evaluate((element) => element.scrollHeight > element.clientHeight))
              .toBe(true);
            const session = await page.context().newCDPSession(page);
            try {
              await session.send("Input.dispatchTouchEvent", {
                touchPoints: [{ x: 180, y: 300 }],
                type: "touchStart",
              });
              await runInOrder([260, 200, 140, 80, 40], async (y) => {
                await session.send("Input.dispatchTouchEvent", {
                  touchPoints: [{ x: 180, y }],
                  type: "touchMove",
                });
              });
              await session.send("Input.dispatchTouchEvent", { touchPoints: [], type: "touchEnd" });
              await expect
                .poll(() => card.evaluate((element) => element.scrollTop))
                .toBeGreaterThan(0);
            } finally {
              await session.detach();
            }
            await card.evaluate((element) => {
              const { promise, resolve } = Promise.withResolvers<undefined>();
              let previous = -1;
              let stableFrames = 0;
              const settled = () => {
                stableFrames = element.scrollTop === previous ? stableFrames + 1 : 0;
                previous = element.scrollTop;
                if (stableFrames === 12) {
                  resolve(undefined);
                } else {
                  requestAnimationFrame(settled);
                }
              };
              requestAnimationFrame(settled);
              return promise;
            });
            await card.hover();
            await page.mouse.wheel(0, 10_000);
            await expect
              .poll(() =>
                card.evaluate(
                  (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
                ),
              )
              .toBe(true);
            await expect(card.getByLabel("Tokens by model").locator("li").last()).toBeInViewport({
              ratio: 1,
            });
            await page.screenshot({ path: info.outputPath("scrolled-last-row.png") });
            await page.setViewportSize({ height: 812, width: 375 });
            await page.locator("#scrolling-shell").evaluate((shell, top) => {
              shell.scrollTop = top;
            }, originalScroll);
            await expect
              .poll(async () => Math.abs(requireFixtureValue(await surface.boundingBox()).y - 492))
              .toBeLessThanOrEqual(1);
            await expect(card).toBeFocused();
            await expect(native).toHaveAttribute("data-sticky", "true");
            await jsonEvidence(info, "escape-focus.json", {
              bounds: await card.boundingBox(),
              focusedRole: await card.evaluate(() => document.activeElement?.getAttribute("role")),
              originalScroll,
            });
          }
          await page.keyboard.press("Escape");
          await expect(native).toBeHidden();
          await page.locator(".ts-chart__bar :is(rect,path)").last().tap();
          await expect(native).toHaveAttribute("data-sticky", "true");
          await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
          await expect
            .poll(
              async () =>
                requireFixtureValue(await card.boundingBox()).y +
                requireFixtureValue(await card.boundingBox()).height,
            )
            .toBeLessThanOrEqual(804);
          await page.locator("#scrolling-shell").evaluate((shell) => {
            shell.scrollTop += 80;
          });
          await expect
            .poll(async () => Math.abs(requireFixtureValue(await surface.boundingBox()).y - 412))
            .toBeLessThanOrEqual(1);
          await expect
            .poll(
              async () =>
                requireFixtureValue(await card.boundingBox()).y +
                requireFixtureValue(await card.boundingBox()).height,
            )
            .toBeLessThanOrEqual(804);
          await page.setViewportSize({ height: 720, width: 375 });
          await expect
            .poll(
              async () =>
                requireFixtureValue(await card.boundingBox()).y +
                requireFixtureValue(await card.boundingBox()).height,
            )
            .toBeLessThanOrEqual(712);
          await expect
            .poll(async () => requireFixtureValue(await card.boundingBox()).y)
            .toBeGreaterThanOrEqual(8);
          const resized = await card.boundingBox();
          expect(requireFixtureValue(resized).x).toBeGreaterThanOrEqual(8);
          expect(
            requireFixtureValue(resized).x + requireFixtureValue(resized).width,
          ).toBeLessThanOrEqual(367);
          await jsonEvidence(info, "resized-placement.json", resized);
          await page.keyboard.press("Escape");
          await expect(native).toBeHidden();
          if (metric === "tokens" && state === "model-totals") {
            const filter = page.getByRole("button", { exact: true, name: "gpt-6.1-sol" });
            await filter.focus();
            await page.keyboard.press("Space");
            await expect(filter).toHaveAttribute("aria-pressed", "false");
            await surface.focus();
            await page.keyboard.press("Home");
            await runInOrder(Array.from({ length: 14 }), async () => {
              await waitFrames(page, 1);
              await page.keyboard.press("ArrowRight");
            });
            await page.keyboard.press("Enter");
            await expect(card.locator("dd").first()).toHaveAttribute("title", "600 tokens");
            await expect(card.getByLabel("Tokens by model")).toContainText("gpt-6.1-sol500");
            await page.keyboard.press("Escape");
          }
          expect(await rows(page)).toEqual(beforeRows);
          expect(await calls(page)).toEqual(beforeCalls);
        });
      }
    }
  }
}
for (const portalMode of ["popover", "fallback"] as const) {
  for (const textSize of ["default", "larger"] as const) {
    test(`keyboard tall content ${portalMode} ${textSize}`, async ({ page }, info) => {
      await page.setViewportSize({ height: 360, width: 375 });
      if (portalMode === "fallback") {
        await page.addInitScript(() => {
          Object.defineProperty(HTMLElement.prototype, "showPopover", { value: undefined });
        });
      }
      await page.goto("/calendar.html?state=tooltip-max");
      await chart(page);
      if (textSize === "larger") {
        await page.addStyleTag({
          content: '.calendar-tooltip [role="tooltip"] { font-size:14px; line-height:1.8; }',
        });
      }
      await page.evaluate(() => {
        const shell = document.createElement("div");
        shell.id = "scrolling-shell";
        shell.style.cssText = "position:fixed;inset:0;overflow:auto;transform:translateZ(0)";
        const spacer = document.createElement("div");
        spacer.style.height = "900px";
        document.body.append(shell);
        const element6 = document.querySelector("#root");
        if (element6 === null) {
          throw new Error('Missing browser fixture value: document.querySelector("#root")');
        }
        shell.append(spacer, element6);
        const element7 = document.querySelector(".ts-chart");
        if (element7 === null) {
          throw new Error('Missing browser fixture value: document.querySelector(".ts-chart")');
        }
        shell.scrollTop = element7.getBoundingClientRect().top - 20;
      });
      const surface = page.getByRole("img", { name: /^Daily usage chart:/u });
      await expect
        .poll(async () => Math.abs(requireFixtureValue(await surface.boundingBox()).y - 20))
        .toBeLessThanOrEqual(1);
      await surface.focus();
      await page.keyboard.press("Home");
      await runInOrder(Array.from({ length: 14 }), async () => {
        await waitFrames(page, 1);
        await page.keyboard.press("ArrowRight");
      });
      const native = page.locator(".calendar-tooltip");
      const card = native.locator('[role="tooltip"]');
      await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
      await expect(surface).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(native).toHaveAttribute("data-sticky", "true");
      await expect(native).toHaveAttribute("data-ts-chart-tooltip-portal", portalMode);
      const trace: unknown[] = [];
      await repeatUntil(70, async () => {
        if (await card.evaluate((element) => element === document.activeElement)) {
          return true;
        }
        await page.keyboard.press("Tab");
        trace.push(
          await page.evaluate(() => ({
            focus: document.activeElement?.tagName,
            hidden: document.querySelector(".calendar-tooltip")?.hasAttribute("hidden"),
            text: document.activeElement?.textContent?.slice(0, 140),
          })),
        );
        return false;
      });
      await jsonEvidence(info, "keyboard-entry.json", trace);
      await expect(card).toBeFocused();
      await expect(native).toBeVisible();
      const detail = card.getByLabel("Tokens by model").locator("li");
      await expect(detail).toHaveCount(10);
      await expect(detail.locator("span.tabular-nums")).toHaveText(
        Array.from({ length: 10 }, () => "300"),
      );
      await expect(card.locator("dd").first()).toHaveAttribute("title", "3,000 tokens");
      const scroll: number[] = [];
      await repeatUntil(32, async () => {
        const before = await card.evaluate((element) => ({
          remaining: element.scrollHeight - element.clientHeight - element.scrollTop,
          top: element.scrollTop,
        }));
        if (before.remaining <= 1) {
          return true;
        }
        await page.keyboard.press("PageDown");
        await expect
          .poll(() => card.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(before.top);
        await expect
          .poll(() =>
            card.evaluate(async (element) => {
              const top = element.scrollTop;
              const first = Promise.withResolvers<number>();
              requestAnimationFrame(first.resolve);
              await first.promise;
              const second = Promise.withResolvers<number>();
              requestAnimationFrame(second.resolve);
              await second.promise;
              return element.scrollTop === top;
            }),
          )
          .toBe(true);
        scroll.push(await card.evaluate((element) => element.scrollTop));
        return false;
      });
      expect(scroll.length).toBeGreaterThan(0);
      await expect
        .poll(() =>
          card.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(1);
      await jsonEvidence(info, "keyboard-scroll.json", scroll);
      await expect(detail.last()).toHaveText("Unknown model300");
      await expect(detail.last()).toBeInViewport({ ratio: 1 });
      await expect(detail.last().locator("span.tabular-nums")).toBeInViewport({ ratio: 1 });
      await expect(native).toHaveAttribute("data-sticky", "true");
      await expect(surface).toBeInViewport({ ratio: 1 });
      const bounds = requireFixtureValue(await card.boundingBox());
      expect(bounds.y).toBeGreaterThanOrEqual(8);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(352);
      await page.screenshot({ path: info.outputPath("keyboard-final-row.png") });
      await page.keyboard.press("Escape");
      await expect(native).toBeHidden();
      await expect(surface).toBeFocused();
      await page.keyboard.press("Home");
      await runInOrder(Array.from({ length: 14 }), async () => {
        await waitFrames(page, 1);
        await page.keyboard.press("ArrowRight");
      });
      await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
      await waitFrames(page, 1);
      await page.keyboard.press("ArrowLeft");
      await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-15");
      await page.keyboard.press("ArrowRight");
      await expect(card.locator("time")).toHaveAttribute("datetime", "2026-09-16");
      await page.keyboard.press("Space");
      await expect(native).toHaveAttribute("data-sticky", "true");
      await page.keyboard.press("Escape");
      await expect(native).toBeHidden();
      await expect(surface).toBeFocused();
    });
  }
  test(`transient hover preserves external focus ${portalMode}`, async ({ page }) => {
    if (portalMode === "fallback") {
      await page.addInitScript(() => {
        Object.defineProperty(HTMLElement.prototype, "showPopover", { value: undefined });
      });
    }
    await page.goto("/calendar.html?state=model-totals");
    await chart(page);
    const metric = page.getByRole("button", { exact: true, name: "Tokens" });
    await metric.focus();
    await page.locator(".ts-chart__bar :is(rect,path)").last().hover();
    const native = page.locator(".calendar-tooltip");
    await expect(native).toBeVisible();
    await expect(native).toHaveAttribute("data-sticky", "false");
    await expect(metric).toBeFocused();
    await expect(native.locator("time")).toHaveAttribute("datetime", "2026-09-16");
  });
}
