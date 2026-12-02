import { expect, test } from "@playwright/test";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const cases = [
  ...["dark", "light", "custom"].flatMap((theme) =>
    ["expanded", "compact", "new"].map((layout) => ({ layout, mobile: false, theme })),
  ),
  ...["expanded", "compact", "new"].map((layout) => ({ layout, mobile: true, theme: "dark" })),
];
for (const { theme, layout, mobile } of cases) {
  test.describe(`speed border ${theme} ${layout} ${mobile ? "mobile" : "desktop"}`, () => {
    test.use({
      hasTouch: mobile,
      isMobile: mobile,
      viewport: mobile ? { height: 844, width: 390 } : { height: 1046, width: 1440 },
    });
    test("tracks tiers and settings without changing the native composer", async ({ page }) => {
      await page.goto(`/tests/preview.html?theme=${theme}&layout=${layout}`);
      await page.waitForFunction(() => window.fixture?.ready);
      const composer = page.locator("[data-app-composer]");
      const frame = composer.locator(
        layout === "expanded" ? "[data-follow-up-composer]" : "form[data-promptbox]",
      );
      const field = composer.getByRole("textbox", { name: "Message" });
      const title = composer.locator('button[aria-label^="Provider, model and reasoning"] [title]');
      await field.fill("Keep my speed-mode draft");
      const native = await frame.evaluate((el) => ({
        background: getComputedStyle(el).backgroundImage,
        html: el.innerHTML,
        rect: JSON.stringify(el.getBoundingClientRect()),
      }));
      await composer.evaluate((el) => {
        const span = document.createElement("span");
        span.title = "Codex (Ultrafast mode)";
        el.append(span);
      });
      await expect(page.locator(".compose-speed-layer")).toHaveCount(0);
      await Array.fromAsync(["Fast", "Ultrafast"], async (tier) => {
        await title.evaluate(
          (el, selectedTier) => el.setAttribute("title", `Codex (${selectedTier} mode)`),
          tier,
        );
        const layer = page.locator(`.compose-speed-layer[data-speed="${tier}"]`);
        await expect(layer).toHaveCount(1);
        await expect(layer).toHaveAttribute("data-effect", "Glow");
        let expectedColor;
        if (theme === "light") {
          if (tier === "Fast") {
            expectedColor = "#7fc9df" as const;
          } else {
            expectedColor = "#96d3e5" as const;
          }
        } else if (tier === "Fast") {
          expectedColor = "#c8a260" as const;
        } else {
          expectedColor = "#e4ba6d" as const;
        }
        expect(
          await layer
            .locator(".compose-speed-frame")
            .evaluate((el) =>
              getComputedStyle(el).getPropertyValue("--compose-speed-color").trim(),
            ),
        ).toBe(expectedColor);
        expect(
          await layer
            .locator(".border-glow-card")
            .evaluate((el) => getComputedStyle(el).backgroundColor),
        ).toBe("rgba(0, 0, 0, 0)");
        expect(
          await layer
            .locator(".border-glow-inner")
            .evaluate((el) => getComputedStyle(el).backgroundColor),
        ).toBe("rgba(0, 0, 0, 0)");
        expect(
          await layer
            .locator(".border-glow-card")
            .evaluate((el) => getComputedStyle(el, "::before").maskComposite),
        ).toContain("exclude");
        const dimensions = await layer.locator(".compose-speed-frame").boundingBox();
        const bounds = await frame.boundingBox();
        expect(requireFixtureValue(dimensions).x).toBeCloseTo(requireFixtureValue(bounds).x, 1);
        expect(requireFixtureValue(dimensions).y).toBeCloseTo(requireFixtureValue(bounds).y, 1);
        expect(requireFixtureValue(dimensions).width).toBeCloseTo(
          requireFixtureValue(bounds).width,
          1,
        );
        if (layout !== "new") {
          expect(requireFixtureValue(dimensions).height).toBeCloseTo(
            requireFixtureValue(bounds).height,
            1,
          );
        }
        const corner = await layer.locator(".border-glow-card").evaluate((el) =>
          Number(
            getComputedStyle(el)
              .getPropertyValue("--cursor-angle")
              .match(/^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u)?.[0],
          ),
        );
        if (tier === "Ultrafast") {
          expect(corner).toBeCloseTo(
            (Math.atan2(
              requireFixtureValue(dimensions).width,
              requireFixtureValue(dimensions).height,
            ) *
              180) /
              Math.PI,
            2,
          );
          expect(
            await layer.locator(".edge-light").evaluate((el) => getComputedStyle(el).maskImage),
          ).toContain("repeating-conic-gradient");
        }
        expect(await frame.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe(
          native.background,
        );
        await expect(field).toHaveValue("Keep my speed-mode draft");
        expect(await field.evaluate((el) => el === window.fixture.originalInput)).toBe(true);
        expect(await frame.evaluate((el) => JSON.stringify(el.getBoundingClientRect()))).toBe(
          native.rect,
        );
        expect(await layer.locator("button, textarea, input, form").count()).toBe(0);
        const hit = await field.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
        });
        expect(hit).toBe(true);
      });
      await page.evaluate(() => window.fixture.setSpeedEffect("Off"));
      await expect(page.locator(".compose-speed-layer")).toHaveCount(0);
      await page.evaluate(() => window.fixture.setSpeedEffect("Glow"));
      await expect(page.locator(".compose-speed-layer")).toHaveCount(1);
      await title.evaluate((el) => el.setAttribute("title", "Codex"));
      await expect(page.locator(".compose-speed-layer")).toHaveCount(0);
      await page.getByRole("button", { name: "Disable style" }).click();
      await expect(page.locator(".compose-speed-layer")).toHaveCount(0);
      await expect(field).toHaveValue("Keep my speed-mode draft");
    });
  });
}

