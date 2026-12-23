import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { isDeepStrictEqual } from "node:util";

const { basename, dirname, join, resolve, sep } = nodePath;

const root = realpathSync(dirname(import.meta.dirname));
const sdk = "@get-bb/plugin-sdk";
const runtime = "@get-bb/plugin-sdk-runtime";
const usage = `Use Bun to run scripts/sdk.mjs:
  audit [--package DIRECTORY] [--all-worktrees]
  align --package DIRECTORY [--package DIRECTORY ...]
  align --owned-checkout PATH --package DIRECTORY --apply --evidence NEW_DIRECTORY
Alignment previews by default. Apply requires separate dependency-write approval.
Preview may query npm publication metadata. Neither command activates plugins.`;

const requestOptions = function requestOptions(args) {
  const values = { packages: [] };
  while (args.length) {
    const flag = args.shift();
    if (["--apply", "--all-worktrees"].includes(flag) && values[flag] === undefined) {
      values[flag] = true;
      continue;
    }
    if (!["--package", "--owned-checkout", "--evidence"].includes(flag)) {
      throw new Error(`Unknown or duplicate argument: ${flag}`);
    }
    const value = args.shift();
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    if (flag === "--package") {
      if (values.packages.includes(value)) {
        throw new Error(`Duplicate package: ${value}`);
      }
      values.packages.push(value);
    } else {
      if (values[flag] !== undefined) {
        throw new Error(`Duplicate argument: ${flag}`);
      }
      values[flag] = value;
    }
  }
  return values;
};

const request = function request(args) {
  const mode = args.shift();
  if (!["audit", "align"].includes(mode)) {
    throw new Error(usage);
  }
  const values = requestOptions(args);
  if (mode === "audit") {
    if (values["--apply"] || values["--owned-checkout"] || values["--evidence"]) {
      throw new Error("Audit is report-only");
    }
    return { allWorktrees: !!values["--all-worktrees"], kind: "audit", packages: values.packages };
  }
  if (values["--all-worktrees"]) {
    throw new Error("Alignment cannot target other worktrees");
  }
  if (!values.packages.length) {
    throw new Error("Alignment requires explicit --package selections");
  }
  if (!values["--apply"]) {
    if (values["--evidence"]) {
      throw new Error("Evidence is an apply-only option");
    }
    if (values["--owned-checkout"]) {
      throw new Error("Ownership is an apply-only option");
    }
    return { kind: "preview", packages: values.packages };
  }
  if (!values["--owned-checkout"] || !values["--evidence"]) {
    throw new Error("Apply requires --owned-checkout and --evidence");
  }
  return {
    evidence: values["--evidence"],
    kind: "apply",
    ownedCheckout: values["--owned-checkout"],
    packages: values.packages,
  };
};

