import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

const root = import.meta.dirname;
const manifest = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf-8"));

describe("standalone packaging", () => {
  it.each([
    ["bb", "0.48.1", false],
    ["bb", "0.49.0", true],
    ["bb", "0.50.0", false],
    ["bb", "0.50.1", true],
    ["bb", "0.51.0", true],
    ["bb", "0.51.1", false],
    ["bbPluginSdk", "0.6.131", false],
    ["bbPluginSdk", "0.6.132", true],
    ["bbPluginSdk", "0.7.0", false],
  ] as const)("checks %s %s admission is %s", (engine, version, admitted) => {
    const output = execFileSync(
      "bun",
      [
        "--no-install",
        "--eval",
        `console.log(Bun.semver.satisfies(${JSON.stringify(version)}, ${JSON.stringify(manifest.engines[engine])}));`,
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(output)).toBe(admitted);
  });

  it("uses public packages and keeps cross-package imports fixture-only", () => {
    const result = experimental_scanPublicSdkOnly(root, {
      allow: [
        /^@earendil-works\/pi-(?:ai|coding-agent)(?:\/providers\/all)?$/u,
        // The native failure fixture uses this exported Pi 1.1.0 transport.
        /^@earendil-works\/pi-ai\/api\/openai-codex-responses$/u,
        /^@get-bb\/plugin-sdk\/provider-bridge\/testing$/u,
        /^@get-bb\/plugin-sdk\/testing\/app$/u,
        /^react-dom\/client$/u,
        /^@get-bb\/plugin-sdk-runtime\/(?:host|provider-bridge|process)$/u,
        /^typebox$/u,
        /^@testing-library\/react$/u,
        /^@playwright\/test$/u,
        /^vitest(?:\/config)?$/u,
        /^react(?:\/jsx-runtime)?$/u,
        /^esbuild$/u,
      ],
    });
    expect(
      result.violations.filter(
        (violation) =>
          !(
            (violation.reason === "outside-package" &&
              ((violation.file === "playwright.config.ts" &&
                violation.specifier === "../scripts/browser-fixture-runner.mjs") ||
                (violation.file === "tests/preview-server.mjs" &&
                  violation.specifier === "../../scripts/browser-fixture-runner.mjs"))) ||
            (violation.file === "src/bridge/fake-pi-rpc.mjs" &&
              violation.reason === "dynamic-specifier" &&
              violation.specifier === "loadUrl.href") ||
            (violation.file === "src/bridge/test-support.ts" &&
              violation.reason === "outside-allowlist" &&
              violation.specifier === "@get-bb/plugin-sdk/testing") ||
            (violation.file === "src/bridge/codex-speed-source.test.ts" &&
              ((violation.reason === "outside-allowlist" &&
                violation.specifier === "@koenvg/pi-openai-codex-speed") ||
                (violation.reason === "dynamic-specifier" &&
                  /^\/\* @vite-ignore \*\/\s*path$/u.test(violation.specifier))))
          ),
      ),
    ).toEqual([]);
    expect(result.privateDependencies).toEqual([]);
  });

  it("keeps the provider SDK available when development packages are omitted", () => {
    expect(manifest.devDependencies["@get-bb/plugin-sdk"]).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(manifest.devDependencies["bb-app"]).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(manifest.dependencies["@get-bb/plugin-sdk"]).toBeUndefined();
    expect(manifest.dependencies["@get-bb/plugin-sdk-runtime"]).toBe(
      `npm:@get-bb/plugin-sdk@${manifest.devDependencies["@get-bb/plugin-sdk"]}`,
    );
    expect(manifest.bb.server).toBe("./server.ts");
    expect(manifest.bb.host).toBe("./src/host.ts");
    expect(manifest.bb.app).toBe("./app.tsx");
    expect(manifest.name).toBe("bb-plugin-pi-subagents-provider");
    expect(manifest.scripts.test).toContain("vitest run");
    const { "@koenvg/pi-openai-codex-speed": speedPackage, ...otherDevDependencies } =
      manifest.devDependencies;
    expect(speedPackage).toBe("file:vendor/koenvg-pi-openai-codex-speed-0.1.0.tgz");
    for (const value of Object.values({ ...manifest.dependencies, ...otherDevDependencies })) {
      expect(String(value)).not.toMatch(/^(?:workspace:|file:|link:)/u);
    }
    expect(manifest.scripts.postinstall).toBeUndefined();
  });
});
