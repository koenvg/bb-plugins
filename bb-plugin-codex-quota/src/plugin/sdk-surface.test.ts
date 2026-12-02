import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import type { PublicSdkOnlyScanOptions } from "@get-bb/plugin-sdk/testing";

const { dirname, join, relative, resolve, sep } = nodePath;
const scanPluginSources = function scanPluginSources(
  packageRoot: string,
  options?: PublicSdkOnlyScanOptions,
) {
  const scanRoot = mkdtempSync(join(tmpdir(), "quota-sdk-scan-"));
  // SDK 0.6.15 has no path exclusions. Keep the package layout and manifest in a
  // temporary copy, leaving Playwright evidence untouched at its configured paths.
  const excludedRoots = new Set(["node_modules", "dist", "playwright-report", "test-results"]);
  try {
    cpSync(packageRoot, scanRoot, {
      filter: (path) => !excludedRoots.has(relative(packageRoot, path).split(sep)[0]),
      recursive: true,
    });
    return experimental_scanPublicSdkOnly(scanRoot, options);
  } finally {
    rmSync(scanRoot, { force: true, recursive: true });
  }
};

describe("public SDK and quota-only boundary", () => {
  it("excludes generated browser evidence without weakening source or dependency checks", () => {
    const root = mkdtempSync(join(tmpdir(), "quota-sdk-fixture-"));
    // Assemble fixture imports so the regex-based SDK scanner does not read them as test imports.
    const importKeyword = "import";
    const sourceImports = [
      ["src/private.ts", "@bb/private", "private-package"],
      ["scripts/check.mjs", "unlisted-script-package", "outside-allowlist"],
      ["config.ts", "unlisted-config-package", "outside-allowlist"],
      ["src/playwright-report/source.ts", "unlisted-source-package", "outside-allowlist"],
      ["src/test-results/source.ts", "unlisted-source-package", "outside-allowlist"],
      ["src/outside.ts", "../../outside.ts", "outside-package"],
    ] as const;
    const generatedFiles = [
      "playwright-report/trace/assets/vendor.js",
      "test-results/trace/assets/vendor.js",
    ];
    const generatedContent = `${importKeyword}(generatedAsset);\n`;
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          dependencies: { "@bb/private": "1.0.0" },
          devDependencies: { "@bb/private-dev": "1.0.0" },
        }),
      );
      for (const [file, specifier] of sourceImports) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), `${importKeyword} ${JSON.stringify(specifier)};\n`);
      }
      for (const file of generatedFiles) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), generatedContent);
      }

      const scan = scanPluginSources(root);
      expect(scan.files).toHaveLength(sourceImports.length);
      expect(new Set(scan.files)).toEqual(new Set(sourceImports.map(([file]) => file)));
      expect(scan.violations).toHaveLength(sourceImports.length);
      expect(scan.violations).toEqual(
        expect.arrayContaining(
          sourceImports.map(([file, specifier, reason]) => ({ file, reason, specifier })),
        ),
      );
      expect(scan.privateDependencies).toEqual(["@bb/private", "@bb/private-dev"]);
      for (const file of generatedFiles) {
        expect(readFileSync(join(root, file), "utf-8")).toBe(generatedContent);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("imports only public SDK surfaces and declared host/frontend dependencies", () => {
    const scan = scanPluginSources(resolve(import.meta.dirname, "../.."), {
      allow: [
        /^@earendil-works\/pi-(?:ai|coding-agent)(?:\/.*)?$/u,
        /^react(?:\/.*)?$/u,
        /^react-dom$/u,
        // Isolated synthetic preview entry.
        /^react-dom\/client$/u,
        // Declared MIT chart dependency, bundled locally for the primary view.
        /^@tanstack\/charts(?:\/.*)?$/u,
        /^@testing-library\/react$/u,
        /^vitest$/u,
        // Existing dev dependency used to exercise BB's real native tooltip.
        /^@radix-ui\/react-tooltip$/u,
      ],
    });
    expect(scan.privateDependencies).toEqual([]);
    // The scanner cannot resolve owned runtime artifacts.
    const normalizeTestSpecifier = (specifier: string) =>
      specifier.replace(/^(?<viteDirective>\/\* @vite-ignore \*\/)\s*/u, "$1 ");
    const testSeams = new Map<string, readonly string[]>([
      [
        "src/history/collection/collector-compatibility.test.ts",
        [
          `/* @vite-ignore */ \`data:text/javascript;base64,\${Buffer.from(packagedCollectorAsset(root)).toString("base64")}\``,
        ],
      ],
      [
        "src/history/collection/collector-entry.test.ts",
        [
          `/* @vite-ignore */ \`data:text/javascript,\${encodeURIComponent(\`export default \${COLLECTOR_ENTRY}\`)}\``,
        ],
      ],
      [
        "src/history/collection/history-legacy.test.ts",
        [
          `/* @vite-ignore */ \`data:text/javascript,\${encodeURIComponent(\`export default \${LEGACY_ENTRY}\`)}\``,
        ],
      ],
      [
        "scripts/check-bundled-history.mjs",
        [
          "pathToFileURL(artifact).href",
          `\`\${pathToFileURL(artifact).href}?reload=1\``,
          `\`\${pathToFileURL(artifact).href}?legacy-reload=1\``,
        ],
      ],
      [
        "scripts/check-bundled-identity.mjs",
        ["pathToFileURL(artifact).href", `\`\${pathToFileURL(artifact).href}?reload=1\``],
      ],
      [
        "scripts/check-bundled-import.mjs",
        [
          "pathToFileURL(artifact).href",
          `\`\${pathToFileURL(artifact).href}?reload=1\``,
          `\`\${pathToFileURL(artifact).href}?reload=\${pass}\``,
        ],
      ],
      ["scripts/check-prior-schema3.mjs", ["pathToFileURL(path).href"]],
      ["scripts/check-storage-integration.mjs", ["pathToFileURL(artifact).href"]],
      [
        "scripts/check-bundled-calendar.mjs",
        ["pathToFileURL(artifact).href", `\`\${pathToFileURL(artifact).href}?reload=1\``],
      ],
      [
        "scripts/check-bundled-live-refresh.mjs",
        ["pathToFileURL(artifact).href", `\`\${pathToFileURL(artifact).href}?reload=1\``],
      ],
      [
        "scripts/check-bundled-money.mjs",
        ["pathToFileURL(artifact).href", `\`\${pathToFileURL(artifact).href}?reopen=1\``],
      ],
      ["scripts/check-bundled-native-usage.mjs", ["pathToFileURL(artifact).href"]],
      ["scripts/preview-server.mjs", ["pathToFileURL(fixtureArtifact).href"]],
    ]);
    const probeRoot = mkdtempSync(join(tmpdir(), "quota-sdk-expressions-"));
    const knownExpression = "pathToFileURL(artifact).href";
    const foreignExpression = "pathToFileURL(foreignArtifact).href";
    const changedExpression = 'pathToFileURL(artifact).href + "?unexpected"';
    try {
      writeFileSync(join(probeRoot, "package.json"), "{}");
      mkdirSync(join(probeRoot, "scripts"));
      const importKeyword = "import";
      writeFileSync(
        join(probeRoot, "scripts/check-bundled-history.mjs"),
        [knownExpression, foreignExpression, changedExpression]
          .map((expression) => `${importKeyword}(${expression});`)
          .join("\n"),
      );
      const collectorEntry = "src/history/collection/collector-entry.test.ts";
      mkdirSync(dirname(join(probeRoot, collectorEntry)), { recursive: true });
      const collectorExpression = `\`data:text/javascript,\${encodeURIComponent(\`export default \${COLLECTOR_ENTRY}\`)}\``;
      writeFileSync(
        join(probeRoot, collectorEntry),
        `${importKeyword}(/* @vite-ignore */\t${collectorExpression});`,
      );
      writeFileSync(
        join(probeRoot, "scripts/unexpected.mjs"),
        `${importKeyword}(${knownExpression});`,
      );
      const probe = scanPluginSources(probeRoot);
      expect(probe.violations).toHaveLength(5);
      const unexpected = probe.violations.filter(
        (entry) =>
          entry.reason !== "dynamic-specifier" ||
          !testSeams.get(entry.file)?.includes(normalizeTestSpecifier(entry.specifier)),
      );
      expect(unexpected).toHaveLength(3);
      expect(unexpected).toEqual(
        expect.arrayContaining([
          {
            file: "scripts/check-bundled-history.mjs",
            reason: "dynamic-specifier",
            specifier: foreignExpression,
          },
          {
            file: "scripts/check-bundled-history.mjs",
            reason: "dynamic-specifier",
            specifier: changedExpression,
          },
          {
            file: "scripts/unexpected.mjs",
            reason: "dynamic-specifier",
            specifier: knownExpression,
          },
        ]),
      );
    } finally {
      rmSync(probeRoot, { force: true, recursive: true });
    }
    const hostHarnessProbes = new Set([
      "scripts/check-bundled-oauth.mjs",
      "scripts/check-bundled-activity.mjs",
    ]);
    expect(
      scan.violations.filter((entry) => {
        const { file, reason, specifier } = entry;
        switch (reason) {
          case "outside-package": {
            // Preview tooling is never shipped as a plugin entry. Keep exceptions file-scoped.
            return !(
              (file === "playwright.config.ts" &&
                specifier === "../scripts/browser-fixture-runner.mjs") ||
              (file === "scripts/preview-server.mjs" &&
                specifier === "../../scripts/browser-fixture-runner.mjs")
            );
          }
          case "outside-allowlist": {
            if (
              specifier === "@playwright/test" &&
              (file === "playwright.config.ts" || file.startsWith("scripts/browser/"))
            ) {
              return false;
            }
            if (
              file === "scripts/preview-server.mjs" &&
              ["esbuild", "@tailwindcss/node", "@tailwindcss/oxide"].includes(specifier)
            ) {
              return false;
            }
            if (file === "vitest.config.ts" && specifier === "vitest/config") {
              return false;
            }
            // Only these synthetic probes may use the public test harness outside *.test.ts.
            if (specifier === "@get-bb/plugin-sdk/testing/host" && hostHarnessProbes.has(file)) {
              return false;
            }
            // Public SDK React fixture. Never shipped as the plugin app.
            return !(
              specifier === "@get-bb/plugin-sdk/testing/app" &&
              [
                "scripts/calendar-preview.tsx",
                "scripts/saved-preview.tsx",
                "scripts/footer-preview.tsx",
                "src/machines/app.test-support.ts",
              ].includes(file)
            );
          }
          case "dynamic-specifier": {
            // CI-only guard imports exact file URLs resolved through the installed Pi graph.
            if (
              file === "scripts/check-installed-globs.mjs" &&
              ["brace", "minimatch"].includes(specifier)
            ) {
              return false;
            }
            return !testSeams.get(file)?.includes(normalizeTestSpecifier(specifier));
          }
          default: {
            return true;
          }
        }
      }),
    ).toEqual([]);
    expect(scan.files.length).toBeGreaterThan(10);
  });
});
