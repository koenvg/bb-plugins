import { defineConfig } from "@playwright/test";
import { browserFixtureOrigin } from "../scripts/browser-fixture-runner.mjs";

export default defineConfig({
  fullyParallel: true,
  reporter: [["list"], ["html", { open: "never" }]],
  retries: 0,
  testDir: "./tests/browser",
  timeout: 30_000,
  use: {
    baseURL: browserFixtureOrigin(),
    browserName: "chromium",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    viewport: { height: 900, width: 1280 },
  },
  workers: process.env.CI ? 2 : 3,
});
