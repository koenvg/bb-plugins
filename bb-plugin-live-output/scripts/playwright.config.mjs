import { defineConfig } from "@playwright/test";
import nodePath from "node:path";

const { join } = nodePath;

export default defineConfig({
  expect: { timeout: 5000 },
  fullyParallel: true,
  outputDir: join(process.env.LIVE_OUTPUT_EVIDENCE, "browser-results"),
  reporter: [
    ["list"],
    ["json", { outputFile: join(process.env.LIVE_OUTPUT_EVIDENCE, "browser-results.json") }],
  ],
  retries: 0,
  testDir: "./browser",
  testMatch: "output.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: process.env.LIVE_OUTPUT_BASE_URL,
    browserName: "chromium",
    channel: "chromium",
    hasTouch: true,
    headless: true,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined },
    locale: "en-US",
    screenshot: "only-on-failure",
    timezoneId: "UTC",
    trace: "retain-on-failure",
    viewport: { height: 900, width: 1280 },
  },
  workers: 2,
});
