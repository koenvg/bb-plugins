import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    exclude: ["node_modules/**"],
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    include: ["*.test.ts", "*.test.tsx", "src/**/*.test.ts", "src/**/*.test.tsx"],
    // Bridge tests spawn real Node children. Reserve CPU capacity for them on
    // small CI runners without changing assertion deadlines or exceeding four workers.
    maxWorkers: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))),
    name: "bb-plugin-pi-subagents-provider",
    silent: "passed-only",
  },
});
