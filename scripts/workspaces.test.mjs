import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import nodePath from "node:path";
import test from "node:test";

const { dirname, join } = nodePath;

const root = dirname(import.meta.dirname);
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
const workspaces = globSync(
  manifest.workspaces.map((path) => `${path}/package.json`),
  { cwd: root },
);

test("one root lock owns all named workspaces and their dependency overrides", () => {
  assert.deepEqual(manifest.workspaces, ["bb-plugin-*", "packages/*", "review-ui"]);
  assert.ok(existsSync(join(root, "bun.lock")));
  assert.match(
    readFileSync(join(root, "bunfig.toml"), "utf-8"),
    /\[install\]\s+linker = "isolated"/u,
  );
  const names = new Set();
  for (const path of workspaces) {
    const pkg = JSON.parse(readFileSync(join(root, path), "utf-8"));
    assert.ok(pkg.name, path);
    assert.ok(!names.has(pkg.name), `Duplicate workspace name ${pkg.name}`);
    names.add(pkg.name);
    assert.equal(existsSync(join(root, dirname(path), "bun.lock")), false, path);
    assert.equal(pkg.overrides, undefined, path);
    assert.equal(pkg.packageManager, undefined, path);
    assert.equal(pkg.engines?.bun, undefined, path);
    for (const group of ["dependencies", "devDependencies"]) {
      for (const dependency of Object.keys(pkg[group] ?? {})) {
        assert.ok(
          existsSync(join(root, dirname(path), "node_modules", dependency)),
          `${pkg.name} cannot resolve its declared ${dependency}`,
        );
      }
    }
  }
});

test("document and review consumers resolve the local source workspaces", () => {
  for (const [source, consumers] of [
    ["packages/markdown-document", ["bb-plugin-markdown-reader", "bb-plugin-tasks-plus"]],
    ["review-ui", ["bb-plugin-changes", "bb-plugin-github-insight"]],
  ]) {
    const shared = JSON.parse(readFileSync(join(root, source, "package.json"), "utf-8"));
    for (const consumer of consumers) {
      const pkg = JSON.parse(readFileSync(join(root, consumer, "package.json"), "utf-8"));
      assert.equal(pkg.dependencies[shared.name], "workspace:*");
      assert.equal(
        realpathSync(join(root, consumer, "node_modules", shared.name)),
        realpathSync(join(root, source)),
      );
      if (source === "review-ui") {
        assert.match(pkg.scripts?.build ?? "", /check-review-ui-css\.mjs/u, consumer);
      }
    }
    if (source === "review-ui") {
      assert.deepEqual(shared.bb?.pluginTailwindContent, [
        "**/*.{ts,tsx}",
        "!**/*.test.{ts,tsx}",
        "!node_modules/**",
      ]);
    }
  }
});

test("both pinned BB toolchains load patched Undici through npm's node-gyp", () => {
  for (const plugin of ["bb-plugin-mcp", "bb-plugin-pi-subagents-provider"]) {
    const require = createRequire(join(root, plugin, "package.json"));
    const bbRequire = createRequire(require.resolve("bb-app"));
    const npmRequire = createRequire(bbRequire.resolve("npm/package.json"));
    const nodeGypRequire = createRequire(npmRequire.resolve("node-gyp/package.json"));
    const { version } = nodeGypRequire("undici/package.json");
    assert.ok(Bun.semver.satisfies(version, ">=6.29.1 <7"), `${plugin} loads Undici ${version}`);
  }
});

test("Tasks keeps its explicit TypeScript 7 compiler alongside other workspace compilers", () => {
  const compiler = JSON.parse(
    readFileSync(
      join(root, "bb-plugin-tasks-plus/node_modules/typescript-7/package.json"),
      "utf-8",
    ),
  );
  assert.equal(compiler.name, "typescript");
  assert.equal(compiler.version, "7.0.2");
  const providerCompiler = JSON.parse(
    readFileSync(
      join(root, "bb-plugin-pi-subagents-provider/node_modules/typescript/package.json"),
      "utf-8",
    ),
  );
  assert.equal(providerCompiler.version, "5.9.3");
});
