import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import test from "node:test";

const { dirname, join } = nodePath;

const repository = dirname(import.meta.dirname);
const localGitEnvVars = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf-8",
})
  .split(/\r?\n/u)
  .filter(Boolean);
const isolatedGitEnv = function isolatedGitEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of localGitEnvVars) {
    Reflect.deleteProperty(env, key);
  }
  return { ...env, ...overrides };
};
const sdk = "@get-bb/plugin-sdk";
const alias = "@get-bb/plugin-sdk-runtime";
const names = ["bb-plugin-alpha", "bb-plugin-beta"];
const json = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

const fixture = function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bb sdk ")));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = join(home, "owned checkout with spaces");
  const bin = join(home, "bin");
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(bin);
  if (existsSync(join(repository, "scripts/sdk.mjs"))) {
    copyFileSync(join(repository, "scripts/sdk.mjs"), join(root, "scripts/sdk.mjs"));
  }
  json(join(root, "package.json"), {
    private: true,
    scripts: { "check:review": "bun --no-install scripts/checks.mjs review" },
    workspaces: ["bb-plugin-*", "packages/*"],
  });
  for (const name of names) {
    mkdirSync(join(root, name));
    json(join(root, name, "package.json"), {
      bb: { app: "./app.tsx", name, server: "./server.ts" },
      dependencies: name === names[0] ? { [alias]: `npm:${sdk}@0.6.49` } : {},
      description: "Keep the complete manifest",
      devDependencies: { [sdk]: "0.6.49", sonner: "^1.7.4", unrelated: "1.0.0" },
      engines: { bb: ">=0.48 <0.49", bbPluginSdk: ">=0.6.49 <0.7", node: ">=26" },
      name,
      private: true,
      scripts: { build: "bb plugin build", test: "reviewed-test", typecheck: "reviewed-typecheck" },
    });
    json(join(root, name, "tsconfig.json"), { compilerOptions: { strict: true } });
    writeFileSync(
      join(root, name, "server.ts"),
      'import type { BbPluginApi } from "@get-bb/plugin-sdk";\n',
    );
    writeFileSync(
      join(root, name, "app.tsx"),
      'import type { BbPluginAppApi } from "@get-bb/plugin-sdk/app";\n',
    );
  }
  writeFileSync(join(root, "bun.lock"), "original root lock\n");
  writeFileSync(join(root, "configuration.json"), '{"enabled":false,"secret":"fixture"}\n');
  writeFileSync(join(root, "tasks.json"), '[{"id":"owned-fixture","state":"open"}]\n');
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  const tracePath = join(home, "commands.jsonl");
  const stub = `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const args = process.argv.slice(2);
const command = basename(process.argv[1]);
const options = JSON.parse(process.env.SDK_CASE);
const local = process.argv[1].includes("/node_modules/.bin/") && !process.env.BB_CLI;
appendFileSync(process.env.SDK_TRACE, JSON.stringify({ command, args, cwd: process.cwd(), local, bbCli: process.env.BB_CLI ?? null }) + "\\n");
const fail = (code, message) => { console.error(message); process.exit(code); };
if (command === "bb" && args.join(" ") === "--version") {
  console.log(local ? (options.localVersion ?? "0.48.0") : (options.bb ?? "0.48.1"));
} else if (command === "bb" && args[0] === "plugin" && args[1] === "types") {
  const path = args[2];
  const file = join(path, "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (typeof pkg.bb?.server !== "string") fail(32, "Plugin manifest requires a string bb.server");
  const target = (local ? options.localSdk : options.sdk) ?? "0.6.104";
  const tsconfig = join(path, "tsconfig.json");
  if (existsSync(join(path, "types/bb-plugin-sdk.d.ts")) ||
      existsSync(join(path, "types/bb-plugin-sdk-app.d.ts")) ||
      (existsSync(tsconfig) && readFileSync(tsconfig, "utf8").includes("types/bb-plugin-sdk"))) {
    fail(33, "Legacy vendored layout requires migration");
  }
  if (!pkg.bb || pkg.description !== "Keep the complete manifest" || !pkg.engines.node) {
    fail(34, "Projection lost complete manifest inputs");
  }
  const entry = join(path, pkg.bb.app);
  const contract = join(path, ".contracts/rpc.ts");
  const runtimeContract = existsSync(entry) &&
    readFileSync(entry, "utf8").includes('from "./.contracts/rpc.js"') &&
    existsSync(contract) && readFileSync(contract, "utf8").includes(
      'import { defineRpcContract } from "@get-bb/plugin-sdk"'
    );
  const sdkField = runtimeContract ? "dependencies" : "devDependencies";
  const otherField = runtimeContract ? "devDependencies" : "dependencies";
  if (args[3] === "--check") {
    console.log("pin=" + pkg[sdkField]?.["@get-bb/plugin-sdk"] + " host=" + target);
    if (options.diagnostic) fail(35, options.diagnostic);
    if (pkg[sdkField]?.["@get-bb/plugin-sdk"] !== target ||
        pkg[otherField]?.["@get-bb/plugin-sdk"] !== undefined || pkg.devDependencies.sonner !== "^2.0.7") {
      fail(12, "Official SDK and shim declarations need synchronization");
    }
    if (options.postcheckExit && path.startsWith(process.env.SDK_ROOT)) {
      fail(options.postcheckExit, "Official API diagnostic");
    }
  } else {
    if (options.diagnostic) fail(35, options.diagnostic);
    if (options.syncExit && path.startsWith(process.env.SDK_ROOT)) fail(options.syncExit, "Sync failed");
    pkg[sdkField] ??= {};
    pkg[sdkField]["@get-bb/plugin-sdk"] = target;
    delete pkg[otherField]?.["@get-bb/plugin-sdk"];
    pkg.devDependencies.sonner = "^2.0.7";
    if (options.unrelated) pkg.engines.bb = "*";
    writeFileSync(file, JSON.stringify(pkg, null, 2) + "\\n");
    console.log("Synchronized SDK " + target);
  }
} else if (command === "bb" && args[0] === "plugin" && args[1] === "build") {
  const code = local ? options.localBuildExit : options.buildExit;
  if (code) fail(code, "Build failed");
  console.log("Built selected plugin");
} else if (command === "bun" && args[0] === "install") {
  if (args.join(" ") !== "install --ignore-scripts" || process.env.NODE_ENV !== "development") {
    fail(91, "Unsafe dependency reconciliation");
  }
  writeFileSync(join(process.cwd(), "bun.lock"), "reconciled root lock\\n");
  if (options.installExit) fail(options.installExit, "Dependency reconciliation failed");
} else if (command === "bun" && args.slice(0, 3).join(" ") === "--no-install run check:review") {
  if (options.reviewExit) fail(options.reviewExit, "Review validation failed");
  const evidence = args[args.indexOf("--evidence") + 1];
  mkdirSync(evidence);
  writeFileSync(join(evidence, "summary.json"), '{"passed":true}\\n');
} else if (command === "bun" && args[0] === "--no-install" && args[1] === "run") {
  if (options.sharedExit) fail(options.sharedExit, "Shared prerequisite failed");
  console.log("Shared prerequisite passed");
} else if (command === "sqlite3" && args[0] === "--version") {
  console.log("3.fixture");
} else {
  fail(99, "Forbidden external command: " + command + " " + args.join(" "));
}
`;
  for (const name of ["bb", "bun", "sqlite3"]) {
    writeFileSync(join(bin, name), stub, { mode: 0o755 });
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf-8", env: isolatedGitEnv() }).trim();
  git("init", "--quiet");
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=SDK fixture",
      "-c",
      "user.email=sdk@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    );
  };
  commit();
  return {
    align(extra = []) {
      return ["align", "--owned-checkout", root, "--package", names[0], ...extra];
    },
    apply(extra = []) {
      return this.align(["--apply", "--evidence", join(home, "review evidence"), ...extra]);
    },
    commit,
    git,
    home,
    json,
    manifest(name = names[0]) {
      return JSON.parse(readFileSync(join(root, name, "package.json"), "utf-8"));
    },
    pinCli(name = names[0], version = "0.48.0") {
      const pkg = this.manifest(name);
      pkg.devDependencies["bb-app"] = version;
      json(join(root, name, "package.json"), pkg);
      const directory = join(root, name, "node_modules/.bin");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "bb"), stub, { mode: 0o755 });
    },
    preserved() {
      assert.equal(this.read("configuration.json"), '{"enabled":false,"secret":"fixture"}\n');
      assert.equal(this.read("tasks.json"), '[{"id":"owned-fixture","state":"open"}]\n');
      assert.deepEqual(
        this.trace()
          .filter(({ command }) => command === "bb")
          .map(({ args }) => (args[0] === "--version" ? "version" : args.slice(0, 2).join(" ")))
          .filter((action) => !["version", "plugin types", "plugin build"].includes(action)),
        [],
      );
    },
    read(path) {
      return readFileSync(join(root, path), "utf-8");
    },
    root,
    run(args, options = {}, cwd = root) {
      const child = spawnSync(
        process.execPath,
        ["--no-install", join(root, "scripts/sdk.mjs"), ...args],
        {
          cwd,
          encoding: "utf-8",
          env: isolatedGitEnv({
            BB_CLI: join(bin, "bb"),
            PATH: `${bin}:${process.env.PATH}`,
            SDK_CASE: JSON.stringify(options),
            SDK_ROOT: root,
            SDK_TRACE: tracePath,
          }),
          timeout: 30_000,
        },
      );
      return { ...child, report: child.stdout.trim() ? JSON.parse(child.stdout) : null };
    },
    trace() {
      return existsSync(tracePath)
        ? readFileSync(tracePath, "utf-8").trim().split("\n").map(JSON.parse)
        : [];
    },
  };
};

