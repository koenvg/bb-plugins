import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it } from "vitest";

const { dirname, join } = nodePath;
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const script = join(pluginRoot, "scripts/check-installed-globs.mjs");
const piRequire = createRequire(
  realpathSync(join(pluginRoot, "node_modules/@earendil-works/pi-coding-agent/package.json")),
);
const minimatchSource = dirname(piRequire.resolve("minimatch/package.json"));
const minimatchRequire = createRequire(join(minimatchSource, "package.json"));
const matcherSource = dirname(
  minimatchRequire.resolve("@isaacs/nonrecursive-glob-match/package.json"),
);
const braceSource = dirname(minimatchRequire.resolve("brace-expansion/package.json"));
const balancedSource = dirname(
  createRequire(join(braceSource, "package.json")).resolve("balanced-match/package.json"),
);
let fixture: string;
let minimatchDir: string;
let braceDir: string;
const json = function json(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const run = function run(cwd: string) {
  return spawnSync("bun", [script], {
    cwd,
    encoding: "utf-8",
    maxBuffer: 64 * 1024,
    timeout: 10_000,
  });
};
beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "quota-installed-globs-")));
  json(join(fixture, "package.json"), { name: "synthetic-quota", type: "module" });
  const piDir = join(fixture, "node_modules/@earendil-works/pi-coding-agent");
  json(join(piDir, "package.json"), {
    exports: { ".": { import: "./index.js" } },
    name: "@earendil-works/pi-coding-agent",
    type: "module",
  });
  writeFileSync(join(piDir, "index.js"), 'throw new Error("The guard must not load Pi");');
  // Small offline fixture. Reuse real glob code, but synthesize package versions
  // and nested placement. A separate clean-install probe verifies actual 5.0.9.
  minimatchDir = join(piDir, "node_modules/minimatch");
  cpSync(minimatchSource, minimatchDir, { recursive: true });
  cpSync(matcherSource, join(minimatchDir, "node_modules/@isaacs/nonrecursive-glob-match"), {
    recursive: true,
  });
  braceDir = join(minimatchDir, "node_modules/brace-expansion");
  cpSync(braceSource, braceDir, { recursive: true });
  cpSync(balancedSource, join(braceDir, "node_modules/balanced-match"), { recursive: true });
  // Fixed root minimatch decoy must not mask Pi's nested copy.
  const rootMinimatchDecoy = join(fixture, "node_modules/minimatch");
  json(join(rootMinimatchDecoy, "package.json"), {
    exports: { ".": "./index.js", "./package.json": "./package.json" },
    name: "minimatch",
    type: "module",
    version: "11.0.25",
  });
  writeFileSync(
    join(rootMinimatchDecoy, "index.js"),
    'throw new Error("Wrong minimatch instance");',
  );
  // Fixed decoys at both Quota and Pi roots must not mask minimatch's nested copy.
  for (const parent of [fixture, piDir]) {
    const decoy = join(parent, "node_modules/brace-expansion");
    json(join(decoy, "package.json"), {
      exports: { ".": "./index.js", "./package.json": "./package.json" },
      name: "brace-expansion",
      type: "module",
      version: "5.0.12",
    });
    writeFileSync(join(decoy, "index.js"), 'throw new Error("Wrong brace-expansion instance");');
  }
  json(join(fixture, "package-lock.json"), {
    lockfileVersion: 3,
    packages: {
      "node_modules/@earendil-works/pi-coding-agent/node_modules/minimatch/node_modules/brace-expansion":
        {
          version: "5.0.12",
        },
      "node_modules/brace-expansion": { version: "5.0.12" },
    },
  });
});
afterEach(() => {
  rmSync(fixture, { force: true, recursive: true });
});
it("passes the accepted installed production graph and ordinary glob behavior", () => {
  const result = run(pluginRoot);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Installed glob guard passed");
});
it("follows Pi's nested minimatch copy rather than either fixed root decoy", () => {
  const result = run(fixture);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(pathToFileURL(braceDir).href);
});
it.each([
  "10.2.6",
  "11.0.9",
  "11.0.10",
  "11.0.11",
  "11.0.13",
  "11.0.22",
  "11.0.24",
  "11.0.25-rc.1",
  "unknown",
])("rejects installed minimatch %s even when a fixed root decoy exists", (version) => {
  const path = join(minimatchDir, "package.json");
  json(path, { ...JSON.parse(readFileSync(path, "utf-8")), version });
  const result = run(fixture);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`installed ${version} at ${pathToFileURL(path).href}`);
  expect(result.stderr).toContain("requires stable >=11.0.25");
  expect(result.stderr).toContain("Parent lockfile edits or audit output are not proof");
  expect(result.stdout).toBe("");
});
it.each(["5.0.9", "5.0.10", "5.0.11", "5.0.12-rc.1", "unknown"])(
  "rejects installed %s even when the parent lockfile claims 5.0.12",
  (version) => {
    const path = join(braceDir, "package.json");
    json(path, { ...JSON.parse(readFileSync(path, "utf-8")), version });
    const result = run(fixture);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`installed ${version} at ${pathToFileURL(path).href}`);
    expect(result.stderr).toContain("requires stable >=5.0.12");
    expect(result.stderr).toContain("Parent lockfile edits or audit output are not proof");
    expect(result.stdout).toBe("");
    expect(readFileSync(join(fixture, "package-lock.json"), "utf-8")).toContain("5.0.12");
  },
);
it("fails when the installed Pi package is missing, with a retry command", () => {
  rmSync(join(fixture, "node_modules/@earendil-works/pi-coding-agent"), {
    recursive: true,
  });
  const result = run(fixture);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("@earendil-works/pi-coding-agent");
  expect(result.stderr).toContain("bun install --frozen-lockfile");
  expect(result.stderr).toContain("bun run check:installed-globs");
});
it("fails when a fixed-version package breaks ordinary brace expansion", () => {
  writeFileSync(join(braceDir, "dist/esm/index.js"), "export const expand = () => [];");
  const result = run(fixture);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Installed glob guard failed");
  expect(result.stdout).toBe("");
});
