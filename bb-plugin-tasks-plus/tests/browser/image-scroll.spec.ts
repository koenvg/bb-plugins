import { fail as missingValue } from "node:assert/strict";
import { test, expect } from "@playwright/test";
import { remoteOrigin } from "./fixture-origin";
import { crc32, deflateSync } from "node:zlib";

const chunk = (kind: string, data: Buffer) => {
  const bytes = Buffer.concat([Buffer.from(kind), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(bytes));
  return Buffer.concat([length, bytes, checksum]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(1200, 0);
header.writeUInt32BE(2400, 4);
header[8] = 8;
header[9] = 2;
const pixels = Buffer.alloc(2400 * (1 + 1200 * 3));
for (let y = 0; y < 2400; y += 1) {
  for (let x = 0; x < 1200; x += 1) {
    const offset = y * (1 + 1200 * 3) + 1 + x * 3;
    pixels.set(y < 2300 ? [96, 132, 152] : [180, 132, 96], offset);
  }
}
const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(pixels)),
  chunk("IEND", Buffer.alloc(0)),
]);

for (const width of [1280, 390]) {
  test(`tall image scroll stays inside attachment at ${width}px`, async ({ page }, info) => {
    await page.route(`${remoteOrigin}/tests/assets/image.png`, (route) =>
      route.fulfill({
        body: png,
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
      }),
    );
    await page.setViewportSize({ height: 500, width });
    await page.goto("/tests/preview.html?state=navigation");
    await page.getByLabel("Task draft").fill("Keep the task draft while scrolling an image");
    const attachment = page.getByRole("button", {
      exact: true,
      name: "investigation-with-a-long-filename-and-important-observations.MARKDOWN",
    });
    await attachment.click();
    const outer = page.getByRole("dialog", {
      exact: true,
      name: "investigation-with-a-long-filename-and-important-observations.MARKDOWN",
    });
    const trigger = outer.getByRole("button", { exact: true, name: "Enlarge image: Remote chart" });
    await expect(trigger).toBeEnabled();
    await trigger.scrollIntoViewIfNeeded();
    const inlineBounds = await trigger.getByRole("img").boundingBox();
    const background = () =>
      page.evaluate(() => {
        const body = document.querySelector(".attachment-preview-body");
        if (!body) {
          throw new Error("Missing attachment preview body");
        }
        return { attachment: body.scrollTop, window: scrollY };
      });
    const before = await background();
    await page.screenshot({ path: info.outputPath(`tall-image-inline-${width}.png`) });
    await trigger.click();
    const viewer = page.getByRole("dialog", { exact: true, name: "Image preview: Remote chart" });
    const image = viewer.getByRole("img");
    const close = viewer.getByRole("button", { name: "Close image preview" });
    await expect(image).toHaveJSProperty("naturalWidth", 1200);
    await expect(image).toHaveJSProperty("naturalHeight", 2400);
    const bounds = await image.boundingBox();
    expect((bounds ?? missingValue("Expected bounds")).width).toBe(width === 1280 ? 1200 : 324);
    expect((bounds ?? missingValue("Expected bounds")).width).toBeLessThanOrEqual(1200);
    if (width === 1280) {
      expect((bounds ?? missingValue("Expected bounds")).width).toBeGreaterThan(
        (inlineBounds ?? missingValue("Expected inlineBounds")).width,
      );
    }
    expect(
      (bounds ?? missingValue("Expected bounds")).height /
        (bounds ?? missingValue("Expected bounds")).width,
    ).toBeCloseTo(2, 2);
    const viewerBounds = await viewer.boundingBox();
    expect((viewerBounds ?? missingValue("Expected viewerBounds")).y).toBeGreaterThanOrEqual(0);
    expect(
      (viewerBounds ?? missingValue("Expected viewerBounds")).y +
        (viewerBounds ?? missingValue("Expected viewerBounds")).height,
    ).toBeLessThanOrEqual(500);
    const scroll = () =>
      viewer.evaluate((element) => ({
        client: element.clientHeight,
        height: element.scrollHeight,
        top: element.scrollTop,
      }));
    const scrollEnd = () =>
      page.evaluate(() => {
        const dialog = document.querySelector(".mr-image-dialog");
        if (!dialog) {
          throw new Error("Missing image dialog");
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        dialog.addEventListener("scrollend", () => resolve(), { once: true });
        return promise;
      });
    const initial = await scroll();
    expect(initial.height).toBeGreaterThan(initial.client);
    expect(initial.top).toBe(0);
    await expect(close).toBeFocused();
    const closeBounds = await close.boundingBox();
    await page.screenshot({ path: info.outputPath(`tall-image-open-${width}.png`) });
    await Promise.all([scrollEnd(), page.keyboard.press("PageDown")]);
    const result = await scroll();
    expect(result.top).toBeGreaterThan(100);
    const afterPage = await scroll();
    await Promise.all([scrollEnd(), page.keyboard.press("PageUp")]);
    const result2 = await scroll();
    expect(result2.top).toBe(0);
    await page.mouse.move(
      (bounds ?? missingValue("Expected bounds")).x +
        (bounds ?? missingValue("Expected bounds")).width / 2,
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
    expect(
      (bottom ?? missingValue("Expected bottom")).y +
        (bottom ?? missingValue("Expected bottom")).height,
    ).toBeLessThanOrEqual(
      (viewerBounds ?? missingValue("Expected viewerBounds")).y +
        (viewerBounds ?? missingValue("Expected viewerBounds")).height,
    );
    expect(
      (bottom ?? missingValue("Expected bottom")).y +
        (bottom ?? missingValue("Expected bottom")).height,
    ).toBeGreaterThan(400);
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(
      ((await close.boundingBox()) ?? missingValue("Expected (await close.boundingBox())")).y,
    ).toBeCloseTo((closeBounds ?? missingValue("Expected closeBounds")).y, 0);
    await page.screenshot({ path: info.outputPath(`tall-image-bottom-${width}.png`) });
    expect(await background()).toEqual(before);
    const stickyClose =
      (await close.boundingBox()) ?? missingValue("Expected (await close.boundingBox())");
    await page.mouse.click(
      stickyClose.x + stickyClose.width / 2,
      stickyClose.y + stickyClose.height / 2,
    );
    await expect(viewer).toHaveCount(0);
    await expect(outer).toBeVisible();
    await expect(trigger).toBeFocused();
    expect(await background()).toEqual(before);
    await page.keyboard.press("Enter");
    await expect(viewer).toBeVisible();
    await page.keyboard.press("PageDown");
    await expect
      .poll(async () => {
        const result = await scroll();
        return result.top;
      })
      .toBeGreaterThan(100);
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await background()).toEqual(before);
    await page.keyboard.press("Escape");
    await expect(outer).toHaveCount(0);
    await expect(attachment).toBeFocused();
    await expect(page.getByLabel("Task draft")).toHaveValue(
      "Keep the task draft while scrolling an image",
    );
    await expect(page.getByLabel("Task shortcut count")).toHaveText("0");
    await info.attach("image-scroll", {
      body: JSON.stringify({ afterPage, background: before, bounds, initial, inlineBounds }),
      contentType: "application/json",
    });
  });
}