const runtimeContract = function runtimeContract(f) {
  writeFileSync(
    join(f.root, names[0], "app.tsx"),
    'import { contract } from "./.contracts/rpc.js";\nexport { contract };\n',
  );
  mkdirSync(join(f.root, names[0], ".contracts"));
  writeFileSync(
    join(f.root, names[0], ".contracts/rpc.ts"),
    'import { defineRpcContract } from "@get-bb/plugin-sdk";\nexport const contract = defineRpcContract({});\n',
  );
};

const success = function success(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.report.error, null);
};

test("audit retains matching official diagnostics and committed checkout identity without writes", (t) => {
  const f = fixture(t);
  for (const name of names) {
    const pkg = f.manifest(name);
    pkg.devDependencies[sdk] = "0.6.104";
    pkg.devDependencies.sonner = "^2.0.7";
    if (pkg.dependencies[alias]) {
      pkg.dependencies[alias] = `npm:${sdk}@0.6.104`;
    }
    f.json(join(f.root, name, "package.json"), pkg);
  }
  f.commit();
  const result = f.run(["audit"]);
  success(result);
  const [checkout] = result.report.checkouts;
  assert.equal(checkout.path, f.root);
  assert.equal(checkout.head, f.git("rev-parse", "HEAD"));
  assert.equal(checkout.dirty, false);
  assert.deepEqual(
    checkout.packages.map(({ directory, status }) => [directory, status]),
    names.map((name) => [name, "current"]),
  );
  assert.equal(checkout.packages[0].committed.sdk, "0.6.104");
  assert.equal(checkout.packages[0].official.exitCode, 0);
  assert.equal(checkout.packages[0].official.stdout, "pin=0.6.104 host=0.6.104\n");
  assert.equal(checkout.packages[0].official.stderr, "");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.read("bun.lock"), "original root lock\n");
  f.preserved();
});

