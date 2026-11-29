import { test, expect } from "@playwright/test";
import { origin } from "./fixture-origin";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const filename = "investigation-with-a-long-filename-and-important-observations.MARKDOWN";
const source =
  "\uFEFF---\r\ntitle: Investigation\r\n---\r\n\r\n# Investigation\r\n\r\nA generic task report. Read the findings without changing the task.\r\n\r\n## Findings\r\n\r\n- [x] Keep downloads unchanged\r\n- [ ] Check the next step\r\n\r\n[external](https://example.org) ![chart](./chart.png)\r\n\r\n| Observation | Value | Notes |\r\n| --- | --- | --- |\r\n| attachment-identity | fulfilled | " +
  "wide-value-".repeat(15) +
  ' |\r\n\r\n```typescript\r\n\tconst text = "' +
  "long-code-".repeat(25) +
  '";  \r\n```\r\n';
function previewGeometry(element: Element) {
  const panel = element.querySelector(".attachment-preview") ?? element;
  const toolbar = panel.querySelector(".attachment-preview-toolbar");
  const body = panel.querySelector(".attachment-preview-body");
  if (!toolbar) {
    throw new Error("Missing attachment preview toolbar");
  }
  if (!body) {
    throw new Error("Missing attachment preview body");
  }
  return {
    body: body.getBoundingClientRect().toJSON(),
    panel: panel.getBoundingClientRect().toJSON(),
    toolbar: toolbar.getBoundingClientRect().toJSON(),
  };
}

