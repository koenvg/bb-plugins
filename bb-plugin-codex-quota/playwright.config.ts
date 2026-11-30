import { defineConfig } from "@playwright/test";
import { browserFixtureOrigin } from "../scripts/browser-fixture-runner.mjs";

export default defineConfig({
  fullyParallel: true,
  outputDir: "test-results",
  reporter: [["list"], ["html", { open: "never" }]],
  retries: 0,
  testDir: "./scripts/browser",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: browserFixtureOrigin(),
    browserName: "chromium",
    hasTouch: true,
    screenshot: "only-on-failure",
    serviceWorkers: "block",
    timezoneId: "UTC",
    trace: "retain-on-failure",
    viewport: { height: 1100, width: 1280 },
  },
  workers: process.env.CI ? 2 : 4,
});