const run = function run(command, cwd = root, env = process.env) {
  const child = spawnSync(command[0], command.slice(1), {
    cwd,
    encoding: "utf-8",
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command,
    cwd,
    error: child.error?.message ?? null,
    exitCode: child.status ?? null,
    signal: child.signal ?? null,
    stderr: child.stderr ?? "",
    stdout: child.stdout ?? "",
  };
};

const passed = function passed(result) {
  return result.exitCode === 0 && result.signal === null && result.error === null;
};

const git = function git(path, ...args) {
  return execFileSync("git", args, { cwd: path, encoding: "utf-8" });
};

const manifest = function manifest(path) {
  if (!lstatSync(path).isFile()) {
    throw new Error(`Manifest must be a regular file: ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf-8"));
};

const pluginManifestKeys = [
  "app",
  "branding",
  "description",
  "experimental_providers",
  "host",
  "name",
  "server",
  "skills",
  "themes",
];

const isPluginManifest = function isPluginManifest(pkg) {
  return (
    typeof pkg.bb === "object" &&
    pkg.bb !== null &&
    !Array.isArray(pkg.bb) &&
    pluginManifestKeys.some((key) => Object.hasOwn(pkg.bb, key))
  );
};

const discover = function discover(path, selections, purpose) {
  const workspace = manifest(join(path, "package.json"));
  let patterns = workspace.workspaces;
  if (!Object.hasOwn(workspace, "workspaces")) {
    if (purpose !== "audit") {
      throw new Error(`Missing workspaces in ${path}`);
    }
    patterns = ["bb-plugin-*"];
  }
  if (
    !Array.isArray(patterns) ||
    patterns.some((pattern) => typeof pattern !== "string" || !pattern.trim())
  ) {
    throw new Error(`Invalid workspaces in ${path}`);
  }
  const packages = globSync(
    patterns.map((pattern) => `${pattern}/package.json`),
    {
      cwd: path,
    },
  )
    .toSorted()
    .flatMap((file) => {
      const directory = dirname(file);
      const absolute = join(path, directory);
      const canonical = realpathSync(absolute);
      if (canonical !== absolute || !canonical.startsWith(path + sep)) {
        throw new Error(`Workspace escapes checkout or uses a symlink: ${directory}`);
      }
      const pkg = manifest(join(absolute, "package.json"));
      return isPluginManifest(pkg) ? [{ directory, manifest: pkg, path: absolute }] : [];
    });
  for (const selected of selections) {
    if (!packages.some(({ directory }) => selected === directory)) {
      throw new Error(`Unknown or escaping package: ${selected}`);
    }
  }
  return selections.length
    ? selections.map((name) => packages.find(({ directory }) => directory === name))
    : packages;
};

const declarations = function declarations(pkg) {
  return {
    engines: pkg.engines ?? {},
    runtimeAlias: pkg.dependencies?.[runtime] ?? pkg.devDependencies?.[runtime] ?? null,
    sdk: pkg.devDependencies?.[sdk] ?? pkg.dependencies?.[sdk] ?? null,
  };
};

const observe = function observe(path, packages) {
  const status = git(path, "status", "--porcelain=v1", "--untracked-files=all");
  return {
    dirty: status.length > 0,
    head: git(path, "rev-parse", "HEAD").trim(),
    packages: packages.map((pkg) => {
      const committed = run(["git", "show", `HEAD:${pkg.directory}/package.json`], path);
      const official = run(["bb", "plugin", "types", pkg.path, "--check"], path);
      return {
        committed: passed(committed) ? declarations(JSON.parse(committed.stdout)) : null,
        committedError: passed(committed) ? null : committed.stderr,
        declarations: declarations(pkg.manifest),
        directory: pkg.directory,
        name: pkg.manifest.name,
        official,
        status: passed(official) ? "current" : "needs-attention",
      };
    }),
    path,
    status,
  };
};

const worktrees = function worktrees() {
  return git(root, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice(9));
};

const outsideCheckouts = function outsideCheckouts(path) {
  if (worktrees().some((checkout) => path === checkout || path.startsWith(checkout + sep))) {
    throw new Error(`Path must be outside all checkouts: ${path}`);
  }
};

const applyAuthority = function applyAuthority(input) {
  if (
    realpathSync(input.ownedCheckout) !== root ||
    realpathSync(git(process.cwd(), "rev-parse", "--show-toplevel").trim()) !== root
  ) {
    throw new Error("Apply requires the explicitly owned current checkout");
  }
  if (git(root, "status", "--porcelain=v1", "--untracked-files=all")) {
    throw new Error("Apply requires a clean tracked and untracked checkout");
  }
  for (const marker of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
    "BISECT_LOG",
  ]) {
    if (existsSync(git(root, "rev-parse", "--path-format=absolute", "--git-path", marker).trim())) {
      throw new Error(`Active Git operation: ${marker}`);
    }
  }
  const requested = resolve(input.evidence);
  input.evidence = join(realpathSync(dirname(requested)), basename(requested));
  outsideCheckouts(input.evidence);
  if (existsSync(input.evidence)) {
    throw new Error("Evidence must be a new directory");
  }
  if (!lstatSync(join(root, "bun.lock")).isFile()) {
    throw new Error("Missing regular root bun.lock");
  }
};

const reconcileAlias = function reconcileAlias(pkg, original) {
  const version = declarations(pkg).sdk;
  if (typeof version !== "string" || !Bun.semver.satisfies(version, "*")) {
    throw new Error("Official projection did not produce an SDK version");
  }
  for (const group of ["dependencies", "devDependencies"]) {
    if (original[group]?.[runtime]?.startsWith(`npm:${sdk}@`)) {
      pkg[group][runtime] = `npm:${sdk}@${version}`;
    }
  }
};
const rest = (pkg) =>
  Object.fromEntries(
    Object.entries(pkg).filter(([key]) => !["dependencies", "devDependencies"].includes(key)),
  );

const changes = function changes(original, projected) {
  if (!isDeepStrictEqual(rest(original), rest(projected))) {
    throw new Error("Official projection changed engines or unrelated manifest fields");
  }
  return ["dependencies", "devDependencies"].flatMap((group) =>
    [...new Set([...Object.keys(original[group] ?? {}), ...Object.keys(projected[group] ?? {})])]
      .toSorted()
      .flatMap((name) => {
        const from = original[group]?.[name] ?? null;
        const to = projected[group]?.[name] ?? null;
        return from === to ? [] : [{ field: `${group}.${name}`, from, to }];
      }),
  );
};

const project = function project(packages, report) {
  const temporaryRoot = realpathSync(tmpdir());
  outsideCheckouts(temporaryRoot);
  const scratch = mkdtempSync(join(temporaryRoot, "bb-sdk-preview-"));
  const projected = [];
  try {
    for (const pkg of packages) {
      const path = join(scratch, pkg.directory);
      mkdirSync(path, { mode: 0o700, recursive: true });
      cpSync(pkg.path, path, {
        filter(source) {
          if (
            source !== pkg.path &&
            ["node_modules", "dist", "build", "coverage", ".git", ".cache", ".turbo"].includes(
              basename(source),
            )
          ) {
            return false;
          }
          const stat = lstatSync(source);
          if (!stat.isDirectory() && (!stat.isFile() || realpathSync(source) !== source)) {
            throw new Error(`Projection input must be a regular owned file: ${source}`);
          }
          return true;
        },
        recursive: true,
      });
      const projection = {
        changes: [],
        directory: pkg.directory,
        official: run(["bb", "plugin", "types", path], scratch),
      };
      report.projections.push(projection);
      if (!passed(projection.official)) {
        throw new Error(`Official projection failed: ${pkg.directory}`);
      }
      const intended = manifest(join(path, "package.json"));
      reconcileAlias(intended, pkg.manifest);
      projection.changes = changes(pkg.manifest, intended);
      projection.declarations = declarations(intended);
      projected.push(intended);
    }
    for (const [index, pkg] of packages.entries()) {
      const { engines } = pkg.manifest;
      for (const [engine, version] of [
        ["bb", report.host.stdout.trim()],
        ["bbPluginSdk", declarations(projected[index]).sdk],
      ]) {
        if (
          typeof engines?.[engine] !== "string" ||
          !Bun.semver.satisfies(version, engines[engine])
        ) {
          throw new Error(
            `Unsupported engine ${engine} for ${pkg.directory}: ${version} does not satisfy ${engines?.[engine] ?? "missing range"}`,
          );
        }
      }
    }
    return projected;
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
};
const localCli = (pkg) => join(pkg.path, "node_modules/.bin/bb");

const alignmentStages = function alignmentStages(packages, evidence) {
  const localCliPackages = packages.filter(
    (pkg) => pkg.manifest.devDependencies?.["bb-app"] ?? pkg.manifest.dependencies?.["bb-app"],
  );
  const stages = [
    ...packages.map((pkg) => ({
      command: ["bb", "plugin", "types", pkg.path],
      id: `sync:${pkg.directory}`,
    })),
    { command: ["bun", "install", "--ignore-scripts"], id: "lockfile" },
    ...packages.map((pkg) => ({
      command: ["bb", "plugin", "types", pkg.path, "--check"],
      id: `postcheck:${pkg.directory}`,
    })),
    ...localCliPackages.flatMap((pkg) => [
      {
        command: [localCli(pkg), "--version"],
        cwd: pkg.path,
        expectedVersion:
          pkg.manifest.devDependencies?.["bb-app"] ?? pkg.manifest.dependencies["bb-app"],
        id: `local-cli-version:${pkg.directory}`,
        packageCli: true,
      },
      {
        command: [localCli(pkg), "plugin", "types", pkg.path, "--check"],
        cwd: pkg.path,
        id: `local-postcheck:${pkg.directory}`,
        packageCli: true,
      },
    ]),
  ];
  if (packages.some((pkg) => pkg.directory === "bb-plugin-tasks-plus")) {
    stages.push({ command: ["sqlite3", "--version"], id: "sqlite" });
  }
  if (
    packages.some(
      (pkg) => pkg.manifest.dependencies?.["@bb-plugins/markdown-document"] === "workspace:*",
    )
  ) {
    for (const script of ["build", "test", "typecheck"]) {
      stages.push({
        command: [
          "bun",
          "--no-install",
          "run",
          script,
          ...(script === "test" ? ["--maxWorkers=1"] : []),
        ],
        cwd: join(root, "packages/markdown-document"),
        id: `shared:${script}`,
      });
    }
  }
  stages.push(
    {
      command: [
        "bun",
        "--no-install",
        "run",
        "check:review",
        "--evidence",
        evidence ?? "NEW_EXTERNAL_DIRECTORY",
        ...packages.flatMap((pkg) => ["--package", pkg.directory]),
      ],
      id: "review",
    },
    ...packages.map((pkg) => ({
      command: ["bb", "plugin", "build", pkg.path],
      id: `build:${pkg.directory}`,
    })),
    ...localCliPackages.map((pkg) => ({
      command: [localCli(pkg), "plugin", "build", pkg.path],
      cwd: pkg.path,
      id: `local-build:${pkg.directory}`,
      packageCli: true,
    })),
  );
  return stages.map((stage) => ({ cwd: root, ...stage, result: null, status: "skipped" }));
};

const align = function align(input, report) {
  const packages = discover(root, input.packages, input.kind);
  if (input.kind === "apply") {
    applyAuthority(input);
  }
  report.stages = alignmentStages(packages, input.evidence);
  report.checkouts.push(observe(root, packages));
  report.lockfile = "resolution-required-on-apply";
  const projected = project(packages, report);
  if (input.kind === "preview") {
    return true;
  }
  try {
    for (const stage of report.stages) {
      const env = { ...process.env, NODE_ENV: "development" };
      if (stage.packageCli) {
        delete env.BB_CLI;
      }
      stage.result = run(stage.command, stage.cwd, env);
      stage.status = "failed";
      if (stage.id === "lockfile") {
        report.lockfile = "reconciliation-started";
      }
      if (!passed(stage.result)) {
        throw new Error(`Stage failed: ${stage.id}`);
      }
      if (stage.expectedVersion && stage.result.stdout.trim() !== stage.expectedVersion) {
        throw new Error(
          `Stage failed: ${stage.id}, expected bb-app ${stage.expectedVersion}, got ${stage.result.stdout.trim()}`,
        );
      }
      if (stage.id.startsWith("sync:")) {
        const index = packages.findIndex((pkg) => stage.id === `sync:${pkg.directory}`);
        const pkg = packages[index];
        const file = join(pkg.path, "package.json");
        const actual = manifest(file);
        reconcileAlias(actual, pkg.manifest);
        if (!isDeepStrictEqual(actual, projected[index])) {
          stage.status = "failed";
          throw new Error(`Stage failed: ${stage.id}, manifest differs from projection`);
        }
        if (!isDeepStrictEqual(manifest(file), actual)) {
          writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
        }
      }
      stage.status = "passed";
      if (stage.id === "lockfile") {
        report.lockfile = "reconciled";
      }
    }
    return true;
  } finally {
    report.diff = git(root, "diff", "--binary");
    report.finalStatus = git(root, "status", "--porcelain=v1", "--untracked-files=all");
  }
};

const main = function main(report) {
  if (process.argv.slice(2).join(" ") === "--help") {
    report.usage = usage;
    return true;
  }
  const input = request(process.argv.slice(2));
  report.kind = input.kind;
  report.host = run(["bb", "--version"]);
  if (!passed(report.host)) {
    throw new Error("Cannot read official BB version");
  }
  if (input.kind !== "audit") {
    return align(input, report);
  }
  for (const path of input.allWorktrees ? worktrees() : [root]) {
    try {
      report.checkouts.push(
        observe(realpathSync(path), discover(realpathSync(path), input.packages, input.kind)),
      );
    } catch (error) {
      report.checkouts.push({ error: error.message, packages: [], path });
    }
  }
  return report.checkouts.every(
    (checkout) => !checkout.error && checkout.packages.every((pkg) => pkg.status === "current"),
  );
};

const report = { checkouts: [], error: null, host: null, kind: null, projections: [], stages: [] };
try {
  process.exitCode = main(report) ? 0 : 1;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
}
console.log(JSON.stringify(report, null, 2));
