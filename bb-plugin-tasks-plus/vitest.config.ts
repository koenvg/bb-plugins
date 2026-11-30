import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    dedupe: ["react", "react-dom"],
    tsconfigPaths: true,
  },
  test: {
    exclude: ["node_modules/**"],
    // Node web storage shadows jsdom storage unless disabled before worker startup.
    execArgv: ["--no-experimental-webstorage"],
    include: ["**/*.test.{ts,tsx}"],
    name: "bb-plugin-tasks",
    setupFiles: ["./vitest.setup.ts"],
    silent: "passed-only",
    testTimeout: 20_000,
  },
});
