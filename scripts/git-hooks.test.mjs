import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import test from "node:test";

const { dirname, join } = nodePath;

const repository = dirname(import.meta.dirname);
const bash = execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).trim();
const bun = execFileSync("bash", ["-c", "command -v bun"], { encoding: "utf-8" }).trim();
const git = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf-8" }).trim();

const cleanGitEnv = function cleanGitEnv(overrides = {}) {
  const env = {
    ...process.env,
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...overrides,
  };
  for (const key of [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE",
  ]) {
    Reflect.deleteProperty(env, key);
  }
  return env;
};

const readOptional = function readOptional(filePath) {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return "";
    }
    throw error;
  }
};

const createTempRoot = function createTempRoot(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
};

const createToolBin = function createToolBin(root, options = {}) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(bash, join(bin, "bash"));
  if (!options.omitGit) {
    symlinkSync(git, join(bin, "git"));
  }
  return bin;
};

const runGit = function runGit(cwd, args, env = cleanGitEnv()) {
  const result = spawnSync(git, args, {
    cwd,
    encoding: "utf-8",
    env,
    timeout: 10_000,
  });
  if (result.error) {
    throw result.error;
  }
  return result;
};

const runGitOrThrow = function runGitOrThrow(cwd, args, env = cleanGitEnv()) {
  const result = runGit(cwd, args, env);
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result;
};

const readLocalHooksPath = function readLocalHooksPath(cwd) {
  const result = runGit(cwd, ["config", "--local", "--get", "core.hooksPath"]);
  return result.status === 0 ? result.stdout.trim() : null;
};

const copyHookFiles = function copyHookFiles(targetDir, options = {}) {
  mkdirSync(join(targetDir, "scripts"), { recursive: true });
  copyFileSync(
    join(repository, "scripts", "setup-git-hooks.sh"),
    join(targetDir, "scripts", "setup-git-hooks.sh"),
  );
  if (!options.omitHooksDir) {
    mkdirSync(join(targetDir, ".githooks"), { recursive: true });
    copyFileSync(
      join(repository, ".githooks", "pre-push"),
      join(targetDir, ".githooks", "pre-push"),
    );
  }
};

const copyEnvSetupFiles = function copyEnvSetupFiles(targetDir) {
  for (const name of [".bb-env-setup.sh", "package.json", "bun.lock"]) {
    copyFileSync(join(repository, name), join(targetDir, name));
  }
  mkdirSync(join(targetDir, "packages", "markdown-document"), { recursive: true });
  writeFileSync(join(targetDir, "packages", "markdown-document", "package.json"), "{}");
  copyHookFiles(targetDir);
};