for (const width of [1280, 390]) {
  test(`generic real overlay at ${width}px`, async ({ page, context }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const external: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        external.push(url.href);
        return route.abort();
      }
      return route.continue();
    });
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/preview.html?state=delayed");
    await page.getByLabel("Task draft").fill("Unfinished browser draft");
    await page.evaluate(() => scrollTo(0, 80));
    const taskScroll = await page.evaluate(() => scrollY);
    const trigger = page.getByRole("button", { exact: true, name: filename });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog.getByRole("status")).toHaveText("Loading Markdown preview…");
    await page.waitForTimeout(300);
    const loadingGeometry = await dialog.evaluate(previewGeometry);
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-ready")));
    await expect(dialog.getByRole("heading", { exact: true, name: "Investigation" })).toBeVisible();
    const readyGeometry = await dialog.evaluate(previewGeometry);
    expect(readyGeometry).toEqual(loadingGeometry);
    await expect(dialog.getByRole("button", { exact: true, name: "Preview" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await Array.fromAsync(
      Array.from({ length: 12 }, (_, index) => index),
      async () => {
        await page.keyboard.press("Tab");
        expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(
          true,
        );
      },
    );
    await page.keyboard.press("]");
    await page.keyboard.press("s");
    await dialog.getByRole("button", { exact: true, name: "Raw" }).click();
    expect(await dialog.getByLabel("Raw Markdown").textContent()).toBe(source);
    await dialog.getByRole("button", { exact: true, name: "Preview" }).click();
    await page.keyboard.press("Tab");
    await dialog.getByRole("button", { exact: true, name: "Preview" }).focus();
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector(".attachment-preview");
      if (!panel) {
        throw new Error("Missing attachment preview panel");
      }
      const body = panel.querySelector(".attachment-preview-body");
      const prose = panel.querySelector(".mr-prose");
      const code = panel.querySelector("pre");
      if (!body) {
        throw new Error("Missing attachment preview body");
      }
      if (!prose) {
        throw new Error("Missing attachment preview prose");
      }
      if (!code) {
        throw new Error("Missing attachment preview code block");
      }
      const active = document.activeElement;
      if (!active) {
        throw new Error("Missing focused element in preview");
      }
      return {
        bodyOverflow: getComputedStyle(body).overflowY,
        codeLocal:
          code.scrollWidth > code.clientWidth && getComputedStyle(code).overflowX === "auto",
        controlsFit: [
          ...panel.querySelectorAll(
            ".attachment-preview-toolbar button, .attachment-preview-toolbar a",
          ),
        ].every((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.left >= 0 &&
            rect.right <= innerWidth &&
            rect.top >= 0 &&
            rect.bottom <= innerHeight
          );
        }),
        focusInside: panel.contains(active),
        focusOutline: getComputedStyle(active).outlineWidth,
        fontSize: getComputedStyle(prose).fontSize,
        lineHeight: getComputedStyle(prose).lineHeight,
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
        panelWidth: panel.getBoundingClientRect().width,
        proseWidth: prose.getBoundingClientRect().width,
        reads: document.documentElement.dataset.reads,
      };
    });
    expect(geometry.pageOverflow).toBe(false);
    expect(geometry.proseWidth).toBeLessThanOrEqual(720);
    expect(geometry.codeLocal).toBe(true);
    expect(geometry.fontSize).toBe(width <= 600 ? "15px" : "16px");
    expect(geometry.lineHeight).toBe(width <= 600 ? "27px" : "28px");
    expect(geometry.reads).toBe("1");
    expect(geometry.controlsFit).toBe(true);
    expect(geometry.focusInside).toBe(true);
    expect(geometry.focusOutline).toBe("2px");
    const phase = process.env.BBP53_CAPTURE_PHASE || "final";
    const directory = "../verification/BBP-53";
    if (phase !== "none") {
      await mkdir(directory, { recursive: true });
      await page.screenshot({ fullPage: true, path: `${directory}/${phase}-${width}.png` });
      await writeFile(
        `${directory}/${phase}-${width}.json`,
        JSON.stringify(
          {
            fixtureOnly: true,
            geometry,
            loadingGeometry,
            readyGeometry,
            timestamp: new Date().toISOString(),
          },
          null,
          2,
        ) + "\n",
      );
    }
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(page.getByLabel("Task draft")).toHaveValue("Unfinished browser draft");
    expect(await page.evaluate(() => scrollY)).toBe(taskScroll);
    await expect(page.getByLabel("Task shortcut count")).toHaveText("0");
    await trigger.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { exact: true, name: "Close" }).click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-remove")));
    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole("button", { exact: true, name: "Attach file" })).toBeFocused();
    await page.keyboard.press("s");
    await expect(page.getByLabel("Task shortcut count")).toHaveText("1");
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
  });
  test(`new listbox owns focus after preview dismissal at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/preview.html");
    await page.getByRole("button", { exact: true, name: filename }).click();
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog.getByRole("heading", { exact: true, name: "Investigation" })).toBeVisible();
    await page.evaluate(() => {
      const close = [
        ...document.querySelectorAll<HTMLButtonElement>(".attachment-preview button"),
      ].find((element) => element.textContent === "Close");
      if (!close) {
        throw new Error("Missing attachment preview close button");
      }
      close.click();
      window.dispatchEvent(new Event("fixture-listbox"));
      const listbox = document.querySelector<HTMLElement>('select[aria-label="Newer choices"]');
      if (!listbox) {
        throw new Error("Missing replacement listbox");
      }
      listbox.focus();
    });
    const listbox = page.getByRole("listbox", { name: "Newer choices" });
    await expect(dialog).not.toBeVisible();
    await expect(listbox).toBeFocused();
    await page.waitForTimeout(350);
    await expect(listbox).toBeFocused();
    await page.keyboard.press("s");
    await page.keyboard.press("]");
    await expect(page.getByLabel("Task shortcut count")).toHaveText("0");
  });
  test(`Retry recovers and Download uses local HTTP fixture at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ height: 900, width });
    await page.goto("/tests/preview.html?state=recoverable");
    const trigger = page.getByRole("button", { exact: true, name: filename });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog.getByRole("status").getByRole("paragraph")).toHaveText(
      "The preview could not load. Try again or use Download.",
    );
    expect(await page.locator("html").getAttribute("data-reads")).toBe("1");
    await dialog.getByRole("button", { exact: true, name: "Retry" }).click();
    await expect(dialog.getByRole("heading", { exact: true, name: "Investigation" })).toBeVisible();
    expect(await page.locator("html").getAttribute("data-reads")).toBe("2");
    await Array.fromAsync(
      Array.from({ length: 2 }, (_, index) => index),
      async () => {
        await dialog.getByRole("button", { exact: true, name: "Raw" }).click();
        expect(await dialog.getByLabel("Raw Markdown").textContent()).toBe(source);
        await dialog.getByRole("button", { exact: true, name: "Preview" }).click();
        await expect(
          dialog.getByRole("heading", { exact: true, name: "Investigation" }),
        ).toBeVisible();
      },
    );
    expect(await page.locator("html").getAttribute("data-reads")).toBe("2");
    const link = dialog.getByRole("link", { exact: true, name: "Download" });
    await expect(link).toHaveAttribute("download", filename);
    const downloadEvent = page.waitForEvent("download");
    await link.click();
    const download = await downloadEvent;
    expect(download.url()).toBe(
      `${origin}/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=fixture-a`,
    );
    expect(download.suggestedFilename()).toBe(filename);
    expect(await download.failure()).toBeNull();
    const saved = testInfo.outputPath("fixture-transport-download.MARKDOWN");
    await download.saveAs(saved);
    expect(await readFile(saved)).toEqual(Buffer.from(source, "utf8"));
    await expect(dialog.getByRole("heading", { exact: true, name: "Investigation" })).toBeVisible();
    expect(await page.locator("html").getAttribute("data-reads")).toBe("2");
    await dialog.getByRole("button", { exact: true, name: "Close" }).click();
    await expect(trigger).toBeFocused();
  });
  for (const mode of ["empty", "error"]) {
    test(`stable ${mode} region at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ height: 900, width });
      await page.goto(`/tests/preview.html?state=${mode}`);
      await page.getByRole("button", { exact: true, name: filename }).click();
      const dialog = page.getByRole("dialog", { name: filename });
      await expect(dialog.getByRole("status")).toContainText(
        mode === "empty" ? "This file is empty" : "could not load",
      );
      await page.waitForTimeout(300);
      const height = await page
        .locator(".attachment-preview")
        .evaluate((element) => element.getBoundingClientRect().height);
      expect(height).toBe(width === 390 ? 741 : 852);
      await Array.fromAsync(["Preview", "Raw", "Close"], (name) =>
        expect(dialog.getByRole("button", { exact: true, name })).toBeInViewport(),
      );
      await expect(dialog.getByRole("link", { name: "Download" })).toBeInViewport();
      if (mode === "error") {
        await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
      }
    });
  }
}

test("local HTTP download rejects missing, unknown, and duplicate attachment identities", async ({
  request,
}) => {
  const saved = await request.get(
    "/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=fixture-a",
  );
  expect(saved.status()).toBe(200);
  expect(saved.headers()["content-type"]).toBe("application/octet-stream");
  expect(saved.headers()["content-disposition"]).toBe(`attachment; filename="${filename}"`);
  expect(await saved.body()).toEqual(Buffer.from(source, "utf8"));
  await Array.fromAsync(
    ["", "?attachmentId=unknown", "?attachmentId=fixture-a&attachmentId=unknown"],
    async (query) => {
      const response = await request.get(
        `/api/v1/plugins/tasks-plus/http/attachments/download${query}`,
      );
      expect(response.status()).toBe(404);
      expect(await response.text()).toBe("");
    },
  );
});
