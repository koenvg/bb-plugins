import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

describe("public SDK boundary", () => {
  it("imports no private BB packages or files outside this plugin", () => {
    const scan = experimental_scanPublicSdkOnly(import.meta.dirname, {
      allow: [
        /^vitest$/u,
        /^react$/u,
        /^react-markdown$/u,
        /^@hugeicons\/(?:react|core-free-icons\/[A-Za-z0-9]+Icon)$/u,
        /^react-dom\/client$/u,
        /^@testing-library\/(?:react|user-event)$/u,
        /^vite$/u,
        /^@get-bb\/plugin-sdk\/testing$/u,
      ],
    });
    expect(scan.files).toContain("server.ts");
    expect(scan.files).toContain("app.tsx");
    expect(scan.files).toContain("preview/server.ts");
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});