test("host change is reported before installation and is not classified as harmless", (t) => {
  const f = fixture(t);
  const result = f.run(["audit", "--package", names[0]], { sdk: "0.6.105" });
  assert.equal(result.status, 1);
  const [pkg] = result.report.checkouts[0].packages;
  assert.equal(pkg.directory, names[0]);
  assert.equal(pkg.name, names[0]);
  assert.equal(pkg.committed.runtimeAlias, `npm:${sdk}@0.6.49`);
  assert.equal(pkg.status, "needs-attention");
  assert.equal(pkg.official.exitCode, 12);
  assert.equal(pkg.official.stdout, "pin=0.6.49 host=0.6.105\n");
  assert.equal(pkg.official.stderr, "Official SDK and shim declarations need synchronization\n");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.deepEqual(
    f.trace().map(({ command }) => command),
    ["bb", "bb"],
  );
  f.preserved();
});

test("preview projects SDK, shim and existing alias changes without checkout writes", (t) => {
  const f = fixture(t);
  const result = f.run(["align", "--package", names[0]]);
  success(result);
  assert.equal(result.report.kind, "preview");
  assert.equal(result.report.lockfile, "resolution-required-on-apply");
  assert.deepEqual(result.report.projections[0].changes, [
    { field: `dependencies.${alias}`, from: `npm:${sdk}@0.6.49`, to: `npm:${sdk}@0.6.104` },
    { field: `devDependencies.${sdk}`, from: "0.6.49", to: "0.6.104" },
    { field: "devDependencies.sonner", from: "^1.7.4", to: "^2.0.7" },
  ]);
  assert.equal(result.report.checkouts[0].packages[0].official.exitCode, 12);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.read("bun.lock"), "original root lock\n");
  assert.equal(f.manifest().devDependencies[sdk], "0.6.49");
  assert.equal(
    f.trace().some(({ command }) => command === "bun"),
    false,
  );
  const projection = f.trace().find(({ args }) => args[1] === "types" && args.length === 3);
  assert.equal(projection.args[2].startsWith(f.root), false);
  assert.equal(existsSync(projection.args[2]), false);
  assert.equal(
    result.report.stages.every(({ status }) => status === "skipped"),
    true,
  );
  f.preserved();
});

for (const initialGroup of ["dependencies", "devDependencies"]) {
  test(`transitive runtime contract preserves SDK placement from ${initialGroup} in preview and apply`, (t) => {
    const f = fixture(t);
    runtimeContract(f);
    const original = f.manifest();
    if (initialGroup === "dependencies") {
      original.dependencies[sdk] = original.devDependencies[sdk];
      Reflect.deleteProperty(original.devDependencies, sdk);
      f.json(join(f.root, names[0], "package.json"), original);
    }
    f.commit();
    const preview = f.run(["align", "--package", names[0]]);
    success(preview);
    const expected = [
      {
        field: `dependencies.${sdk}`,
        from: initialGroup === "dependencies" ? "0.6.49" : null,
        to: "0.6.104",
      },
      { field: `dependencies.${alias}`, from: `npm:${sdk}@0.6.49`, to: `npm:${sdk}@0.6.104` },
      ...(initialGroup === "devDependencies"
        ? [{ field: `devDependencies.${sdk}`, from: "0.6.49", to: null }]
        : []),
      { field: "devDependencies.sonner", from: "^1.7.4", to: "^2.0.7" },
    ];
    assert.deepEqual(preview.report.projections[0].changes, expected);
    assert.equal(preview.report.projections[0].declarations.sdk, "0.6.104");
    assert.equal(f.git("status", "--porcelain"), "");
    assert.deepEqual(f.manifest(), original);
    const applied = f.run(f.apply());
    success(applied);
    assert.deepEqual(applied.report.projections[0].changes, expected);
    original.dependencies[sdk] = "0.6.104";
    original.dependencies[alias] = `npm:${sdk}@0.6.104`;
    Reflect.deleteProperty(original.devDependencies, sdk);
    original.devDependencies.sonner = "^2.0.7";
    assert.deepEqual(f.manifest(), original);
    assert.equal(
      applied.report.stages.every(({ status }) => status === "passed"),
      true,
    );
    f.preserved();
  });
}

test("runtime contract SDK in dependencies still rejects an unsupported engine before writes", (t) => {
  const f = fixture(t);
  runtimeContract(f);
  const pkg = f.manifest();
  pkg.dependencies[sdk] = pkg.devDependencies[sdk];
  Reflect.deleteProperty(pkg.devDependencies, sdk);
  pkg.engines.bbPluginSdk = ">=0.7";
  f.json(join(f.root, names[0], "package.json"), pkg);
  f.commit();
  const result = f.run(f.apply());
  assert.equal(result.status, 1);
  assert.match(result.report.error, /Unsupported engine bbPluginSdk.*0\.6\.104/u);
  assert.equal(result.report.projections[0].declarations.sdk, "0.6.104");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(
    f.trace().some(({ command }) => command === "bun"),
    false,
  );
  f.preserved();
});

for (const kind of ["file", "directory"]) {
  test(`projection rejects a transitive source ${kind} symlink without checkout writes`, (t) => {
    const f = fixture(t);
    runtimeContract(f);
    const directory = join(f.root, names[0], ".contracts");
    const foreign = join(f.home, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "rpc.ts"), readFileSync(join(directory, "rpc.ts")));
    if (kind === "file") {
      rmSync(join(directory, "rpc.ts"));
      symlinkSync(join(foreign, "rpc.ts"), join(directory, "rpc.ts"));
    } else {
      rmSync(directory, { recursive: true });
      symlinkSync(foreign, directory);
    }
    f.commit();
    const result = f.run(f.apply());
    assert.equal(result.status, 1);
    assert.match(result.report.error, /Projection input must be a regular owned file/u);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(f.read("bun.lock"), "original root lock\n");
    assert.equal(
      f.trace().some(({ command }) => command === "bun"),
      false,
    );
    f.preserved();
  });
}

test("projection omits dependency and build cache trees", (t) => {
  const f = fixture(t);
  runtimeContract(f);
  const foreign = join(f.home, "foreign.ts");
  writeFileSync(foreign, "Do not copy dependency or generated inputs\n");
  for (const cache of ["node_modules", "dist", "build", "coverage", ".cache", ".turbo"]) {
    mkdirSync(join(f.root, names[0], cache));
    symlinkSync(foreign, join(f.root, names[0], cache, "input.ts"));
  }
  f.commit();
  const result = f.run(["align", "--package", names[0]]);
  success(result);
  assert.equal(result.report.projections[0].declarations.sdk, "0.6.104");
  assert.equal(f.git("status", "--porcelain"), "");
  f.preserved();
});

