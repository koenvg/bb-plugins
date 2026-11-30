import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
    // BB shares these runtimes across plugin bundles; cross-plugin tests must too.
    dedupe: ["react", "react-dom", "@get-bb/plugin-sdk", "@pierre/diffs", "@testing-library/react"],
  },
  server: { fs: { allow: [".."] } },
  test: {
    exclude: ["node_modules/**", "dist/**"],
    include: ["**/*.test.{ts,tsx}", "../review-ui/**/*.test.{ts,tsx}"],
  },
});
