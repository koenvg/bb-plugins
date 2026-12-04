import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import react from "ultracite/oxlint/react";

export default defineConfig({
  categories: { correctness: "error" },
  extends: [core, react],
  ignorePatterns: ["**/node_modules/**", "**/dist/**", "**/coverage/**", ".claude/**", ".pi/**"],
  overrides: [
    // Enforced with type awareness by scripts/lint-api-contracts.mjs (BBP-447); the contract linter itself checks the literal "utf8".
    {
      files: [
        "bb-plugin-tasks-plus/cli/cli.test.ts",
        "bb-plugin-tasks-plus/cli/client-files.ts",
        "bb-plugin-tasks-plus/cli/webhooks.test.ts",
        "scripts/lint-api-contracts.mjs",
      ],
      rules: {
        "unicorn/text-encoding-identifier-case": "off",
      },
    },
    {
      files: ["bb-plugin-tasks-plus/scripts/navigation-benchmark/local-harness.mjs"],
      rules: {
        "unicorn/prefer-dom-node-text-content": "off",
      },
    },
    {
      files: ["bb-plugin-pr-thread-list/app.test.tsx"],
      rules: {
        "unicorn/require-post-message-target-origin": "off",
      },
    },
    // Approved POSIX stat.mode bitmask and open() flag exception (BBP-447).
    {
      files: ["bb-plugin-pi-subagents-provider/src/bridge/subagents/session-model.ts"],
      rules: {
        "no-bitwise": "off",
      },
    },
    // Approved React getSnapshotBeforeUpdate class component for reader scroll/focus (BBP-456).
    {
      files: ["bb-plugin-pi-subagents-provider/src/ui/subagents-view.tsx"],
      rules: {
        "react/prefer-function-component": "off",
      },
    },
    // Approved media caption exceptions rather than muting or shipping empty tracks (BBP-457 / canceled BBP-468).
    {
      files: ["bb-plugin-github-insight/ui/pr-markdown.tsx", "review-ui/video-diff.tsx"],
      rules: {
        "jsx-a11y/media-has-caption": "off",
      },
    },
    // WAI-ARIA 1.2 focusable Window Splitter (<hr tabIndex={0}>); jsx-a11y/prefer-tag-over-role requires <hr>, while these two rules treat <hr> as non-interactive.
    {
      files: ["review-ui/resize-handle.tsx"],
      rules: {
        "jsx-a11y/no-noninteractive-element-interactions": "off",
        "jsx-a11y/no-noninteractive-tabindex": "off",
      },
    },
  ],
});