test("explicit apply fixes ordinary drift, reconciles once and validates only selected packages", (t) => {
  const f = fixture(t);
  const original = f.manifest();
  const unselected = f.read(`${names[1]}/package.json`);
  const result = f.run(f.apply());
  success(result);
  assert.equal(result.report.kind, "apply");
  assert.equal(result.report.checkouts[0].dirty, false);
  assert.equal(result.report.checkouts[0].packages[0].official.exitCode, 12);
  original.dependencies[alias] = `npm:${sdk}@0.6.104`;
  original.devDependencies[sdk] = "0.6.104";
  original.devDependencies.sonner = "^2.0.7";
  assert.deepEqual(f.manifest(), original);
  assert.equal(f.read(`${names[1]}/package.json`), unselected);
  assert.equal(f.read("bun.lock"), "reconciled root lock\n");
  assert.equal(f.git("diff", "--name-only"), `${names[0]}/package.json\nbun.lock`);
  assert.equal(
    result.report.stages.every(({ status }) => status === "passed"),
    true,
  );
  assert.deepEqual(
    f
      .trace()
      .filter(({ command }) => command === "bun")
      .map(({ args, cwd }) => ({ args, cwd })),
    [
      { args: ["install", "--ignore-scripts"], cwd: f.root },
      {
        args: [
          "--no-install",
          "run",
          "check:review",
          "--evidence",
          join(f.home, "review evidence"),
          "--package",
          names[0],
        ],
        cwd: f.root,
      },
    ],
  );
  assert.deepEqual(
    f
      .trace()
      .filter(({ args }) => args[1] === "build")
      .map(({ args }) => args),
    [["plugin", "build", join(f.root, names[0])]],
  );
  assert.match(result.report.diff, /reconciled root lock/u);
  assert.match(result.report.diff, /0\.6\.104/u);
  assert.equal(
    JSON.parse(readFileSync(join(f.home, "review evidence/summary.json"), "utf-8")).passed,
    true,
  );
  f.preserved();
});

test("multiple selections are all projected and admitted before any real writes", (t) => {
  const f = fixture(t);
  const pkg = f.manifest(names[1]);
  pkg.engines.bbPluginSdk = ">=0.7";
  f.json(join(f.root, names[1], "package.json"), pkg);
  f.commit();
  const result = f.run(f.apply(["--package", names[1]]));
  assert.equal(result.status, 1);
  assert.match(result.report.error, /engine.*bbPluginSdk/iu);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(
    f
      .trace()
      .some(({ args }) => args[1] === "types" && args.length === 3 && args[2].startsWith(f.root)),
    false,
  );
  assert.equal(
    f.trace().some(({ command }) => command === "bun"),
    false,
  );
  f.preserved();
});

for (const [options, message] of [
  [{ bb: "0.49.0" }, /engine.*bb/iu],
  [{ diagnostic: "SDK API is incompatible" }, /projection/iu],
  [{ unrelated: true }, /unrelated|engines/iu],
]) {
  test(`preflight blocks without writes for ${JSON.stringify(options)}`, (t) => {
    const f = fixture(t);
    const result = f.run(f.apply(), options);
    assert.equal(result.status, 1);
    assert.match(result.report.error, message);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(f.read("bun.lock"), "original root lock\n");
    assert.equal(
      f.trace().some(({ command }) => command === "bun"),
      false,
    );
    f.preserved();
  });
}

for (const input of ["sentinel", "tsconfig"]) {
  test(`projection retains ${input} migration inputs`, (t) => {
    const f = fixture(t);
    if (input === "sentinel") {
      mkdirSync(join(f.root, names[0], "types"));
      writeFileSync(join(f.root, names[0], "types/bb-plugin-sdk.d.ts"), "legacy declaration\n");
    } else {
      f.json(join(f.root, names[0], "tsconfig.json"), {
        compilerOptions: { paths: { [sdk]: ["./types/bb-plugin-sdk.d.ts"] } },
      });
    }
    f.commit();
    const result = f.run(["align", "--package", names[0]]);
    assert.equal(result.status, 1);
    assert.match(result.report.error, /projection/iu);
    assert.equal(result.report.projections[0].official.exitCode, 33);
    assert.equal(
      result.report.projections[0].official.stderr,
      "Legacy vendored layout requires migration\n",
    );
    assert.equal(f.git("status", "--porcelain"), "");
    f.preserved();
  });
}

for (const [options, failed, changed] of [
  [{ syncExit: 36 }, `sync:${names[0]}`, ""],
  [{ installExit: 37 }, "lockfile", `${names[0]}/package.json\nbun.lock`],
  [{ postcheckExit: 38 }, `postcheck:${names[0]}`, `${names[0]}/package.json\nbun.lock`],
  [{ reviewExit: 39 }, "review", `${names[0]}/package.json\nbun.lock`],
  [{ buildExit: 40 }, `build:${names[0]}`, `${names[0]}/package.json\nbun.lock`],
]) {
  test(`apply preserves failed ${failed} and partial changes without recovery`, (t) => {
    const f = fixture(t);
    const result = f.run(f.apply(), options);
    assert.equal(result.status, 1);
    assert.match(result.report.error, /failed/iu);
    const index = result.report.stages.findIndex(({ id }) => id === failed);
    assert.notEqual(index, -1);
    assert.equal(result.report.stages[index].status, "failed");
    assert.equal(result.report.stages[index].result.exitCode, Object.values(options)[0]);
    assert.equal(
      result.report.stages.slice(index + 1).every(({ status }) => status === "skipped"),
      true,
    );
    assert.equal(f.git("diff", "--name-only"), changed);
    assert.equal(
      f.trace().filter(({ command, args }) => command === "bun" && args[0] === "install").length,
      failed.startsWith("sync:") ? 0 : 1,
    );
    f.preserved();
  });
}