test("Electric motion stays bounded, stops on switch, hide and reduced motion", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = { deleted: 0, draws: 0 };
    (window as unknown as { speedProbe: typeof state }).speedProbe = state;
    const draw = WebGL2RenderingContext.prototype.drawArrays;
    const del = WebGL2RenderingContext.prototype.deleteProgram;
    WebGL2RenderingContext.prototype.drawArrays = function drawArrays(...args) {
      state.draws += 1;
      return draw.apply(this, args);
    };
    WebGL2RenderingContext.prototype.deleteProgram = function deleteProgram(...args) {
      state.deleted += 1;
      return del.apply(this, args);
    };
  });
  await page.goto("/tests/preview.html");
  await page.waitForFunction(() => window.fixture?.ready);
  await page
    .locator('button[aria-label^="Provider, model and reasoning"] [title]')
    .evaluate((el) => el.setAttribute("title", "Codex (Ultrafast mode)"));
  await page.evaluate(() => window.fixture.setSpeedEffect("Electric", true));
  await expect(page.locator(".compose-speed-layer canvas")).toHaveCount(1);
  const probe = () =>
    page.evaluate(
      () => (window as unknown as { speedProbe: { draws: number; deleted: number } }).speedProbe,
    );
  await expect
    .poll(async () => {
      const result = await probe();
      return result.draws;
    })
    .toBeGreaterThan(0);
  const pixels = await page
    .locator(".compose-speed-layer canvas")
    .evaluate((el) => (el as HTMLCanvasElement).width * (el as HTMLCanvasElement).height);
  expect(pixels).toBeLessThanOrEqual(200_000);
  const frame = page.locator("[data-follow-up-composer]");
  await frame.evaluate((el) => ((el as HTMLElement).style.opacity = "0"));
  await expect(page.locator(".compose-speed-layer")).toBeHidden();
  await page.waitForTimeout(150);
  const result2 = await probe();
  const transparent = result2.draws;
  await page.waitForTimeout(200);
  const result3 = await probe();
  expect(result3.draws).toBe(transparent);
  await frame.evaluate((el) => ((el as HTMLElement).style.opacity = "1"));
  await expect(page.locator(".compose-speed-layer")).toBeVisible();
  await expect
    .poll(async () => {
      const result4 = await probe();
      return result4.draws;
    })
    .toBeGreaterThan(transparent);
  const result5 = await probe();
  const before = result5.draws;
  await page.waitForTimeout(1000);
  const result6 = await probe();
  expect(result6.draws - before).toBeLessThanOrEqual(17);
  await page.evaluate(() => window.fixture.setSpeedEffect("Electric", false));
  await page.waitForTimeout(150);
  const result7 = await probe();
  const paused = result7.draws;
  await page.waitForTimeout(200);
  const result8 = await probe();
  expect(result8.draws).toBe(paused);
  await page.evaluate(() => window.fixture.setSpeedEffect("Electric", true));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(150);
  const result9 = await probe();
  const reduced = result9.draws;
  await page.waitForTimeout(200);
  const result10 = await probe();
  expect(result10.draws).toBe(reduced);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(150);
  const result11 = await probe();
  const hidden = result11.draws;
  await page.waitForTimeout(200);
  const result12 = await probe();
  expect(result12.draws).toBe(hidden);
  await page.evaluate(() => {
    delete (document as unknown as { visibilityState?: string }).visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
    window.fixture.setSpeedEffect("Glow");
  });
  await expect(page.locator(".compose-speed-layer canvas")).toHaveCount(0);
  const result13 = await probe();
  expect(result13.deleted).toBeGreaterThan(0);
  const result14 = await probe();
  const stopped = result14.draws;
  await page.waitForTimeout(200);
  const result15 = await probe();
  expect(result15.draws).toBe(stopped);
});

