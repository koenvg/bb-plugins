import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": import.meta.dirname },
    dedupe: ["react", "react-dom", "@get-bb/plugin-sdk", "@pierre/diffs", "@testing-library/react"],
  },
  server: { fs: { allow: [".."] } },
  test: {
    exclude: ["node_modules/**", "dist/**"],
    include: ["**/*.test.{ts,tsx}", "../review-ui/**/*.test.{ts,tsx}"],
  },
});
