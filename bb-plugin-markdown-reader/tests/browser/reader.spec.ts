import { test, expect, sourceText, capture, results } from "./fixture";

for (const [width, theme] of [
  [760, "light"],
  [390, "dark"],
  [1440, "custom"],
] as const) {
  test(`reader ${width}-${theme}`, async ({ page, pageErrors }, info) => {
    const source = await sourceText("report");
    await page.setViewportSize({ height: 1000, width: Math.max(width, 1100) });
    await page.goto(`/?width=${width}&theme=${theme}`);
    await page.getByRole("heading", { name: "Reading a workspace document" }).waitFor();
    const geometry = await page.locator(".markdown-reader").evaluate((e) => {
      const prose = e.querySelector<HTMLElement>(".mr-prose");
      if (prose == null) {
        throw new Error('Missing browser fixture value: e.querySelector<HTMLElement>(".mr-prose")');
      }
      const element = e.querySelector<HTMLElement>(".mr-toolbar");
      if (element == null) {
        throw new Error(
          'Missing browser fixture value: e.querySelector<HTMLElement>(".mr-toolbar")',
        );
      }
      const ps = getComputedStyle(prose);
      const toolbar = element;
      const element2 = e.querySelector(".mr-content");
      if (element2 == null) {
        throw new Error('Missing browser fixture value: e.querySelector(".mr-content")');
      }
      return {
        buttonsInside: Array.from(toolbar.querySelectorAll("button")).every((b) => {
          const r = b.getBoundingClientRect();
          const t = toolbar.getBoundingClientRect();
          return r.left >= t.left && r.right <= t.right && r.top >= t.top && r.bottom <= t.bottom;
        }),
        contentPadding: getComputedStyle(element2).padding,
        fontSize: ps.fontSize,
        lineHeight: ps.lineHeight,
        proseWidth: prose.clientWidth,
        scrollWidth: e.scrollWidth,
        toolbarHeight: toolbar.clientHeight,
        width: e.clientWidth,
      };
    });
    expect(geometry.width).toBe(width);
    expect(geometry.scrollWidth).toBe(width);
    expect(geometry.proseWidth).toBeLessThanOrEqual(720);
    expect(geometry.buttonsInside).toBe(true);
    expect(geometry.fontSize).toBe(width === 390 ? "15px" : "16px");
    await expect(page.locator(".mr-prose a[href], .mr-prose img")).toHaveCount(0);
    expect(
      await page
        .locator(".mr-prose pre")
        .last()
        .evaluate((e) => e.scrollWidth > e.clientWidth),
    ).toBe(true);
    if (width === 390) {
      expect(
        await page
          .locator(".mr-table-scroll")
          .last()
          .evaluate((e) => e.scrollWidth > e.clientWidth),
      ).toBe(true);
    }
    const screenshot = await capture(page, info, `reader-${width}-${theme}`);
    await page.getByRole("button", { exact: true, name: "Raw" }).focus();
    await page.keyboard.press("Enter");
    const raw = page.getByLabel("Raw Markdown", { exact: true });
    expect(await raw.textContent()).toBe(source);
    const beforeColor = await raw.evaluate((e) => getComputedStyle(e).color);
    await page.evaluate("document.documentElement.dataset.theme = 'custom'");
    expect(await raw.textContent()).toBe(source);
    const afterColor = await raw.evaluate((e) => getComputedStyle(e).color);
    if (theme !== "custom") {
      expect(afterColor).not.toBe(beforeColor);
    }
    expect(
      await page.locator(".fixture-outside h2").evaluate((e) => getComputedStyle(e).fontSize),
    ).toBe("13px");
    expect(
      await page.locator(".fixture-outside p").evaluate((e) => getComputedStyle(e).marginTop),
    ).toBe("0px");
    await page.getByRole("button", { exact: true, name: "Preview" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Reading a workspace document" })).toBeVisible();
    expect(
      await page
        .getByRole("button", { exact: true, name: "Preview" })
        .evaluate((e) => e.matches(":focus-visible")),
    ).toBe(true);
    await page.locator(".markdown-reader").evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await expect(page.getByRole("button", { name: "Open in BB preview" })).toHaveCount(0);
    await results(info, {
      browserErrors: pageErrors,
      geometry,
      keyboard: true,
      localOverflow: true,
      rawExact: true,
      readyOriginalAbsent: true,
      screenshot,
      theme,
    });
  });
}
