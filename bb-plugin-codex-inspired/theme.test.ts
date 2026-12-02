import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const root = new URL("./", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf-8"));
const approvedHash = "8734cbf072ba6444de26b368690ec27cd7f17ad562f9500d228f9cbf009eb266";

describe("Koen Theme package", () => {
  it.each(["README.md", "PLUGIN_OVERVIEW.md"])(
    "%s states the manifest's BB and SDK compatibility bounds",
    (file) => {
      const documentation = readFileSync(new URL(file, root), "utf-8");
      expect(documentation).toContain(
        `BB \`${manifest.engines.bb}\` and Plugin SDK \`${manifest.engines.bbPluginSdk}\``,
      );
    },
  );

  it("keeps the installed plugin and theme identities and compatibility floors", () => {
    expect(manifest.name).toBe("bb-plugin-codex-inspired");
    expect(manifest.version).toBe("0.2.0");
    expect(manifest.engines).toEqual({ bb: ">=0.46", bbPluginSdk: ">=0.6.37 <0.7" });
    expect(manifest.bb.name).toBe("Koen Theme");
    expect(manifest.bb.description).toBe(
      "A neutral light and dark theme with Georgia reading typography, quiet inline code, and an Inter sidebar.",
    );
    expect(manifest.bb.themes).toEqual([
      {
        css: "./themes/codex-inspired.css",
        description:
          "Georgia for chat and Markdown document text, subtle inline code, Inter for the sidebar, and a neutral light and dark palette.",
        id: "codex-inspired",
        name: "Koen Theme",
      },
    ]);
  });

  it("resolves the approved stylesheet from the manifest's package-relative path", () => {
    const css = readFileSync(new URL(manifest.bb.themes[0].css, root));
    expect(createHash("sha256").update(css).digest("hex")).toBe(approvedHash);
  });

  it("documents the approved stylesheet checksum in the README", () => {
    const readme = readFileSync(new URL("README.md", root), "utf-8");
    expect(readme).toContain(`SHA256 \`${approvedHash}\``);
  });

  it("gives enabled buttons a separated keyboard-only focus outline", () => {
    const css = readFileSync(new URL(manifest.bb.themes[0].css, root), "utf-8");
    expect(css).toContain(
      ':is(button, [role="button"]):focus-visible:not(:disabled):not([aria-disabled="true"]) {',
    );
    expect(css).toContain("outline: 3px solid var(--ring);");
    expect(css).toContain("outline-offset: 3px;");
    expect(css).not.toMatch(/:focus(?!-visible)/u);
    expect(css).not.toContain("!important");
  });

  it("has no app, host, settings, or runtime dependencies", () => {
    expect(manifest.bb.server).toBe("./server.ts");
    expect(manifest.bb.skills).toEqual([]);
    for (const key of ["app", "host", "settings"]) {
      expect(manifest.bb).not.toHaveProperty(key);
    }
    expect(manifest.dependencies ?? {}).toEqual({});
  });

  it("ships the theme, source backend, and built backend metadata", () => {
    expect(manifest.files).toEqual([
      "server.ts",
      "dist/server.js",
      "dist/server.js.map",
      "dist/server.meta.json",
      "themes",
      "README.md",
      "PLUGIN_OVERVIEW.md",
    ]);
  });

  it("does not access the host API on activation or reload", async () => {
    const { default: plugin } = await import("./server.js");
    const untouchedHost = new Proxy({} as BbPluginApi, {
      get(_target, key) {
        throw new Error(`Unexpected host access: ${String(key)}`);
      },
      set(_target, key) {
        throw new Error(`Unexpected host write: ${String(key)}`);
      },
    });
    await plugin(untouchedHost);
    await plugin(untouchedHost);
  });
});