const writeSetupBunStub = function writeSetupBunStub(bin) {
  writeFileSync(
    join(bin, "bun"),
    `#!${bash}
case "$1" in
  --version) echo "1.5.0"; exit 0 ;;
  install|run) exit 0 ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o755 },
  );
};

const writePrePushBunStub = function writePrePushBunStub(bin) {
  writeFileSync(
    join(bin, "bun"),
    `#!${bash}
if [ "$1" = "--version" ]; then
  echo "\${PRE_PUSH_TEST_BUN_VERSION:-1.5.0}"
  exit "\${PRE_PUSH_TEST_BUN_VERSION_EXIT:-0}"
fi
printf '%s\\n' "$*" >> "$PRE_PUSH_TEST_BUN_LOG"
if [ -n "\${PRE_PUSH_TEST_CHECK_CLEAN_GIT_ENV:-}" ]; then
  if [ -n "\${GIT_DIR:-}" ] || [ -n "\${GIT_WORK_TREE:-}" ] || [ -n "\${GIT_COMMON_DIR:-}" ]; then
    echo "leaked git env: GIT_DIR=\${GIT_DIR:-} GIT_WORK_TREE=\${GIT_WORK_TREE:-} GIT_COMMON_DIR=\${GIT_COMMON_DIR:-}" >&2
    exit 19
  fi
  if [ "$3" = "check" ]; then
    git -C "$PRE_PUSH_TEST_ISOLATED_REPO" init -b main >/dev/null
    printf 'isolated\\n' > "$PRE_PUSH_TEST_ISOLATED_REPO/file.txt"
    git -C "$PRE_PUSH_TEST_ISOLATED_REPO" add file.txt
    git -C "$PRE_PUSH_TEST_ISOLATED_REPO" commit -q -m isolated
  fi
fi
if [ "$1" = "--no-install" ] && [ "$2" = "run" ] && [ "$3" = "$PRE_PUSH_TEST_FAIL_CHECK" ]; then
  exit 17
fi
exit 0
`,
    { mode: 0o755 },
  );
};

const initRepoWithCommit = function initRepoWithCommit(repoDir, prepareFiles) {
  mkdirSync(repoDir, { recursive: true });
  runGitOrThrow(repoDir, ["init", "-b", "main"]);
  prepareFiles(repoDir);
  runGitOrThrow(repoDir, ["add", "."]);
  runGitOrThrow(repoDir, ["commit", "-m", "initial"]);
};

const createPushFixture = function createPushFixture(t, options = {}) {
  const root = createTempRoot(t, "bb-git-hooks-push-");
  const remoteDir = join(root, "remote.git");
  const repoDir = join(root, "repo");
  const bin = createToolBin(root);
  const bunLog = join(root, "bun.log");

  if (!options.missingBun) {
    writePrePushBunStub(bin);
  }

  mkdirSync(remoteDir, { recursive: true });
  runGitOrThrow(remoteDir, ["init", "--bare", "-b", "main"]);

  initRepoWithCommit(repoDir, (dir) => {
    copyHookFiles(dir);
    writeFileSync(join(dir, "README.md"), "initial\n");
  });

  runGitOrThrow(repoDir, ["remote", "add", "origin", remoteDir]);
  runGitOrThrow(repoDir, ["push", "--no-verify", "-u", "origin", "main"]);

  const wireResult = spawnSync(bash, [join(repoDir, "scripts", "setup-git-hooks.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(wireResult.status, 0, wireResult.stderr);
  assert.equal(readLocalHooksPath(repoDir), ".githooks");

  return { bin, bunLog, remoteDir, repoDir, root };
};

const runDryRunPush = function runDryRunPush(fixture, args, options = {}) {
  const result = runGit(
    fixture.repoDir,
    ["push", "--dry-run", ...args],
    cleanGitEnv({
      PATH: fixture.bin,
      PRE_PUSH_TEST_BUN_LOG: fixture.bunLog,
      PRE_PUSH_TEST_BUN_VERSION: options.bunVersion ?? "1.5.0",
      PRE_PUSH_TEST_BUN_VERSION_EXIT: String(options.bunVersionExit ?? 0),
      PRE_PUSH_TEST_FAIL_CHECK: options.failCheck ?? "",
    }),
  );
  const calls = readOptional(fixture.bunLog).trim().split("\n").filter(Boolean);
  return { ...result, calls };
};

test("setup-git-hooks.sh wires core.hooksPath, overrides prior values, and stays idempotent", (t) => {
  const root = createTempRoot(t, "bb-setup-git-hooks-");
  const bin = createToolBin(root);
  const repoDir = join(root, "repo");
  initRepoWithCommit(repoDir, (dir) => copyHookFiles(dir));

  assert.equal(readLocalHooksPath(repoDir), null);

  runGitOrThrow(repoDir, ["config", "--local", "core.hooksPath", ".other-hooks"]);
  assert.equal(readLocalHooksPath(repoDir), ".other-hooks");

  const first = spawnSync(bash, [join(repoDir, "scripts", "setup-git-hooks.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readLocalHooksPath(repoDir), ".githooks");

  const configPath = join(repoDir, ".git", "config");
  const inodeBeforeRepeat = statSync(configPath).ino;
  const second = spawnSync(bash, [join(repoDir, "scripts", "setup-git-hooks.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readLocalHooksPath(repoDir), ".githooks");
  assert.equal(statSync(configPath).ino, inodeBeforeRepeat);
});

test("setup-git-hooks.sh wires core.hooksPath from a linked git worktree", (t) => {
  const root = createTempRoot(t, "bb-setup-git-hooks-wt-");
  const bin = createToolBin(root);
  const repoDir = join(root, "repo");
  const worktreeDir = join(root, "worktree");

  initRepoWithCommit(repoDir, (dir) => copyHookFiles(dir));
  runGitOrThrow(repoDir, ["worktree", "add", worktreeDir, "-b", "feature-worktree"]);
  assert.equal(readLocalHooksPath(worktreeDir), null);

  const result = spawnSync(bash, [join(worktreeDir, "scripts", "setup-git-hooks.sh")], {
    cwd: worktreeDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readLocalHooksPath(worktreeDir), ".githooks");
  assert.equal(readLocalHooksPath(repoDir), ".githooks");
});

test("setup-git-hooks.sh exits 0 outside git and when git is absent from PATH", (t) => {
  const root = createTempRoot(t, "bb-setup-git-hooks-nogit-");
  const nonGitDir = join(root, "plain");
  copyHookFiles(nonGitDir);

  const outsideGit = spawnSync(bash, [join(nonGitDir, "scripts", "setup-git-hooks.sh")], {
    cwd: nonGitDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: createToolBin(join(root, "with-git")) }),
    timeout: 10_000,
  });
  assert.equal(outsideGit.status, 0, outsideGit.stderr);

  const repoDir = join(root, "repo");
  initRepoWithCommit(repoDir, (dir) => copyHookFiles(dir));
  const withoutGit = spawnSync(bash, [join(repoDir, "scripts", "setup-git-hooks.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: createToolBin(join(root, "no-git"), { omitGit: true }) }),
    timeout: 10_000,
  });
  assert.equal(withoutGit.status, 0, withoutGit.stderr);
  assert.equal(readLocalHooksPath(repoDir), null);
});

test("setup-git-hooks.sh fails with exit 1 when .githooks is missing inside a git repo", (t) => {
  const root = createTempRoot(t, "bb-setup-git-hooks-missing-");
  const bin = createToolBin(root);
  const repoDir = join(root, "repo");
  initRepoWithCommit(repoDir, (dir) => copyHookFiles(dir, { omitHooksDir: true }));

  const result = spawnSync(bash, [join(repoDir, "scripts", "setup-git-hooks.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.githooks/u);
  assert.equal(readLocalHooksPath(repoDir), null);
});

test(".bb-env-setup.sh wires core.hooksPath in a git checkout and a linked git worktree", (t) => {
  const root = createTempRoot(t, "bb-env-setup-hooks-");
  const bin = createToolBin(root);
  writeSetupBunStub(bin);

  const repoDir = join(root, "repo");
  initRepoWithCommit(repoDir, (dir) => copyEnvSetupFiles(dir));
  const checkoutRun = spawnSync(bash, [join(repoDir, ".bb-env-setup.sh")], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(checkoutRun.status, 0, checkoutRun.stderr);
  assert.equal(readLocalHooksPath(repoDir), ".githooks");

  runGitOrThrow(repoDir, ["config", "--local", "--unset", "core.hooksPath"]);
  assert.equal(readLocalHooksPath(repoDir), null);

  const worktreeDir = join(root, "worktree");
  runGitOrThrow(repoDir, ["worktree", "add", worktreeDir, "-b", "setup-worktree"]);
  const worktreeRun = spawnSync(bash, [join(worktreeDir, ".bb-env-setup.sh")], {
    cwd: worktreeDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(worktreeRun.status, 0, worktreeRun.stderr);
  assert.equal(readLocalHooksPath(worktreeDir), ".githooks");
});

test("bun --no-install run prepare wires core.hooksPath in a disposable git repo", (t) => {
  const root = createTempRoot(t, "bb-prepare-hooks-");
  const bin = createToolBin(root);
  symlinkSync(bun, join(bin, "bun"));

  const repoDir = join(root, "repo");
  initRepoWithCommit(repoDir, (dir) => {
    copyFileSync(join(repository, "package.json"), join(dir, "package.json"));
    copyHookFiles(dir);
  });
  assert.equal(readLocalHooksPath(repoDir), null);

  const result = spawnSync(bun, ["--no-install", "run", "prepare"], {
    cwd: repoDir,
    encoding: "utf-8",
    env: cleanGitEnv({ PATH: bin }),
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readLocalHooksPath(repoDir), ".githooks");
});

test("pre-push runs format:check, lint, and check in order on a clean branch push", (t) => {
  const fixture = createPushFixture(t);
  writeFileSync(join(fixture.repoDir, "change.txt"), "update\n");
  runGitOrThrow(fixture.repoDir, ["add", "change.txt"]);
  runGitOrThrow(fixture.repoDir, ["commit", "-m", "add change"]);

  const result = runDryRunPush(fixture, ["origin", "main"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [
    "--no-install run format:check",
    "--no-install run lint",
    "--no-install run check",
  ]);
});

for (const { check, expectedCalls } of [
  { check: "format:check", expectedCalls: ["--no-install run format:check"] },
  {
    check: "lint",
    expectedCalls: ["--no-install run format:check", "--no-install run lint"],
  },
  {
    check: "check",
    expectedCalls: [
      "--no-install run format:check",
      "--no-install run lint",
      "--no-install run check",
    ],
  },
]) {
  test(`pre-push stops immediately and reports ${check} on failure`, (t) => {
    const fixture = createPushFixture(t);
    writeFileSync(join(fixture.repoDir, "change.txt"), `fail ${check}\n`);
    runGitOrThrow(fixture.repoDir, ["add", "change.txt"]);
    runGitOrThrow(fixture.repoDir, ["commit", "-m", `fail ${check}`]);

    const result = runDryRunPush(fixture, ["origin", "main"], { failCheck: check });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(check), `expected stderr to name ${check}: ${result.stderr}`);
    assert.deepEqual(result.calls, expectedCalls);
  });
}

test("pre-push still runs checks on an already-up-to-date dry-run push", (t) => {
  const fixture = createPushFixture(t);
  const result = runDryRunPush(fixture, ["origin", "main"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [
    "--no-install run format:check",
    "--no-install run lint",
    "--no-install run check",
  ]);
});

test("pre-push skips checks for a delete-only branch push", (t) => {
  const fixture = createPushFixture(t);
  runGitOrThrow(fixture.repoDir, ["checkout", "-b", "to-delete"]);
  writeFileSync(join(fixture.repoDir, "temp.txt"), "temp\n");
  runGitOrThrow(fixture.repoDir, ["add", "temp.txt"]);
  runGitOrThrow(fixture.repoDir, ["commit", "-m", "temp branch"]);
  runGitOrThrow(fixture.repoDir, ["push", "--no-verify", "origin", "to-delete"]);

  const result = runDryRunPush(fixture, ["origin", "--delete", "to-delete"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, []);
});

test("pre-push fails clearly when Bun is missing from PATH", (t) => {
  const fixture = createPushFixture(t, { missingBun: true });
  writeFileSync(join(fixture.repoDir, "change.txt"), "missing bun\n");
  runGitOrThrow(fixture.repoDir, ["add", "change.txt"]);
  runGitOrThrow(fixture.repoDir, ["commit", "-m", "missing bun"]);

  const result = runDryRunPush(fixture, ["origin", "main"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Bun/u);
});

test("pre-push fails clearly before running checks when Bun is older than 1.5.0", (t) => {
  const fixture = createPushFixture(t);
  writeFileSync(join(fixture.repoDir, "change.txt"), "old bun\n");
  runGitOrThrow(fixture.repoDir, ["add", "change.txt"]);
  runGitOrThrow(fixture.repoDir, ["commit", "-m", "old bun"]);

  const result = runDryRunPush(fixture, ["origin", "main"], { bunVersion: "1.4.4" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Bun 1\.5\.0 or newer/u);
  assert.ok(result.stderr.includes("1.4.4"));
  assert.deepEqual(result.calls, []);
});

test("pre-push clears Git hook repo environment variables in a linked worktree before running checks", (t) => {
  const fixture = createPushFixture(t);
  const worktreeDir = join(fixture.root, "linked-worktree");
  runGitOrThrow(fixture.repoDir, ["worktree", "add", worktreeDir, "-b", "wt-env-check"]);
  const isolatedRepo = join(fixture.root, "isolated-child-repo");
  mkdirSync(isolatedRepo, { recursive: true });
  writeFileSync(join(worktreeDir, "change.txt"), "env isolation\n");
  runGitOrThrow(worktreeDir, ["add", "change.txt"]);
  runGitOrThrow(worktreeDir, ["commit", "-m", "env isolation"]);

  const result = runGit(
    worktreeDir,
    ["push", "--dry-run", "origin", "wt-env-check"],
    cleanGitEnv({
      PATH: fixture.bin,
      PRE_PUSH_TEST_BUN_LOG: fixture.bunLog,
      PRE_PUSH_TEST_CHECK_CLEAN_GIT_ENV: "1",
      PRE_PUSH_TEST_FAIL_CHECK: "",
      PRE_PUSH_TEST_ISOLATED_REPO: isolatedRepo,
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(runGitOrThrow(isolatedRepo, ["rev-list", "--count", "HEAD"]).stdout.trim(), "1");
});

test("hook and setup scripts have executable permissions", () => {
  for (const relativePath of [".githooks/pre-push", "scripts/setup-git-hooks.sh"]) {
    const fullPath = join(repository, relativePath);
    accessSync(fullPath, constants.X_OK);
    const permissions = statSync(fullPath).mode.toString(8).slice(-3);
    assert.equal(
      Number.parseInt(permissions[0], 8) % 2,
      1,
      `${relativePath} missing owner execute bit (mode ${permissions})`,
    );
  }
});