test("invalid, duplicate, missing, escaping and foreign apply authority never writes", (t) => {
  const f = fixture(t);
  for (const args of [
    ["align"],
    ["align", "--apply", "--package", names[0]],
    ["align", "--package"],
    f.apply(["--all-worktrees"]),
    f.apply(["--package", names[0]]),
    [
      "align",
      "--owned-checkout",
      f.home,
      "--apply",
      "--evidence",
      join(f.home, "evidence"),
      "--package",
      names[0],
    ],
    ...[
      "bb-plugin-missing",
      "../bb-plugin-alpha",
      "bb-plugin-beta/../bb-plugin-alpha",
      join(f.root, names[0]),
    ].map((name) => [
      "align",
      "--owned-checkout",
      f.root,
      "--apply",
      "--evidence",
      join(f.home, "evidence"),
      "--package",
      name,
    ]),
  ]) {
    const result = f.run(args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(typeof result.report.error, "string");
    assert.equal(f.git("status", "--porcelain"), "");
  }
  assert.equal(
    f.trace().some(({ command }) => command === "bun"),
    false,
  );
  assert.equal(
    f.trace().some(({ args }) => args[1] === "types" && args.length === 3),
    false,
  );
  f.preserved();
});

for (const dirty of ["tracked", "untracked", "git-operation"]) {
  test(`apply rejects ${dirty} checkout state`, (t) => {
    const f = fixture(t);
    if (dirty === "tracked") {
      writeFileSync(join(f.root, "tasks.json"), "keep dirty data\n");
    }
    if (dirty === "untracked") {
      writeFileSync(join(f.root, "untracked.txt"), "keep untracked data\n");
    }
    if (dirty === "git-operation") {
      writeFileSync(join(f.root, ".git/MERGE_HEAD"), `${f.git("rev-parse", "HEAD")}\n`);
    }
    const before = f.git("status", "--porcelain");
    const result = f.run(f.apply());
    assert.equal(result.status, 1);
    assert.match(result.report.error, /clean|Git operation/iu);
    assert.equal(f.git("status", "--porcelain"), before);
    assert.equal(f.read("bun.lock"), "original root lock\n");
    assert.equal(
      f.trace().some(({ command }) => command === "bun"),
      false,
    );
    if (dirty === "tracked") {
      assert.equal(f.read("tasks.json"), "keep dirty data\n");
    } else {
      f.preserved();
    }
  });
}

test("all-worktree audit reports dirty and missing worktrees but apply leaves them untouched", (t) => {
  const f = fixture(t);
  const other = join(f.home, "other thread checkout");
  const missing = join(f.home, "missing checkout");
  f.git("worktree", "add", "--quiet", "--detach", other, "HEAD");
  f.git("worktree", "add", "--quiet", "--detach", missing, "HEAD");
  rmSync(missing, { recursive: true });
  writeFileSync(join(other, "tasks.json"), "other thread work\n");
  const otherManifest = readFileSync(join(other, names[0], "package.json"), "utf-8");
  const audit = f.run(["audit", "--all-worktrees"]);
  assert.equal(audit.status, 1);
  assert.equal(audit.report.checkouts.length, 3);
  assert.equal(audit.report.checkouts.find(({ path }) => path === other).dirty, true);
  assert.match(audit.report.checkouts.find(({ path }) => path === missing).error, /ENOENT/u);
  success(f.run(f.apply()));
  assert.equal(readFileSync(join(other, names[0], "package.json"), "utf-8"), otherManifest);
  assert.equal(readFileSync(join(other, "bun.lock"), "utf-8"), "original root lock\n");
  assert.equal(readFileSync(join(other, "tasks.json"), "utf-8"), "other thread work\n");
  const foreign = f.run(f.apply(), {}, other);
  assert.equal(foreign.status, 1);
  assert.match(foreign.report.error, /current|owned/iu);
  f.preserved();
});

test("multiple selected packages align without inventing a runtime alias", (t) => {
  const f = fixture(t);
  success(f.run(f.apply(["--package", names[1]])));
  assert.equal(f.manifest(names[1]).devDependencies[sdk], "0.6.104");
  assert.deepEqual(f.manifest(names[1]).dependencies, {});
  const trace = f.trace();
  const synchronizations = trace.filter(({ args }) => args[1] === "types" && args.length === 3);
  assert.deepEqual(
    synchronizations.map(({ args }) => args[2].startsWith(f.root)),
    [false, false, true, true],
  );
  assert.equal(
    trace.filter(({ command, args }) => command === "bun" && args[0] === "install").length,
    1,
  );
  assert.deepEqual(
    trace.filter(({ args }) => args[1] === "build").map(({ args }) => args[2]),
    names.map((name) => join(f.root, name)),
  );
  f.preserved();
});

test("missing required engine range blocks before writes", (t) => {
  const f = fixture(t);
  const pkg = f.manifest();
  delete pkg.engines.bb;
  f.json(join(f.root, names[0], "package.json"), pkg);
  f.commit();
  const result = f.run(f.apply());
  assert.equal(result.status, 1);
  assert.match(result.report.error, /engine bb/u);
  assert.equal(f.git("status", "--porcelain"), "");
  f.preserved();
});

for (const fail of [false, true]) {
  test(`document consumer runs required local prerequisites before review and builds, failure=${fail}`, (t) => {
    const f = fixture(t);
    const pkg = f.manifest();
    pkg.dependencies["@bb-plugins/markdown-document"] = "workspace:*";
    f.json(join(f.root, names[0], "package.json"), pkg);
    f.git("mv", names[0], "bb-plugin-tasks-plus");
    mkdirSync(join(f.root, "packages/markdown-document"), { recursive: true });
    f.json(join(f.root, "packages/markdown-document/package.json"), {
      name: "@bb-plugins/markdown-document",
      scripts: { build: "reviewed-build", test: "reviewed-tests", typecheck: "reviewed-typecheck" },
    });
    f.commit();
    const result = f.run(
      [
        "align",
        "--owned-checkout",
        f.root,
        "--package",
        "bb-plugin-tasks-plus",
        "--apply",
        "--evidence",
        join(f.home, "review evidence"),
      ],
      fail ? { sharedExit: 45 } : {},
    );
    assert.equal(result.status, fail ? 1 : 0);
    const ids = result.report.stages.map(({ id, status }) => [id, status]);
    assert.deepEqual(ids, [
      ["sync:bb-plugin-tasks-plus", "passed"],
      ["lockfile", "passed"],
      ["postcheck:bb-plugin-tasks-plus", "passed"],
      ["sqlite", "passed"],
      ["shared:build", fail ? "failed" : "passed"],
      ["shared:test", fail ? "skipped" : "passed"],
      ["shared:typecheck", fail ? "skipped" : "passed"],
      ["review", fail ? "skipped" : "passed"],
      ["build:bb-plugin-tasks-plus", fail ? "skipped" : "passed"],
    ]);
    if (!fail) {
      assert.deepEqual(
        f
          .trace()
          .filter(({ cwd }) => cwd.endsWith("packages/markdown-document"))
          .map(({ args }) => args),
        [
          ["--no-install", "run", "build"],
          ["--no-install", "run", "test", "--maxWorkers=1"],
          ["--no-install", "run", "typecheck"],
        ],
      );
    }
    f.preserved();
  });
}

test("apply rejects evidence inside any checkout and preserves existing evidence", (t) => {
  const f = fixture(t);
  const existing = join(f.home, "existing evidence");
  mkdirSync(existing);
  writeFileSync(join(existing, "keep"), "retain evidence\n");
  const other = join(f.home, "other source");
  f.git("worktree", "add", "--quiet", "--detach", other, "HEAD");
  for (const evidence of [join(f.root, "evidence"), join(other, "evidence"), existing]) {
    const result = f.run([
      "align",
      "--owned-checkout",
      f.root,
      "--package",
      names[0],
      "--apply",
      "--evidence",
      evidence,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.report.error, /outside|new directory/u);
  }
  assert.equal(readFileSync(join(existing, "keep"), "utf-8"), "retain evidence\n");
  assert.equal(f.git("status", "--porcelain"), "");
  f.preserved();
});

test("legacy worktree audit retains dirty identity and pin diagnostics without writes", (t) => {
  const f = fixture(t);
  const current = f.git("rev-parse", "HEAD");
  f.json(join(f.root, "package.json"), { private: true });
  const pkg = f.manifest();
  pkg.name = "@legacy/tasks";
  pkg.devDependencies[sdk] = "0.6.15";
  f.json(join(f.root, names[0], "package.json"), pkg);
  f.commit();
  const legacyHead = f.git("rev-parse", "HEAD");
  f.git("checkout", current, "--", "package.json", `${names[0]}/package.json`);
  f.commit();
  const other = join(f.home, "legacy checkout");
  f.git("worktree", "add", "--quiet", "--detach", other, legacyHead);
  writeFileSync(join(other, "tasks.json"), "legacy thread work\n");
  writeFileSync(join(other, "untracked.txt"), "legacy untracked work\n");
  const before = f.git("-C", other, "diff", "--binary");
  const status = f.git("-C", other, "status", "--porcelain=v1", "--untracked-files=all");
  const audit = f.run(["audit", "--all-worktrees"]);
  assert.equal(audit.status, 1);
  assert.equal(audit.report.error, null);
  const checkout = audit.report.checkouts.find(({ path }) => path === other);
  assert.equal(checkout.error, undefined);
  assert.equal(checkout.head, legacyHead);
  assert.equal(checkout.dirty, true);
  assert.equal(checkout.status.trim(), status);
  assert.deepEqual(
    checkout.packages.map(({ directory, name }) => [directory, name]),
    [
      [names[0], "@legacy/tasks"],
      [names[1], names[1]],
    ],
  );
  const [observed] = checkout.packages;
  assert.equal(observed.committed.sdk, "0.6.15");
  assert.equal(observed.declarations.sdk, "0.6.15");
  assert.equal(observed.status, "needs-attention");
  assert.equal(observed.official.exitCode, 12);
  assert.equal(observed.official.stdout, "pin=0.6.15 host=0.6.104\n");
  assert.equal(
    observed.official.stderr,
    "Official SDK and shim declarations need synchronization\n",
  );
  assert.equal(f.git("-C", other, "diff", "--binary"), before);
  assert.equal(f.git("-C", other, "status", "--porcelain=v1", "--untracked-files=all"), status);
  assert.equal(readFileSync(join(other, "untracked.txt"), "utf-8"), "legacy untracked work\n");
  assert.equal(readFileSync(join(other, "bun.lock"), "utf-8"), "original root lock\n");
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(
    f
      .trace()
      .every(
        ({ command, args }) =>
          command === "bb" && (args[0] === "--version" || args[3] === "--check"),
      ),
    true,
  );
  f.preserved();
});

test("legacy root refuses preview and apply before synchronization or dependency writes", (t) => {
  const f = fixture(t);
  f.json(join(f.root, "package.json"), { private: true });
  f.commit();
  for (const args of [["align", "--package", names[0]], f.apply()]) {
    const result = f.run(args);
    assert.equal(result.status, 1);
    assert.match(result.report.error, /Missing workspaces/u);
    assert.deepEqual(result.report.projections, []);
    assert.deepEqual(result.report.stages, []);
  }
  assert.deepEqual(
    f.trace().map(({ command, args }) => [command, args]),
    [
      ["bb", ["--version"]],
      ["bb", ["--version"]],
    ],
  );
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.read("bun.lock"), "original root lock\n");
  assert.equal(existsSync(join(f.home, "review evidence")), false);
  f.preserved();
});

for (const server of [undefined, 42]) {
  test(`official boundary rejects bb.server=${server} without checkout writes`, (t) => {
    const f = fixture(t);
    const pkg = f.manifest();
    if (server === undefined) {
      delete pkg.bb.server;
    } else {
      pkg.bb.server = server;
    }
    f.json(join(f.root, names[0], "package.json"), pkg);
    f.commit();
    const result = f.run(f.apply());
    assert.equal(result.status, 1);
    assert.match(result.report.error, /Official projection failed/u);
    assert.equal(result.report.checkouts[0].packages[0].official.exitCode, 32);
    assert.equal(result.report.projections[0].official.exitCode, 32);
    assert.equal(
      result.report.projections[0].official.stderr,
      "Plugin manifest requires a string bb.server\n",
    );
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(f.read("bun.lock"), "original root lock\n");
    assert.equal(
      f.trace().some(({ command }) => command === "bun"),
      false,
    );
    assert.equal(
      f
        .trace()
        .some(({ args }) => args[1] === "types" && args.length === 3 && args[2].startsWith(f.root)),
      false,
    );
    f.preserved();
  });
}

test("audit reports malformed declared workspaces instead of assuming the legacy layout", (t) => {
  const f = fixture(t);
  for (const workspaces of [null, {}, "bb-plugin-*", [null], [""]]) {
    f.json(join(f.root, "package.json"), { private: true, workspaces });
    const before = f.git("diff", "--binary");
    const result = f.run(["audit"]);
    assert.equal(result.status, 1);
    assert.equal(result.report.checkouts[0].error, `Invalid workspaces in ${f.root}`);
    assert.deepEqual(result.report.checkouts[0].packages, []);
    assert.equal(f.git("diff", "--binary"), before);
  }
  assert.deepEqual(
    f.trace().map(({ command, args }) => [command, args]),
    Array.from({ length: 5 }, () => ["bb", ["--version"]]),
  );
  assert.equal(f.read("bun.lock"), "original root lock\n");
  f.preserved();
});

test("alignment detects a pinned package CLI SDK mismatch despite BB_CLI redirection", (t) => {
  const f = fixture(t);
  f.pinCli();
  f.pinCli(names[1]);
  f.commit();
  const unselected = f.read(`${names[1]}/package.json`);
  const result = f.run(f.apply(), { localSdk: "0.6.94" });
  assert.equal(result.status, 1);
  assert.equal(result.report.error, `Stage failed: local-postcheck:${names[0]}`);
  const stage = result.report.stages.find(({ id }) => id === `local-postcheck:${names[0]}`);
  assert.equal(stage.status, "failed");
  assert.equal(stage.result.exitCode, 12);
  assert.equal(stage.result.stdout, "pin=0.6.104 host=0.6.94\n");
  assert.equal(stage.result.stderr, "Official SDK and shim declarations need synchronization\n");
  assert.equal(
    result.report.stages.find(({ id }) => id === `postcheck:${names[0]}`).status,
    "passed",
  );
  assert.equal(result.report.stages.find(({ id }) => id === "review").status, "skipped");
  assert.equal(f.manifest().devDependencies["bb-app"], "0.48.0");
  assert.equal(f.manifest().devDependencies.unrelated, "1.0.0");
  assert.equal(f.read(`${names[1]}/package.json`), unselected);
  assert.equal(f.read("bun.lock"), "reconciled root lock\n");
  assert.equal(
    f.trace().some(({ args }) => args[1] === "build"),
    false,
  );
  f.preserved();
});

for (const localBuildExit of [0, 47]) {
  test(`alignment validates and builds with the selected package CLI, build exit=${localBuildExit}`, (t) => {
    const f = fixture(t);
    f.pinCli();
    f.pinCli(names[1], "0.48.9");
    f.commit();
    const unselected = f.read(`${names[1]}/package.json`);
    const result = f.run(f.apply(), { localBuildExit });
    assert.equal(result.status, localBuildExit ? 1 : 0);
    assert.equal(
      result.report.error,
      localBuildExit ? `Stage failed: local-build:${names[0]}` : null,
    );
    assert.deepEqual(
      result.report.stages
        .filter(({ packageCli }) => packageCli)
        .map(({ id, status }) => [id, status]),
      [
        [`local-cli-version:${names[0]}`, "passed"],
        [`local-postcheck:${names[0]}`, "passed"],
        [`local-build:${names[0]}`, localBuildExit ? "failed" : "passed"],
      ],
    );
    const localCommands = f.trace().filter(({ local }) => local);
    assert.deepEqual(
      localCommands.map(({ args }) => args),
      [
        ["--version"],
        ["plugin", "types", join(f.root, names[0]), "--check"],
        ["plugin", "build", join(f.root, names[0])],
      ],
    );
    assert.equal(
      localCommands.every(({ cwd, bbCli }) => cwd === join(f.root, names[0]) && bbCli === null),
      true,
    );
    assert.equal(
      f
        .trace()
        .filter(({ local }) => !local)
        .every(({ bbCli }) => bbCli !== null),
      true,
    );
    assert.equal(
      result.report.stages.find(({ id }) => id === `build:${names[0]}`).status,
      "passed",
    );
    assert.equal(
      result.report.stages.find(({ id }) => id === `local-build:${names[0]}`).result.exitCode,
      localBuildExit,
    );
    assert.equal(f.manifest().devDependencies["bb-app"], "0.48.0");
    assert.equal(f.read(`${names[1]}/package.json`), unselected);
    f.preserved();
  });
}

test("alignment rejects a package executable whose version differs from its bb-app pin", (t) => {
  const f = fixture(t);
  f.pinCli();
  f.commit();
  const result = f.run(f.apply(), { localVersion: "0.48.1" });
  assert.equal(result.status, 1);
  assert.equal(
    result.report.error,
    `Stage failed: local-cli-version:${names[0]}, expected bb-app 0.48.0, got 0.48.1`,
  );
  const stage = result.report.stages.find(({ id }) => id === `local-cli-version:${names[0]}`);
  assert.equal(stage.status, "failed");
  assert.equal(stage.result.exitCode, 0);
  assert.equal(stage.result.stdout, "0.48.1\n");
  assert.equal(
    result.report.stages.find(({ id }) => id === `local-postcheck:${names[0]}`).status,
    "skipped",
  );
  assert.equal(f.manifest().devDependencies["bb-app"], "0.48.0");
  f.preserved();
});

test("preview plans package CLI checks without executing or installing them", (t) => {
  const f = fixture(t);
  f.pinCli();
  f.commit();
  rmSync(join(f.root, names[0], "node_modules"), { recursive: true });
  const result = f.run(["align", "--package", names[0]]);
  success(result);
  assert.deepEqual(
    result.report.stages
      .filter(({ packageCli }) => packageCli)
      .map(({ id, status }) => [id, status]),
    [
      [`local-cli-version:${names[0]}`, "skipped"],
      [`local-postcheck:${names[0]}`, "skipped"],
      [`local-build:${names[0]}`, "skipped"],
    ],
  );
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.read("bun.lock"), "original root lock\n");
  assert.equal(
    f.trace().some(({ local, command }) => local || command === "bun"),
    false,
  );
  f.preserved();
});

