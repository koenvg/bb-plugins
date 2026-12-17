import { expect, it, vi } from "vitest";
import { checkerCommand } from "./cli.ts";

it.each([
  ...["26.15.1", "26.15.2", "26.16.0", "26.99.99"].map((nodeVersion) => ({
    bunVersion: undefined as string | undefined,
    label: `Node ${nodeVersion}`,
    nodeVersion,
  })),
  ...["1.4.4", "1.4.5", "1.5.0"].map((bunVersion) => ({
    bunVersion,
    label: `Bun ${bunVersion} (compat Node 26.3.0)`,
    nodeVersion: "26.3.0",
  })),
])(
  "runs silently without an agent or scheduler for a complete unchanged head on $label",
  async ({ bunVersion, nodeVersion }) => {
    const base = "a".repeat(40);
    const baseline = {
      branch: "main",
      repository: "https://github.com/get-bb/bb.git",
      revision: base,
      schemaVersion: 1,
      sourcePath: "plugins/provider-pi",
      watchedContractPaths: ["packages/plugin-sdk"],
    };
    const readBaseline = vi.fn(() => Promise.try(() => baseline));
    const output = await checkerCommand(
      ["--source", "/owned/fixture", "--project", "proj_fixture"],
      {
        bunVersion,
        nodeVersion,
        now: () => 0,
        projectId: "proj_fixture",
        readBaseline,
        transport: (p) =>
          Promise.try(() => ({
            data: p.includes("branches")
              ? { commit: { sha: base } }
              : {
                  ahead_by: 0,
                  base_commit: { sha: base },
                  commits: [],
                  merge_base_commit: { sha: base },
                  status: "identical",
                  total_commits: 0,
                },
            next: false,
            status: 200,
          })),
      },
    );
    expect(output).toEqual({ exitCode: 0, stderr: "", stdout: "" });
    expect(readBaseline).toHaveBeenCalledWith("/owned/fixture");
  },
);

it.each([
  ...[
    "22.0.0",
    "24.15.0",
    "25.9.0",
    "26.0.0",
    "26.3.0",
    "26.12.1",
    "26.14.99",
    "26.15.0",
    "27.0.0",
    "26.15",
    "26.015.1",
    "26.15.1-rc.1",
  ].map((nodeVersion) => ({
    args: ["--source", "/owned/fixture", "--project", "proj_fixture"],
    bunVersion: undefined as string | undefined,
    nodeVersion,
    reason: "Checker requires Node 26.15.1 or newer within Node 26",
  })),
  ...["1.3.9", "1.4.3", "2.0.0", "1.4.4-canary.1"].map((bunVersion) => ({
    args: ["--source", "/owned/fixture", "--project", "proj_fixture"],
    bunVersion,
    nodeVersion: "26.3.0",
    reason: "Checker requires Bun 1.4.4 or newer within Bun 1",
  })),
  {
    args: ["--source", "relative", "--project", "proj_fixture"],
    bunVersion: undefined,
    nodeVersion: "26.15.1",
    reason: "Usage: --source ABSOLUTE_PACKAGE_PATH --project PROJECT_ID",
  },
  {
    args: ["--source", "/owned/fixture", "--project", "proj_other"],
    bunVersion: undefined,
    nodeVersion: "26.15.1",
    reason: "Automation project does not match explicit scope",
  },
])(
  "fails before transport or baseline access for invalid runtime or scope %j",
  async ({ args, bunVersion, nodeVersion, reason }) => {
    const transport = vi.fn();
    const readBaseline = vi.fn();
    const output = await checkerCommand(args, {
      bunVersion,
      nodeVersion,
      projectId: "proj_fixture",
      readBaseline,
      transport,
    });
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.stderr)).toEqual({ reason, status: "inconclusive" });
    expect(transport).not.toHaveBeenCalled();
    expect(readBaseline).not.toHaveBeenCalled();
  },
);