test("Electric backing pixels never exceed the hard cap across frame sizes", async ({ page }) => {
  await page.goto("/tests/preview.html");
  await page.waitForFunction(() => window.fixture?.ready);
  await page
    .locator('button[aria-label^="Provider, model and reasoning"] [title]')
    .evaluate((el) => el.setAttribute("title", "Codex (Ultrafast mode)"));
  await page.evaluate(() => window.fixture.setSpeedEffect("Electric", false));
  const frame = page.locator("[data-follow-up-composer]");
  const sizes = [
    [700, 250],
    [1000, 200],
    [1600, 500],
    [391, 141],
    [3200, 900],
  ];
  await Array.fromAsync(sizes, async ([width, height]) => {
    await frame.evaluate(
      (el, [w, h]) => {
        (el as HTMLElement).style.width = `${w}px`;
        (el as HTMLElement).style.height = `${h}px`;
      },
      [width, height],
    );
    await expect
      .poll(async () => {
        const result16 = await page.locator(".compose-speed-frame").boundingBox();
        return result16?.width;
      })
      .toBe(width);
    await expect
      .poll(async () => {
        const result17 = await page.locator(".compose-speed-frame").boundingBox();
        return result17?.height;
      })
      .toBe(height);
    const canvas = page.locator(".compose-speed-layer canvas");
    await expect
      .poll(() =>
        Promise.try(() =>
          canvas.evaluate((el) =>
            Number(
              (el as HTMLCanvasElement).style.width.match(
                /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
              )?.[0],
            ),
          ),
        ),
      )
      .toBe(width + 64);
    expect(
      await canvas.evaluate(
        (el) => (el as HTMLCanvasElement).width * (el as HTMLCanvasElement).height,
      ),
    ).toBeLessThanOrEqual(200_000);
  });
});

for (const theme of ["dark", "light"]) {
  for (const tier of ["Fast", "Ultrafast"]) {
    test(`Glow follows the page pointer outside the composer in ${theme} ${tier}`, async ({
      page,
    }) => {
      await page.goto(`/tests/preview.html?theme=${theme}`);
      await page.waitForFunction(() => window.fixture?.ready);
      await page
        .locator('button[aria-label^="Provider, model and reasoning"] [title]')
        .evaluate(
          (el, selectedTier) => el.setAttribute("title", `Codex (${selectedTier} mode)`),
          tier,
        );
      const card = page.locator(".compose-speed-layer .border-glow-card");
      await expect(card).toHaveCount(1);
      const bounds = requireFixtureValue(await page.locator(".compose-speed-frame").boundingBox());
      const angle = () =>
        card.evaluate((el) =>
          Number(
            getComputedStyle(el)
              .getPropertyValue("--cursor-angle")
              .match(/^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u)?.[0],
          ),
        );
      await Array.fromAsync(
        [
          [25, 120],
          [900, 150],
        ],
        async ([x, y]) => {
          expect(y).toBeLessThan(bounds.y);
          await page.mouse.move(x, y);
          const expected =
            (Math.atan2(y - bounds.y - bounds.height / 2, x - bounds.x - bounds.width / 2) * 180) /
              Math.PI +
            90;
          await expect.poll(angle).toBeCloseTo(expected, 2);
          expect(
            await card.evaluate((el) => getComputedStyle(el).getPropertyValue("--edge-proximity")),
          ).toBe("100");
        },
      );
      const settled = await angle();
      await page.waitForTimeout(150);
      expect(await angle()).toBe(settled);
      await page.evaluate(() => document.dispatchEvent(new Event("pointerleave")));
      await expect
        .poll(angle)
        .toBeCloseTo(
          tier === "Ultrafast" ? (Math.atan2(bounds.width, bounds.height) * 180) / Math.PI : 45,
          2,
        );
      expect(
        await page
          .getByRole("textbox", { name: "Message" })
          .evaluate((el) => el === window.fixture.originalInput),
      ).toBe(true);
      await page.evaluate(() => window.fixture.setSpeedEffect("Off"));
      await expect(page.locator(".compose-speed-layer")).toHaveCount(0);
      await page.mouse.move(100, 200);
    });
  }
}
