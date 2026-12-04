import { test, expect, raster, capture, results } from "./fixture";
import type { Route } from "@playwright/test";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const png = raster(1200, 220, [96, 132, 152]);
for (const source of ["workspace", "host", "thread-storage"] as const) {
  for (const [width, theme] of [
    [1440, "light"],
    [760, "light"],
    [390, "dark"],
  ] as const) {
    test(`destinations ${source}-${width}-${theme}`, async ({ page, pageErrors }, info) => {
      await page.setViewportSize({ height: 850, width: Math.max(width, 1000) });
      const requests: { url: string; headers: Record<string, string> }[] = [];
      const imageRoute = async (route: Route) => {
        requests.push({ headers: route.request().headers(), url: route.request().url() });
        await route.fulfill(
          route.request().url().includes("escape_png")
            ? { body: "Confined fixture denial", status: 403 }
            : {
                body: png,
                contentType: "image/png",
                headers: { "access-control-allow-origin": "*" },
                status: 200,
              },
        );
      };
      await page.route("**/api/v1/plugins/markdown-reader/http/image?asset=*", imageRoute);
      await page.route("https://images.test/**", imageRoute);
      await page.clock.install();
      await page.goto(
        `/tests/destination-preview.html?source=${source}&width=${width}&theme=${theme}`,
      );
      await page.getByRole("link", { exact: true, name: "sibling" }).waitFor();
      const local = page.getByRole("img", { exact: true, name: "Local picture" });
      await local.scrollIntoViewIfNeeded();
      await page.waitForFunction(
        "[...document.images].find(e => e.alt === 'Local picture')?.naturalWidth === 1200",
      );
      expect(
        await local.evaluate((e) => {
          const ancestor = e.closest(".mr-prose");
          if (ancestor === null) {
            throw new Error('Missing browser fixture value: e.closest(".mr-prose")');
          }
          return e.clientWidth <= ancestor.clientWidth;
        }),
      ).toBe(true);
      await page.getByText("Confined symlink alt", { exact: false }).waitFor();
      const enlarge = page.getByRole("button", {
        exact: true,
        name: "Enlarge image: Local picture",
      });
      await expect(enlarge).toBeEnabled();
      await expect(page.locator("a button, button a")).toHaveCount(0);
      await expect(
        page.getByRole("link", { exact: true, name: "Open linked destination: Local picture" }),
      ).toBeVisible();
      const approvedSrc = await local.getAttribute("src");
      await enlarge.focus();
      await page.keyboard.press("Space");
      const viewer = page.getByRole("dialog", {
        exact: true,
        name: "Image preview: Local picture",
      });
      await expect(viewer).toBeVisible();
      await expect(viewer.getByRole("img")).toHaveAttribute(
        "src",
        requireFixtureValue(approvedSrc),
      );
      await expect(viewer.getByRole("img")).toHaveAttribute("referrerpolicy", "no-referrer");
      const close = viewer.getByRole("button", { name: "Close image preview" });
      await expect(close).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(close).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(close).toBeFocused();
      const imageBounds = await viewer.getByRole("img").boundingBox();
      expect(requireFixtureValue(imageBounds).width).toBeLessThanOrEqual(1200);
      expect(
        requireFixtureValue(imageBounds).height / requireFixtureValue(imageBounds).width,
      ).toBeCloseTo(220 / 1200, 2);
      await capture(page, info, `image-preview-${source}-${width}-${theme}`);
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await expect(enlarge).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(viewer).toBeVisible();
      await close.click();
      await expect(enlarge).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-fixture-resolutions", "1");
      expect(await page.evaluate("window.destinationFixture.inspection.navigateCalls.length")).toBe(
        0,
      );
      await expect(page.getByRole("img", { name: "Confined symlink alt" })).toHaveCount(0);
      await page.getByText("Rejected SVG alt", { exact: true }).waitFor();
      const imageRequests = requests.length;
      await page.clock.fastForward(120_000);
      await expect(local).toBeVisible();
      expect(await local.evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBe(1200);
      expect(requests).toHaveLength(imageRequests);
      await expect(page.getByRole("link", { exact: true, name: "script" })).toHaveCount(0);
      await expect(page.getByRole("link", { exact: true, name: "escape" })).toHaveCount(0);
      await Array.fromAsync(["sibling", "web"], async (name) => {
        await page.getByRole("link", { exact: true, name }).focus();
        await page.keyboard.press("Enter");
      });
      const calls = await page.evaluate<{ method: string; options: { target: object } }[]>(
        "window.destinationFixture.inspection.navigateCalls",
      );
      expect(calls[0].method).toBe("experimental_openFilePreview");
      const expected =
        source === "host"
          ? { hostId: "remote", kind: "host", path: "/notes/next.md" }
          : {
              kind: source,
              path: "reports/next.md",
              ...(source === "workspace" ? { environmentId: "env" } : { threadId: "thread" }),
            };
      expect(calls[0].options.target).toEqual(expected);
      expect(calls[1]).toEqual({ method: "openUrl", url: "https://example.com/guide" });
      await page.getByRole("link", { exact: true, name: "here" }).click();
      expect(
        await page
          .getByRole("heading", { exact: true, name: "Destinations" })
          .evaluate((e) => e === document.activeElement),
      ).toBe(true);
      await page.locator(".mr-prose sup a").click();
      expect(await page.evaluate("document.activeElement?.tagName")).toBe("LI");
      expect(await page.evaluate("location.hash")).toBe("");
      expect(await page.evaluate("window.destinationFixture.inspection.navigateCalls.length")).toBe(
        2,
      );
      await expect(page.locator("html")).toHaveAttribute("data-fixture-reads", "1");
      await page
        .getByRole("link", { exact: true, name: "Open linked destination: Local picture" })
        .click();
      expect(await page.evaluate("window.destinationFixture.inspection.navigateCalls.length")).toBe(
        3,
      );
      expect(await page.evaluate("window.destinationFixture.inspection.navigateCalls[2]")).toEqual(
        calls[0],
      );
      const oldSrc = await local.getAttribute("src");
      await page.getByRole("button", { exact: true, name: "Raw" }).click();
      expect(await page.getByLabel("Raw Markdown", { exact: true }).textContent()).toBe(
        await page.evaluate("window.destinationFixture.text"),
      );
      await page.getByRole("button", { exact: true, name: "Preview" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-fixture-resolutions", "1");
      await page.getByRole("button", { exact: true, name: "Refresh" }).click();
      await page.waitForFunction("document.documentElement.dataset.fixtureResolutions === '2'");
      await expect(local).not.toHaveAttribute("src", requireFixtureValue(oldSrc));
      await local.scrollIntoViewIfNeeded();
      await page.waitForFunction(
        "[...document.images].find(e => e.alt === 'Local picture')?.naturalWidth === 1200",
      );
      await page.getByRole("img", { exact: true, name: "Remote picture" }).scrollIntoViewIfNeeded();
      await page.waitForFunction(
        "[...document.images].find(e => e.alt === 'Remote picture')?.naturalWidth === 1200",
      );
      expect(requests.every((r) => !("referer" in r.headers))).toBe(true);
      expect(requests.some((r) => r.url === "https://images.test/picture.png")).toBe(true);
      expect(requests.some((r) => r.url.includes("outside") || r.url.includes("active.svg"))).toBe(
        false,
      );
      const screenshot = await capture(page, info, `${source}-${width}-${theme}`);
      await page
        .getByRole("button", { exact: true, name: "Enlarge image: Remote picture" })
        .click();
      const remoteViewer = page.getByRole("dialog", {
        exact: true,
        name: "Image preview: Remote picture",
      });
      await expect(remoteViewer.getByRole("img")).toHaveAttribute("crossorigin", "anonymous");
      await expect(remoteViewer.getByRole("img")).toHaveAttribute(
        "src",
        "https://images.test/picture.png",
      );
      await expect(page.locator("html")).toHaveAttribute("data-fixture-resolutions", "2");
      await page.evaluate("window.destinationFixture.unmount()");
      await expect(page.locator(".markdown-reader")).toHaveCount(0);
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await results(info, {
        errors: pageErrors,
        getDeniedFallback: true,
        imageSizing: true,
        localFragments: true,
        ordinaryRemoteRequest: true,
        rawExact: true,
        requests,
        sameHashRefresh: true,
        screenshot,
        source,
        sourceAwareOpening: true,
        theme,
        unmount: true,
        width,
      });
    });
  }
}
for (const [width, theme] of [
  [1440, "light"],
  [390, "dark"],
] as const) {
  test(`small and tall image previews scroll within ${width}px with reduced motion`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ height: 850, width });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/v1/plugins/markdown-reader/http/image?asset=*", (route) =>
      route.fulfill({
        body: raster(30, 15, [96, 132, 152]),
        contentType: "image/png",
      }),
    );
    await page.route("https://images.test/**", (route) =>
      route.fulfill({
        body: raster(1200, 2400, [96, 132, 152]),
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
      }),
    );
    await page.goto(`/tests/destination-preview.html?panel=viewport&width=${width}&theme=${theme}`);
    const small = page.getByRole("button", { exact: true, name: "Enlarge image: Local picture" });
    await expect(small).toBeEnabled();
    const triggerBounds = await small.boundingBox();
    expect(requireFixtureValue(triggerBounds).width).toBeGreaterThanOrEqual(44);
    expect(requireFixtureValue(triggerBounds).height).toBeGreaterThanOrEqual(44);
    await small.click();
    const smallDialog = page.getByRole("dialog", {
      exact: true,
      name: "Image preview: Local picture",
    });
    await expect(smallDialog.getByRole("img")).toHaveJSProperty("naturalWidth", 30);
    const smallBounds = await smallDialog.getByRole("img").boundingBox();
    expect(requireFixtureValue(smallBounds).width).toBe(30);
    expect(requireFixtureValue(smallBounds).height).toBe(15);
    await page.keyboard.press("Escape");
    const tall = page.getByRole("button", { exact: true, name: "Enlarge image: Remote picture" });
    await expect(tall).toBeEnabled();
    await tall.scrollIntoViewIfNeeded();
    const inlineBounds = await tall.getByRole("img").boundingBox();
    const background = () =>
      page.evaluate(() => {
        const element2 = document.querySelector(".markdown-reader");
        if (element2 === null) {
          throw new Error(
            'Missing browser fixture value: document.querySelector(".markdown-reader")',
          );
        }
        return {
          reader: element2.scrollTop,
          window: scrollY,
        };
      });
    const before = await background();
    await capture(page, info, `tall-image-inline-${width}-${theme}`);
    await tall.click();
    const tallDialog = page.getByRole("dialog", {
      exact: true,
      name: "Image preview: Remote picture",
    });
    const image = tallDialog.getByRole("img");
    const close = tallDialog.getByRole("button", { name: "Close image preview" });
    await expect(image).toHaveJSProperty("naturalWidth", 1200);
    await expect(image).toHaveJSProperty("naturalHeight", 2400);
    await page.setViewportSize({ height: 500, width });
    const bounds = await image.boundingBox();
    const dialogBounds = await tallDialog.boundingBox();
    expect(requireFixtureValue(bounds).width).toBe(width === 1440 ? 1200 : 324);
    expect(requireFixtureValue(bounds).width).toBeLessThanOrEqual(1200);
    if (width === 1440) {
      expect(requireFixtureValue(bounds).width).toBeGreaterThan(
        requireFixtureValue(inlineBounds).width,
      );
    }
    expect(requireFixtureValue(bounds).height / requireFixtureValue(bounds).width).toBeCloseTo(
      2,
      2,
    );
    expect(requireFixtureValue(dialogBounds).y).toBeGreaterThanOrEqual(0);
    expect(
      requireFixtureValue(dialogBounds).y + requireFixtureValue(dialogBounds).height,
    ).toBeLessThanOrEqual(500);
    const scroll = () =>
      tallDialog.evaluate((element) => ({
        client: element.clientHeight,
        height: element.scrollHeight,
        top: element.scrollTop,
      }));
    const scrollEnd = () =>
      page.evaluate(() => {
        const {
          promise: pendingPromise,
          resolve,
          reject: fail,
        } = Promise.withResolvers<undefined>();
        try {
          (() => {
            const element3 = document.querySelector(".mr-image-dialog");
            if (element3 === null) {
              throw new Error(
                'Missing browser fixture value: document .querySelector(".mr-image-dialog")',
              );
            }
            return element3.addEventListener("scrollend", () => resolve(undefined), {
              once: true,
            });
          })();
        } catch (error) {
          fail(error);
        }
        return pendingPromise;
      });
    const initial = await scroll();
    expect(initial.height).toBeGreaterThan(initial.client);
    expect(initial.top).toBe(0);
    const closeBounds = await close.boundingBox();
    await capture(page, info, `tall-image-resize-${width}-${theme}`);
    await Promise.all([scrollEnd(), page.keyboard.press("PageDown")]);
    const result = await scroll();
    expect(result.top).toBeGreaterThan(100);
    const afterPage = await scroll();
    await Promise.all([scrollEnd(), page.keyboard.press("PageUp")]);
    const result2 = await scroll();
    expect(result2.top).toBe(0);
    await page.mouse.move(
      requireFixtureValue(bounds).x + requireFixtureValue(bounds).width / 2,
      350,
    );
    await Promise.all([scrollEnd(), page.mouse.wheel(0, 10_000)]);
    await expect
      .poll(async () => {
        const current = await scroll();
        return current.height - current.client - current.top;
      })
      .toBeLessThanOrEqual(1);
    const result3 = await scroll();
    expect(result3.top).toBeGreaterThan(100);
    const bottom = await image.boundingBox();
    expect(requireFixtureValue(bottom).y + requireFixtureValue(bottom).height).toBeLessThanOrEqual(
      requireFixtureValue(dialogBounds).y + requireFixtureValue(dialogBounds).height,
    );
    expect(requireFixtureValue(bottom).y + requireFixtureValue(bottom).height).toBeGreaterThan(400);
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(requireFixtureValue(await close.boundingBox()).y).toBeCloseTo(
      requireFixtureValue(closeBounds).y,
      0,
    );
    await capture(page, info, `tall-image-bottom-${width}-${theme}`);
    expect(await background()).toEqual(before);
    const stickyClose = requireFixtureValue(await close.boundingBox());
    await page.mouse.click(
      stickyClose.x + stickyClose.width / 2,
      stickyClose.y + stickyClose.height / 2,
    );
    await expect(tallDialog).toHaveCount(0);
    await expect(tall).toBeFocused();
    expect(await background()).toEqual(before);
    await page.keyboard.press("Enter");
    await expect(tallDialog).toBeVisible();
    await page.keyboard.press("PageDown");
    await expect
      .poll(async () => {
        const result4 = await scroll();
        return result4.top;
      })
      .toBeGreaterThan(100);
    await page.keyboard.press("Escape");
    await expect(tallDialog).toHaveCount(0);
    await expect(tall).toBeFocused();
    expect(await background()).toEqual(before);
    await results(info, { afterPage, background: before, bounds, initial, inlineBounds });
  });
}
