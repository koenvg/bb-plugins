import { expect, test as base } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { requireFixtureValue } from "../../src/require-fixture-value.test-support.js";

export const test = base.extend<{
  localOnly: undefined;
}>({
  localOnly: [
    async ({ context, page, baseURL }, use) => {
      const errors: string[] = [];
      const external: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === baseURL) {
          return route.continue();
        }
        external.push(route.request().url());
        return route.abort();
      });
      await use(undefined);
      expect(errors, "No browser exceptions").toEqual([]);
      expect(external, "No external traffic, including official usage link").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect } from "@playwright/test";

export const waitFrames = async function waitFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate((frames) => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    let remaining = frames;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) {
        resolve(undefined);
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    return promise;
  }, count);
};

export const reportTheme = async function reportTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((modeValue) => {
    const root = document.documentElement.style;
    root.colorScheme = modeValue;
    if (modeValue === "light") {
      for (const [name, value] of Object.entries({
        accent: "#eeeeee",
        background: "#ffffff",
        border: "#dddddd",
        foreground: "oklch(32.11% 0 0)",
        muted: "#eeeeee",
        "muted-foreground": "oklch(44% 0 0)",
        popover: "#ffffff",
        "popover-foreground": "oklch(32.11% 0 0)",
        primary: "oklch(27% 0 0)",
        ring: "oklch(27% 0 0)",
      })) {
        root.setProperty(`--${name}`, value);
      }
    }
    document.body.style.backgroundColor = "var(--background)";
  }, theme);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(
    theme,
  );
};
export const runInOrder = async function runInOrder<T>(
  items: readonly T[],
  run: (item: T, index: number) => Promise<void>,
  index = 0,
): Promise<void> {
  if (index >= items.length) {
    return;
  }
  await run(items[index], index);
  await runInOrder(items, run, index + 1);
};

export const repeatUntil = async function repeatUntil(
  limit: number,
  step: () => Promise<boolean>,
): Promise<void> {
  if (limit === 0 || (await step())) {
    return;
  }
  await repeatUntil(limit - 1, step);
};
export const sizes = [1280, 375];
export const viewport = async function viewport(page: Page, width: number) {
  await page.setViewportSize({ height: width === 375 ? 812 : 1100, width });
};
export const noOverflow = async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
};
export const officialLink = async function officialLink(page: Page) {
  const link = page.getByRole("link", { name: /Open Codex Usage/u });
  await link.focus();
  expect(await link.evaluate((e) => e === document.activeElement)).toBe(true);
  await expect(link).toHaveAttribute("href", "https://chatgpt.com/settings/usage?tab=overview");
};
export const jsonEvidence = async function jsonEvidence(
  info: TestInfo,
  name: string,
  value: unknown,
) {
  const path = info.outputPath(name);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  await info.attach(name, { contentType: "application/json", path });
};
export const decodedPng = async function decodedPng(page: Page, data: Buffer) {
  const facts = await page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error('Missing browser fixture value: canvas.getContext("2d")');
    }
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    let nonSolid = false;
    for (let index = 4; index < pixels.length; index += 4) {
      if (
        pixels[index] !== pixels[0] ||
        pixels[index + 1] !== pixels[1] ||
        pixels[index + 2] !== pixels[2]
      ) {
        nonSolid = true;
        break;
      }
    }
    return { height: image.height, nonSolid, width: image.width };
  }, data.toString("base64"));
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(facts.width).toBeGreaterThanOrEqual(300);
  expect(facts.height).toBeGreaterThanOrEqual(200);
  expect(facts.nonSolid, "Decoded screenshot must contain visible content").toBe(true);
  return { ...facts, sha256: createHash("sha256").update(data).digest("hex") };
};
interface CaptureTile {
  x: number;
  y: number;
  data: string;
}
export const capture = async function capture(
  page: Page,
  info: TestInfo,
  name: string,
  fullPage = true,
) {
  await page.evaluate(() => window.scrollTo({ behavior: "instant", left: 0, top: 0 }));
  const path = info.outputPath(`${name}.png`);
  const initialViewport = requireFixtureValue(page.viewportSize());
  const content = await page.evaluate(() => ({
    height: Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
      innerHeight,
    ),
    width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth, innerWidth),
  }));
  if (fullPage) {
    expect(content.width, "Full-page evidence must not clip horizontal content").toBe(
      initialViewport.width,
    );
  }
  const tiled = fullPage && content.height > initialViewport.height;
  const tiles: CaptureTile[] = [];
  let data: Buffer;
  if (tiled) {
    try {
      const tops = Array.from(
        { length: Math.ceil(content.height / initialViewport.height) },
        (_, index) =>
          Math.min(index * initialViewport.height, content.height - initialViewport.height),
      );
      await runInOrder(tops, async (top) => {
        const position = await page.evaluate(async (targetTop) => {
          window.scrollTo({ behavior: "instant", left: 0, top: targetTop });
          const { promise, resolve } = Promise.withResolvers<undefined>();
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve(undefined);
            });
          });
          await promise;
          return { x: scrollX, y: scrollY };
        }, top);
        expect(position, "Each tile must cover the requested document offset").toEqual({
          x: 0,
          y: top,
        });
        const tile = await page.screenshot({ fullPage: false, scale: "css" });
        tiles.push({ ...position, data: tile.toString("base64") });
      });
      const base64 = await page.evaluate(
        async ({ tiles: localTiles, width, height }) => {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext("2d");
          if (context === null) {
            throw new Error('Missing browser fixture value: canvas.getContext("2d")');
          }
          const drawTile = async (index: number): Promise<void> => {
            if (index >= localTiles.length) {
              return;
            }
            const tile = localTiles[index];
            const image = new Image();
            image.src = `data:image/png;base64,${tile.data}`;
            await image.decode();
            context.drawImage(image, tile.x, tile.y);
            await drawTile(index + 1);
          };
          await drawTile(0);
          return canvas.toDataURL("image/png").split(",")[1];
        },
        { height: content.height, tiles, width: initialViewport.width },
      );
      data = Buffer.from(base64, "base64");
    } finally {
      await page.evaluate(() => window.scrollTo({ behavior: "instant", left: 0, top: 0 }));
    }
    await writeFile(path, data);
  } else {
    data = await page.screenshot({ fullPage: false, path, scale: "css" });
  }
  const coverage = {
    document: content,
    limitations: tiled
      ? ["Scroll-composited evidence. Fixed and sticky content can repeat at tile boundaries."]
      : [],
    mode: tiled ? "viewport-tiles" : "viewport",
    tiles: tiled
      ? tiles.map(({ x, y }) => ({ x, y, ...initialViewport }))
      : [{ x: 0, y: 0, ...initialViewport }],
  };
  const facts = { file: `${name}.png`, ...(await decodedPng(page, data)), coverage };
  expect(facts.width).toBe(requireFixtureValue(page.viewportSize()).width);
  await info.attach(name, { contentType: "image/png", path });
  await jsonEvidence(info, `${name}.json`, facts);
  return facts;
};
