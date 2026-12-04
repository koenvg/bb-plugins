import { describe, expect, it } from "vitest";
import { compareFilePaths } from "./file-order";

const expectBefore = (before: string, after: string): void => {
  expect(compareFilePaths(before, after)).toBeLessThan(0);
  expect(compareFilePaths(after, before)).toBeGreaterThan(0);
};

describe("compareFilePaths", () => {
  it("puts folders before files at every level", () => {
    expectBefore("src/ui/a.ts", "src/b.ts");
    expectBefore("src/ui/a.ts", "README.md");
    expectBefore("src/b.ts", "README.md");
  });

  it("sorts by name within a level", () => {
    expectBefore("src/a.ts", "src/b.ts");
    expectBefore("src/a.ts", "src/c.ts");
    expectBefore("src/b.ts", "src/c.ts");
  });

  it("puts a folder before a file with the same name", () => {
    expectBefore("foo/bar.ts", "foo");
  });

  it("treats equal paths as equal", () => {
    expect(compareFilePaths("src/a.ts", "src/a.ts")).toBe(0);
  });
});
