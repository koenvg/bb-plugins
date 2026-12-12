import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_killPortableProcess } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_trackChildProcesses } from "@get-bb/plugin-sdk/testing";
import type { ExperimentalChildProcessTracker } from "@get-bb/plugin-sdk/testing";
import { PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";
import { npmNodeShim } from "./npm-shim.test-support.js";
import {
  getPiInstallGate,
  getPiProviderInstallationStatus,
  probePiVersion,
  resetPiInstallGateForTests,
} from "./provider-maintenance.js";

const temporaryDirectories: string[] = [];
let shimChildren: ExperimentalChildProcessTracker | undefined;

afterEach(async () => {
  if (shimChildren !== undefined) {
    shimChildren.dispose();
    for (const child of shimChildren.running()) {
      experimental_killPortableProcess(child, "SIGKILL");
    }
    await shimChildren.waitForClose();
    shimChildren = undefined;
  }
  vi.unstubAllEnvs();
  resetPiInstallGateForTests();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

const configureNodeProbe = function configureNodeProbe(script: string): void {
  vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
  vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", script, "--"]));
};

describe("Pi version probe", () => {
  it("preserves configured launch arguments and parses stdout", async () => {
    configureNodeProbe(
      'if (process.argv[1] !== "--version") process.exit(2); process.stdout.write("0.85.1\\n");',
    );
    expect(await probePiVersion()).toEqual({
      failure: null,
      version: "0.85.1",
    });
    expect(await getPiInstallGate()).toEqual({
      installedVersion: "0.85.1",
      ok: true,
    });
  });

  it("reports a non-zero exit even when stdout contains a version", async () => {
    configureNodeProbe('process.stdout.write("0.85.1\\n"); process.exit(2);');
    expect(await probePiVersion()).toMatchObject({
      failure: expect.stringContaining("exited with 2"),
      version: null,
    });
  });

  it("does not interpret stderr as a successful version response", async () => {
    configureNodeProbe('process.stderr.write("0.85.1\\n");');
    expect(await probePiVersion()).toMatchObject({
      failure: expect.stringContaining("printed no version"),
      version: null,
    });
  });

  it("retains the 15 s timeout even when the child prints a version", async () => {
    configureNodeProbe('process.stdout.write("0.85.1\\n"); setInterval(() => {}, 1000);');
    expect(await probePiVersion()).toMatchObject({
      failure: expect.stringContaining("timed out after 15 s"),
      version: null,
    });
  }, 25_000);

  it("reports a missing executable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-pi-missing-"));
    temporaryDirectories.push(root);
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, path.join(root, "missing-pi"));
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, "[]");
    expect(await probePiVersion()).toMatchObject({
      failure: expect.stringContaining("exited with ENOENT"),
      version: null,
    });
  });

  it.skipIf(process.platform !== "win32")(
    "probes a Pi .cmd shim on PATH and passes the install gate",
    async ({ signal }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "bb pi version-"));
      temporaryDirectories.push(root);
      const pkg = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(pkg, { recursive: true });
      await writeFile(path.join(pkg, "package.json"), JSON.stringify({ bin: { pi: "cli.cjs" } }));
      await copyFile(process.execPath, path.join(root, "node.exe"));
      const cli = path.join(pkg, "cli.cjs");
      await writeFile(
        cli,
        'if (process.argv[2] !== "--version") process.exit(2); process.stdout.write("0.85.1\\n");',
      );
      await writeFile(
        path.join(root, "pi.cmd"),
        npmNodeShim("node_modules\\@earendil-works\\pi-coding-agent\\cli.cjs"),
      );
      await writeFile(path.join(root, "pi"), "#!/bin/sh\nexit 1\n");
      vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv(PI_BRIDGE_COMMAND_ENV, "pi");
      vi.stubEnv(PI_BRIDGE_ARGS_ENV, "[]");
      signal.throwIfAborted();
      shimChildren = experimental_trackChildProcesses();
      expect(await getPiInstallGate()).toEqual({
        installedVersion: "0.85.1",
        ok: true,
      });
      signal.throwIfAborted();
      expect(await getPiProviderInstallationStatus(false)).toMatchObject({
        currentVersion: "0.85.1",
        executablePath: path.join(root, "pi.cmd"),
      });
    },
  );
});
