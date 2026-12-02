import { test, expect, capture, results } from "./fixture";
import { RESET, measure } from "./ui-measures";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const cases = [
  ...[390, 760, 1440].flatMap((width) =>
    ["light", "dark"].map((theme) => ({
      name: `${width}-${theme}`,
      theme,
      viewport: width,
      width,
      zoom: 1,
    })),
  ),
  { name: "narrow-in-wide", theme: "light", viewport: 1440, width: 390, zoom: 1 },
  { name: "zoom-200", theme: "light", viewport: 760, width: 760, zoom: 2 },
  ...["light", "dark"].map((theme) => ({
    name: `390-${theme}-coarse`,
    theme,
    viewport: 390,
    width: 390,
    zoom: 1,
  })),
  { name: "320-custom-coarse", theme: "custom", viewport: 320, width: 320, zoom: 1 },
];
for (const { width, theme, viewport, zoom, name } of cases) {
  test.describe(`header ${name}`, () => {
    test.use({ hasTouch: name.endsWith("coarse") });
    test(`host reset lists and header ${name}`, async ({ page, pageErrors }, info) => {
      await page.setViewportSize({ height: 1000, width: viewport });
      const path = `reports/${"directory-segment/".repeat(8)}actual-document-name.md`;
      const query = new URLSearchParams({ document: "lists", path, theme, width: String(width) });
      await page.goto(`/tests/presentation-preview.html?${query}`);
      const reader = page.getByRole("region", { exact: true, name: "Markdown Reader" });
      await reader.getByRole("heading", { name: "Visible list markers" }).waitFor();
      await page.addStyleTag({ content: RESET });
      await page.evaluate(() => {
        const outside = document.createElement("ul");
        outside.id = "outside-list";
        outside.innerHTML = "<li>Outside marker sentinel</li>";
        outside.style.display = "none";
        document.body.append(outside);
      });
      if (zoom !== 1) {
        await page.evaluate((z) => {
          document.documentElement.style.zoom = String(z);
        }, zoom);
      }
      const measured = await reader.evaluate(measure);
      // Save the measurements even if an assertion fails.
      await results(info, { case: name, computed: measured, hostReset: RESET, zoom });
      for (const item of measured.lists) {
        let expected;
        if (item.tag === "OL") {
          expected = "decimal" as const;
        } else if (item.nested) {
          expected = "circle" as const;
        } else {
          expected = "disc" as const;
        }
        expect(item.type).toBe(expected);
        expect(item.indent).toBeGreaterThanOrEqual(24);
        for (const li of item.items) {
          expect(li.display).toBe("list-item");
          expect(li.type).toBe(li.task ? "none" : expected);
          if (li.task) {
            expect(li.disabled).toBe(true);
          }
        }
      }
      expect(measured.lists.some((x) => x.start === 7)).toBe(true);
      expect(measured.lists.some((x) => x.start === 12)).toBe(true);
      expect(measured.lists.some((x) => x.footnote && x.type === "decimal")).toBe(true);
      expect(measured.outsideType).toBe("none");
      expect(measured.scrollWidth).toBe(measured.width);
      expect(measured.documentWidth).toBeLessThanOrEqual(viewport);
      expect(measured.fullPath).toBe(path);
      expect(measured.title).toBe(path);
      expect(measured.filename).toBe("actual-document-name.md");
      expect(
        Number(
          requireFixtureValue(measured.filenameSize).match(
            /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
          )?.[0],
        ),
      ).toBeGreaterThan(
        Number(
          requireFixtureValue(measured.directorySize).match(
            /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
          )?.[0],
        ),
      );
      expect(measured.buttons.map((b) => b.name)).toEqual(["Preview", "Raw", "Outline", "Refresh"]);
      expect(measured.outlineBackground).not.toBeNull();
      expect(measured.outlineBackground).not.toBe("rgba(0, 0, 0, 0)");
      const compactHeight = name.endsWith("coarse") ? 108 : 100;
      const maxToolbarHeight = measured.width <= 600 ? compactHeight : 64;
      expect(measured.toolbar.height).toBeLessThanOrEqual(maxToolbarHeight * zoom);
      expect(measured.identity).not.toBeNull();
      expect(measured.actions).not.toBeNull();
      if (measured.width <= 600) {
        expect(requireFixtureValue(measured.identity).bottom).toBeLessThanOrEqual(measured.view.y);
      } else {
        expect(
          Math.abs(
            requireFixtureValue(measured.identity).y +
              requireFixtureValue(measured.identity).height / 2 -
              measured.view.y -
              measured.view.height / 2,
          ),
        ).toBeLessThan(2);
      }
      expect(
        requireFixtureValue(measured.actions).x - measured.view.right >= 16 ||
          requireFixtureValue(measured.actions).y >= measured.view.bottom,
      ).toBe(true);
      for (const b of measured.buttons) {
        expect(b.height).toBeGreaterThanOrEqual(28 * zoom);
        expect(b.x).toBeGreaterThanOrEqual(measured.toolbar.x);
        expect(b.right).toBeLessThanOrEqual(measured.toolbar.right + 1);
      }
      const preview = reader.getByRole("button", { exact: true, name: "Preview" });
      await preview.focus();
      const tooltip = reader.getByRole("tooltip");
      await expect(tooltip).toHaveText("Preview");
      let tipBox = await tooltip.boundingBox();
      expect(tipBox).not.toBeNull();
      expect(requireFixtureValue(tipBox).x).toBeGreaterThanOrEqual(0);
      expect(requireFixtureValue(tipBox).x + requireFixtureValue(tipBox).width).toBeLessThanOrEqual(
        viewport,
      );
      await page.keyboard.press("Tab");
      expect(
        await reader
          .getByRole("button", { exact: true, name: "Raw" })
          .evaluate((e) => e === document.activeElement && e.matches(":focus-visible")),
      ).toBe(true);
      await expect(tooltip).toHaveText("Raw");
      await page.keyboard.press("Space");
      expect(await reader.getByLabel("Raw Markdown").textContent()).toBe(
        await page.evaluate("presentationFixture.text"),
      );
      expect(
        await page.evaluate(
          "presentationFixture.inspection.rpcCalls.filter(c => c.method === 'read_document').length",
        ),
      ).toBe(1);
      await page.keyboard.press("Tab");
      expect(
        await reader
          .getByRole("button", { exact: true, name: "Refresh" })
          .evaluate((e) => e === document.activeElement),
      ).toBe(true);
      await preview.click();
      await page.mouse.move(0, 999);
      const icons = reader.locator(".mr-toolbar [data-icon]");
      await expect(icons).toHaveCount(4);
      await Array.fromAsync(await icons.all(), async (icon) => {
        await expect(icon).toHaveAttribute("aria-hidden", "true");
        expect(
          await icon.evaluate((e) => {
            const mask = getComputedStyle(e, "::before").maskImage;
            return !!mask && mask !== "none";
          }),
        ).toBe(true);
      });
      const raw = reader.getByRole("button", { exact: true, name: "Raw" });
      const outline = reader.getByRole("button", { exact: true, name: "Outline" });
      const refresh = reader.getByRole("button", { exact: true, name: "Refresh" });
      await Array.fromAsync([preview, raw, outline, refresh], async (action) => {
        const box = await action.boundingBox();
        expect(box).not.toBeNull();
        const target = name.endsWith("coarse") ? 36 : 28;
        expect(requireFixtureValue(box).width).toBe(target * zoom);
        expect(requireFixtureValue(box).height).toBe(target * zoom);
        await expect(action).toHaveText("");
      });
      await preview.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      expect(
        await outline.evaluate((e) => e === document.activeElement && e.matches(":focus-visible")),
      ).toBe(true);
      await expect(tooltip).toHaveText("Outline");
      await expect(outline).toHaveAttribute(
        "aria-describedby",
        requireFixtureValue(await tooltip.getAttribute("id")),
      );
      await page.keyboard.press("Escape");
      await expect(tooltip).toHaveCount(0);
      await page.keyboard.press("Space");
      await expect(outline).toHaveAttribute("aria-pressed", "false");
      await page.keyboard.press("Space");
      await expect(outline).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Tab");
      await expect(tooltip).toHaveText("Refresh");
      await page.keyboard.press("Enter");
      await expect
        .poll(() =>
          page.evaluate(
            "presentationFixture.inspection.rpcCalls.filter(c => c.method === 'read_document').length",
          ),
        )
        .toBe(2);
      await preview.focus();
      await page.keyboard.press("Escape");
      await expect(tooltip).toHaveCount(0);
      await outline.hover();
      await expect(tooltip).toHaveText("Outline");
      tipBox = await tooltip.boundingBox();
      expect(tipBox).not.toBeNull();
      expect(requireFixtureValue(tipBox).x).toBeGreaterThanOrEqual(0);
      expect(requireFixtureValue(tipBox).x + requireFixtureValue(tipBox).width).toBeLessThanOrEqual(
        viewport,
      );
      await tooltip.hover();
      await expect(tooltip).toBeVisible();
      await page.mouse.move(0, 999);
      await expect(tooltip).toHaveCount(0);
      await Array.fromAsync([outline, refresh], async (action) => {
        await action.hover();
        await expect(tooltip).toBeVisible();
        await expect(preview).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(tooltip).toHaveCount(0);
        await expect(action).not.toHaveAttribute("aria-describedby");
        await expect(preview).toBeFocused();
        await page.mouse.move(0, 999);
      });
      const screenshot = await capture(page, info, name);
      await results(info, {
        capture: screenshot.path,
        case: name,
        computed: measured,
        focusOrder: true,
        hostReset: RESET,
        pageErrors,
        rawExact: true,
        sha256: screenshot.sha256,
        zoom,
      });
    });
  });
}
