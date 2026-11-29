import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/bun.lock",
    ".claude/**",
    ".pi/**",
    ".impeccable/**",
    "openspec/changes/archive/**",
    "**/test/fixtures/**",
    "**/tests/fixtures/**",
    "**/__snapshots__/**",
  ],
  printWidth: 100,
  proseWrap: "preserve",
  semi: true,
  singleQuote: false,
  sortImports: false,
  sortPackageJson: false,
  sortTailwindcss: false,
  tabWidth: 2,
  trailingComma: "all",
  useTabs: false,
});
