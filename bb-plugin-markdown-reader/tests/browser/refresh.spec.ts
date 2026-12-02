import { test, expect, capture, results } from "./fixture";

test("refresh retains stale Preview and Raw, failed Retry, bound Original", async ({
  page,
  pageErrors,
}, info) => {
  await page.setViewportSize({ height: 900, width: 1100 });
  await page.goto("/?width=760&theme=light&refresh=error");
  const preview = page.getByRole("article", { name: "Markdown preview" });
  await preview.waitFor();
  // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This Playwright assertion measures rendered text, not DOM text.
  const before = await preview.innerText();
  await page.getByRole("button", { exact: true, name: "Refresh" }).click();
  await page.getByText("Refresh failed. Showing stale snapshot.", { exact: true }).waitFor();
  // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This Playwright assertion measures rendered text, not DOM text.
  expect(await preview.innerText()).toBe(before);
  const screenshot = await capture(page, info, "refresh-stale-760");
  await page.getByRole("button", { exact: true, name: "Raw" }).click();
  // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This Playwright assertion measures rendered text, not DOM text.
  const raw = await page.getByLabel("Raw Markdown").innerText();
  await expect(page.getByRole("alert")).toContainText("Refresh failed. Showing stale snapshot.");
  await page.getByRole("button", { exact: true, name: "Retry" }).click();
  await page.getByText("Refresh failed. Showing stale snapshot.", { exact: true }).waitFor();
  // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This Playwright assertion measures rendered text, not DOM text.
  expect(await page.getByLabel("Raw Markdown").innerText()).toBe(raw);
  const geometry = await page
    .locator(".markdown-reader")
    .evaluate((e) => ({ scrollWidth: e.scrollWidth, width: e.clientWidth }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
  await page.getByRole("button", { exact: true, name: "Open in BB preview" }).click();
  await page
    .getByText("Bound BB preview placeholder. No plugin selection occurs.", { exact: true })
    .waitFor();
  await results(info, {
    boundOriginal: true,
    failedRetry: true,
    geometry,
    pageErrors,
    retainedPreview: true,
    screenshot,
    staleRaw: true,
  });
});