test("fixture git and sdk subprocesses ignore caller local Git env vars and leave caller repo untouched", (t) => {
  const canary = realpathSync(mkdtempSync(join(tmpdir(), "bb sdk caller ")));
  t.after(() => rmSync(canary, { force: true, recursive: true }));
  const canaryGit = (...args) =>
    execFileSync("git", args, {
      cwd: canary,
      encoding: "utf-8",
      env: isolatedGitEnv(),
    }).trim();
  canaryGit("init", "--quiet", "-b", "main");
  writeFileSync(join(canary, "canary.txt"), "caller repo\n");
  canaryGit("add", "canary.txt");
  canaryGit(
    "-c",
    "user.name=Caller fixture",
    "-c",
    "user.email=caller@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "caller initial",
  );
  const canaryHead = canaryGit("rev-parse", "HEAD");
  const canaryGitDir = join(canary, ".git");
  const cases = [
    { GIT_DIR: canaryGitDir },
    {
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(canaryGitDir, "objects"),
      GIT_COMMON_DIR: canaryGitDir,
      GIT_INDEX_FILE: join(canaryGitDir, "index"),
      GIT_OBJECT_DIRECTORY: join(canaryGitDir, "objects"),
      GIT_PREFIX: "subdir/",
      GIT_WORK_TREE: canary,
    },
  ];
  for (const leaked of cases) {
    const saved = new Map();
    for (const [key, value] of Object.entries(leaked)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      const f = fixture(t);
      const fixtureHead = f.git("rev-parse", "HEAD");
      assert.notEqual(fixtureHead, canaryHead);
      const audit = f.run(["audit"]);
      assert.equal(audit.status, 1);
      assert.equal(audit.report.error, null);
      assert.equal(audit.report.checkouts[0].path, f.root);
      assert.equal(audit.report.checkouts[0].head, fixtureHead);
      assert.equal(audit.report.checkouts[0].dirty, false);
      const applied = f.run(f.apply());
      success(applied);
      assert.equal(f.git("diff", "--name-only"), `${names[0]}/package.json\nbun.lock`);
    } finally {
      for (const [key, previous] of saved) {
        if (previous === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = previous;
        }
      }
    }
    assert.equal(canaryGit("rev-parse", "HEAD"), canaryHead);
    assert.equal(canaryGit("rev-list", "--count", "HEAD"), "1");
    assert.equal(canaryGit("status", "--porcelain"), "");
    assert.equal(readFileSync(join(canary, "canary.txt"), "utf-8"), "caller repo\n");
  }
});

