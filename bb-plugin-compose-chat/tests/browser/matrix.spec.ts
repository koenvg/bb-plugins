import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { validateScreenshot } from "../browser-evidence.js";

interface CheckResult {
  theme: string;
  mode: string;
  viewport: number[];
  coarsePointer: boolean;
  reducedMotion: boolean;
  checks: number;
  passed: string[];
}

declare global {
  interface Window {
    fixture: {
      ready: boolean;
      originalInput: HTMLTextAreaElement;
      setSpeedEffect: (effect: string, motion?: boolean) => void;
      check: () => Promise<CheckResult>;
    };
  }
}

// Keep the complete Python matrix, including both split-send regression cases.
const cases = [
  {
    height: 1046,
    layout: "expanded",
    name: "hero-dark",
    screenshot: "hero-repro.png",
    theme: "dark",
    width: 1504,
  },
  {
    height: 1046,
    layout: "expanded",
    name: "desktop-dark",
    screenshot: "desktop.png",
    theme: "dark",
    width: 1440,
  },
  {
    height: 1046,
    layout: "expanded",
    name: "desktop-light",
    screenshot: "desktop-light.png",
    theme: "light",
    width: 1440,
  },
  {
    height: 990,
    layout: "expanded",
    name: "user-width",
    screenshot: "user-1615.png",
    theme: "dark",
    width: 1615,
  },
  {
    height: 844,
    layout: "expanded",
    name: "mobile-dark",
    screenshot: "mobile.png",
    theme: "dark",
    touch: true,
    width: 390,
  },
  {
    height: 844,
    layout: "expanded",
    name: "mobile-light",
    screenshot: "mobile-light.png",
    theme: "light",
    touch: true,
    width: 390,
  },
  { height: 1046, layout: "expanded", name: "custom-tokens", theme: "custom", width: 1440 },
  { height: 1046, layout: "compact", name: "compact-dark", theme: "dark", width: 1440 },
  { height: 844, layout: "compact", name: "compact-touch", theme: "dark", touch: true, width: 390 },
  { height: 1046, layout: "new", name: "new-thread", theme: "light", width: 1440 },
  { height: 844, layout: "new", name: "new-thread-touch", theme: "light", touch: true, width: 390 },
  {
    disabled: true,
    height: 1046,
    layout: "expanded",
    name: "disabled-action",
    theme: "dark",
    width: 1440,
  },
  {
    height: 844,
    layout: "expanded",
    name: "reduced-motion",
    reduced: true,
    theme: "dark",
    touch: true,
    width: 390,
  },
  {
    height: 844,
    layout: "expanded",
    long: true,
    name: "long-draft",
    theme: "dark",
    touch: true,
    width: 390,
  },
  {
    height: 1046,
    layout: "expanded",
    name: "split-send-empty",
    split: "empty",
    theme: "dark",
    touch: true,
    width: 1440,
  },
  {
    height: 1046,
    layout: "expanded",
    name: "split-send-draft",
    split: "draft",
    theme: "dark",
    touch: true,
    width: 1440,
  },
  {
    height: 1046,
    layout: "expanded",
    name: "wrapped-expanded",
    theme: "light",
    width: 1440,
    wrapped: true,
  },
  {
    height: 1046,
    layout: "new",
    name: "wrapped-new-thread",
    theme: "light",
    width: 1440,
    wrapped: true,
  },
] satisfies {
  name: string;
  width: number;
  height: number;
  theme: string;
  layout: string;
  touch?: boolean;
  reduced?: boolean;
  disabled?: boolean;
  long?: boolean;
  split?: string;
  wrapped?: boolean;
  screenshot?: string;
}[];

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

