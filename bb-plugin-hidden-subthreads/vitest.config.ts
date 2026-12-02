import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    dedupe: ["react", "react-dom", "@get-bb/plugin-sdk"],
  },
  test: {
    environment: "jsdom",
  },
});