test("audit skips non-plugin workspaces with non-plugin bb metadata and preserves selection and symlink guards", (t) => {
  const f = fixture(t);
  f.json(join(f.root, "package.json"), {
    private: true,
    scripts: { "check:review": "bun --no-install scripts/checks.mjs review" },
    workspaces: ["bb-plugin-*", "packages/*", "review-ui"],
  });
  for (const name of names) {
    const pkg = f.manifest(name);
    pkg.devDependencies[sdk] = "0.6.104";
    pkg.devDependencies.sonner = "^2.0.7";
    if (pkg.dependencies[alias]) {
      pkg.dependencies[alias] = `npm:${sdk}@0.6.104`;
    }
    f.json(join(f.root, name, "package.json"), pkg);
  }
  mkdirSync(join(f.root, "review-ui"));
  f.json(join(f.root, "review-ui/package.json"), {
    bb: { pluginTailwindContent: ["**/*.{ts,tsx}"] },
    name: "@bb-plugins/review-ui",
    private: true,
  });
  f.commit();

  const audit = f.run(["audit"]);
  success(audit);
  const [checkout] = audit.report.checkouts;
  assert.deepEqual(
    checkout.packages.map(({ directory, status }) => [directory, status]),
    names.map((name) => [name, "current"]),
  );
  assert.equal(
    f.trace().some(({ args }) => args.some((arg) => arg.includes("review-ui"))),
    false,
  );

  for (const args of [
    ["audit", "--package", "review-ui"],
    ["align", "--package", "review-ui"],
  ]) {
    const selected = f.run(args);
    assert.equal(selected.status, 1, JSON.stringify(args));
    const message = selected.report.error ?? selected.report.checkouts[0]?.error;
    assert.match(message, /Unknown or escaping package: review-ui/u);
  }
  assert.equal(
    f.trace().some(({ args }) => args.some((arg) => arg.includes("review-ui"))),
    false,
  );

  const foreign = join(f.home, "foreign-review-ui");
  mkdirSync(foreign);
  f.json(join(foreign, "package.json"), {
    bb: { pluginTailwindContent: ["**/*.{ts,tsx}"] },
    name: "@bb-plugins/review-ui",
    private: true,
  });
  rmSync(join(f.root, "review-ui"), { recursive: true });
  symlinkSync(foreign, join(f.root, "review-ui"));
  const escaped = f.run(["audit"]);
  assert.equal(escaped.status, 1);
  assert.match(
    escaped.report.checkouts[0].error,
    /Workspace escapes checkout or uses a symlink: review-ui/u,
  );
  f.preserved();
});