for (const entry of cases) {
  test.describe(entry.name, () => {
    test.use({
      hasTouch: entry.touch ?? false,
      isMobile: entry.touch ?? false,
      reducedMotion: entry.reduced ? "reduce" : "no-preference",
      viewport: { height: entry.height, width: entry.width },
    });

    test("native controls and scoped CSS", async ({ page, request }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const params = new URLSearchParams({ layout: entry.layout, theme: entry.theme });
      if (entry.disabled) {
        params.set("disabled", "1");
      }
      if (entry.long) {
        params.set("long", "1");
      }
      if (entry.split) {
        params.set("split", entry.split);
      }
      if (entry.wrapped) {
        params.set("wrapped", "1");
      }
      const response = await page.goto(`/tests/preview.html?${params}`);
      expect(response?.ok()).toBe(true);
      await expect(page).toHaveTitle("Compose Chat fixture");
      await page.waitForFunction(() => window.fixture?.ready);

      // All original DOM, CSS, contrast, submit, disable/re-enable and motion checks stay intact.
      const result = await page.evaluate(() => window.fixture.check());
      expect(result.theme).toBe(entry.theme);
      expect(result.mode).toBe(entry.layout);
      expect(result.viewport).toEqual([entry.width, entry.height]);
      expect(result.coarsePointer).toBe(entry.touch ?? false);
      expect(result.reducedMotion).toBe(entry.reduced ?? false);
      expect(result.checks).toBe(result.passed.length);
      expect(result.checks).toBeGreaterThan(0);

      // Use a real browser key event, not focus() on the expected next control.
      await page.locator('textarea[aria-label="Message"]').focus();
      await page.keyboard.press("Tab");
      const actions = page.getByRole("button", { exact: true, name: "Prompt actions" });
      await expect(actions).toBeFocused();
      expect(await actions.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
      expect(
        await actions.evaluate((element) =>
          Number(
            getComputedStyle(element).outlineWidth.match(
              /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
            )?.[0],
          ),
        ),
      ).toBeGreaterThanOrEqual(2);
      result.passed.push("actual Tab navigation preserves native order and visible focus");
      result.checks += 1;
      expect(errors).toEqual([]);

      await testInfo.attach("browser-checks", {
        body: JSON.stringify({ name: entry.name, ...result }, null, 2),
        contentType: "application/json",
      });

      if (entry.screenshot) {
        await page.evaluate(() => {
          scrollTo(0, 0);
          const element2 = document.querySelector(".thread");
          if (element2 === null) {
            throw new Error('Missing browser fixture value: document.querySelector(".thread")');
          }
          element2.scrollTop = 0;
          (document.activeElement as HTMLElement).blur();
        });
        // Match the old capture settling interval after blur and scroll.
        await page.waitForTimeout(200);
        const png = await page.screenshot({
          fullPage: false,
          path: testInfo.outputPath(entry.screenshot),
        });
        const scale = await page.evaluate(() => devicePixelRatio);
        const pixels = validateScreenshot(png, entry.width, entry.height, scale);
        await testInfo.attach(entry.screenshot, { body: png, contentType: "image/png" });

        const sources: Record<string, string> = {};
        await Array.fromAsync(
          [
            "dist/app.js",
            "dist/app.css",
            "tests/preview.html",
            "tests/browser-checks.js",
            "tests/fixture-shine.svg",
          ],
          async (path) => {
            const asset = await request.get(`/${path}`);
            expect(asset.ok()).toBe(true);
            sources[path] = hash(await asset.body());
          },
        );
        await Array.fromAsync(
          [
            "tests/browser/matrix.spec.ts",
            "tests/browser-evidence.ts",
            "tests/preview-server.ts",
            "playwright.config.ts",
          ],
          async (path) => {
            sources[path] = hash(await readFile(new URL(`../../${path}`, import.meta.url)));
          },
        );
        const provenance = testInfo.outputPath(`${entry.screenshot}.provenance.json`);
        await writeFile(
          provenance,
          JSON.stringify(
            {
              capture: {
                file: entry.screenshot,
                method: "playwright-page",
                pixelScale: scale,
                pixels,
                sha256: hash(png),
              },
              case: entry.name,
              sources,
              synthetic: true,
              viewport: [entry.width, entry.height],
            },
            null,
            2,
          ),
        );
        await testInfo.attach("screenshot-provenance", {
          contentType: "application/json",
          path: provenance,
        });
      }
    });
  });
}
