import core from "ultracite/oxlint/core";
import react from "ultracite/oxlint/react";

// Bun 1.5's built-in `bun lint` loads Ultracite presets natively but does not implement `jsdoc` or newer rules yet.
const unsupportedRules = new Set(["typescript/no-unsafe-class-instance-assignment"]);

const stripUnsupported = <
  T extends {
    overrides?: { plugins?: string[]; rules?: Record<string, unknown> }[];
    plugins?: string[];
    rules?: Record<string, unknown>;
  },
>(
  preset: T,
): T => ({
  ...preset,
  ...(preset.plugins ? { plugins: preset.plugins.filter((plugin) => plugin !== "jsdoc") } : {}),
  ...(preset.rules
    ? {
        rules: Object.fromEntries(
          Object.entries(preset.rules).filter(
            ([rule]) => !rule.startsWith("jsdoc/") && !unsupportedRules.has(rule),
          ),
        ),
      }
    : {}),
  ...(preset.overrides
    ? {
        overrides: preset.overrides.map((override) => stripUnsupported(override)),
      }
    : {}),
});

export default {
  categories: { correctness: "error" },
  extends: [stripUnsupported(core), stripUnsupported(react)],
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
};
