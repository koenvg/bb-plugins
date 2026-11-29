import { defineConfig } from "@playwright/test";
import { browserFixtureOrigin } from "../scripts/browser-fixture-runner.mjs";

export default defineConfig({
  reporter: "list",
  retries: 0,
  testDir: "./tests/browser",
  use: {
    baseURL: browserFixtureOrigin(),
    browserName: "chromium",
    channel: "chromium",
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE },
    serviceWorkers: "block",
  },
  workers: 1,
});
