import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import test from "node:test";

const { dirname, join } = nodePath;

const repository = dirname(import.meta.dirname);
const bash = execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).trim();
const installed = [".", "packages/markdown-document", "bb-plugin-alpha", "bb-plugin-zeta"];
const successfulCalls = [
  ".|install --frozen-lockfile|unset",
  "packages/markdown-document|run build|unset",
];
const readOptional = function readOptional(path) {
  try {
    return readFileSync(path, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return "";
    }
    throw error;
  }
};

const runSetup = function runSetup(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bb-environment-setup-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of [".bb-env-setup.sh", "package.json", "bun.lock"]) {
    copyFileSync(join(repository, name), join(root, name));
  }
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(
    join(repository, "scripts", "setup-git-hooks.sh"),
    join(root, "scripts", "setup-git-hooks.sh"),
  );
  mkdirSync(join(root, ".githooks"), { recursive: true });
  for (const directory of installed.slice(1)) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, "package.json"), "{}");
  }
  mkdirSync(join(root, "bb-plugin-without-manifest"));
  if (options.missingLock) {
    rmSync(join(root, "bun.lock"));
  }
  const bunLog = join(root, "bun-arguments");
  const trace = join(root, "install-trace");
  if (!options.missingBun) {
    writeFileSync(
      join(bin, "bun"),
      `#!${bash}
printf '%s\\n' "$*" >> "$SETUP_TEST_BUN_LOG"
case "$1" in
  --version) echo "$SETUP_TEST_BUN_VERSION"; exit "$SETUP_TEST_VERSION_EXIT" ;;
  install|run)
    directory="\${PWD#"$SETUP_TEST_ROOT"/}"
    if [ "$PWD" = "$SETUP_TEST_ROOT" ]; then directory=.; fi
    printf '%s|%s|%s\\n' "$directory" "$*" "\${NODE_ENV-unset}" >> "$SETUP_TEST_TRACE"
    if [ "$directory" = "$SETUP_TEST_FAIL_DIRECTORY" ] && [ "$*" = "$SETUP_TEST_FAIL_COMMAND" ]; then
      exit 42
    fi
    exit 0 ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    );
  }
  const invocation = {
    cwd: root,
    encoding: "utf-8",
    env: {
      ...process.env,
      NODE_ENV: "production",
      PATH: bin,
      SETUP_TEST_BUN_LOG: bunLog,
      SETUP_TEST_BUN_VERSION: options.bunVersion ?? "1.5.0",
      SETUP_TEST_FAIL_COMMAND: options.failCommand ?? "install --frozen-lockfile",
      SETUP_TEST_FAIL_DIRECTORY: options.failDirectory ?? "",
      SETUP_TEST_ROOT: root,
      SETUP_TEST_TRACE: trace,
      SETUP_TEST_VERSION_EXIT: String(options.versionExit ?? 0),
    },
    timeout: 10_000,
  };
  const result = spawnSync(bash, [join(root, ".bb-env-setup.sh")], invocation);
  if (result.error) {
    throw result.error;
  }
  if (options.repeat && result.status === 0) {
    const repeated = spawnSync(bash, [join(root, ".bb-env-setup.sh")], invocation);
    assert.equal(repeated.status, 0, repeated.stderr);
  }
  return {
    ...result,
    bunLog: readOptional(bunLog),
    root,
    trace: readOptional(trace).trim().split("\n").filter(Boolean),
  };
};

test("any installed Bun installs all workspace development dependencies once before building Markdown", (t) => {
  const result = runSetup(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.trace, successfulCalls);
  assert.equal(existsSync(join(repository, ".bun-version")), false);
  for (const name of ["package.json", "bun.lock"]) {
    assert.equal(
      readFileSync(join(result.root, name), "utf-8"),
      readFileSync(join(repository, name), "utf-8"),
    );
  }
  for (const directory of installed.slice(1)) {
    assert.equal(readFileSync(join(result.root, directory, "package.json"), "utf-8"), "{}");
    assert.equal(existsSync(join(result.root, directory, "bun.lock")), false);
  }
  const manifest = JSON.parse(readFileSync(join(repository, "package.json"), "utf-8"));
  assert.equal(manifest.packageManager, undefined);
  assert.equal(manifest.engines?.bun, undefined);
  assert.equal(manifest.engines?.node, ">=26.15.1 <27");
});

test("setup can be repeated without changing manifests or lockfiles", (t) => {
  const result = runSetup(t, { repeat: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.trace, [...successfulCalls, ...successfulCalls]);
});

for (const bunVersion of ["1.5.0", "1.5.1", "1.6.0", "2.0.0", "1.5.0-canary.1"]) {
  test(`installed Bun ${bunVersion} passes setup without an exact version pin`, (t) => {
    const result = runSetup(t, { bunVersion });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.trace, successfulCalls);
  });
}

for (const bunVersion of ["0.9.0", "1.3.14", "1.4.4", "1.4.9", "not-a-version"]) {
  test(`unsupported Bun ${bunVersion} below 1.5.0 fails before installation`, (t) => {
    const result = runSetup(t, { bunVersion });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("Setup requires Bun 1.5.0 or newer"));
    assert.ok(result.stderr.includes(bunVersion));
    assert.equal(result.bunLog, "--version\n");
    assert.deepEqual(result.trace, []);
  });
}

test("missing Bun fails with a useful error", (t) => {
  const result = runSetup(t, { missingBun: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Setup requires Bun/u);
  assert.equal(result.bunLog, "");
});

test("a broken Bun executable fails before installation", (t) => {
  const result = runSetup(t, { versionExit: 2 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Bun could not run/u);
  assert.equal(result.bunLog, "--version\n");
});

test("missing root lockfile fails before installation", (t) => {
  const result = runSetup(t, { missingLock: true });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("bun.lock"));
  assert.deepEqual(result.trace, []);
});

for (const [index, call] of successfulCalls.entries()) {
  test(`failure at ${call} stops setup without retry or later work`, (t) => {
    const [failDirectory, failCommand] = call.split("|");
    const result = runSetup(t, { failCommand, failDirectory });
    assert.equal(result.status, 42, result.stderr);
    assert.deepEqual(result.trace, successfulCalls.slice(0, index + 1));
  });
}
