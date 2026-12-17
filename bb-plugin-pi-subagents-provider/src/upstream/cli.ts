import path from "node:path";
import { checkUpstream, runOutput } from "./checker.ts";
import type { Transport } from "./checker.ts";
import { readCommittedBaseline } from "./source.ts";
import { githubTransport } from "./transport.ts";

const { isAbsolute, resolve } = path;

const fail = (reason: string) => runOutput({ reason, status: "inconclusive" });

const hasMinimumVersion = (
  version: string,
  requiredMajor: number,
  minMinor: number,
  minPatch: number,
) => {
  const match = /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)$/u.exec(version);
  if (!match?.groups) {
    return false;
  }
  const major = Number(match.groups.major);
  const minor = Number(match.groups.minor);
  const patch = Number(match.groups.patch);
  return major === requiredMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch));
};

export const checkerCommand = async function checkerCommand(
  args: string[],
  options: {
    readBaseline?: (packageDir: string) => Promise<unknown>;
    transport?: Transport;
    now?: () => number;
    projectId?: string;
    nodeVersion?: string;
    bunVersion?: string;
  } = {},
) {
  if (
    args.length !== 4 ||
    args[0] !== "--source" ||
    args[2] !== "--project" ||
    !isAbsolute(args[1]) ||
    // oxlint-disable-next-line eslint/no-control-regex -- Reject control bytes in the supplied source path.
    /[\u0000-\u001F\u007F]/u.test(args[1]) ||
    !/^proj_[A-Za-z0-9_-]{1,100}$/u.test(args[3])
  ) {
    return fail("Usage: --source ABSOLUTE_PACKAGE_PATH --project PROJECT_ID");
  }
  if (options.projectId !== undefined && options.projectId !== args[3]) {
    return fail("Automation project does not match explicit scope");
  }
  const bunVersion =
    options.bunVersion ?? (options.nodeVersion === undefined ? process.versions.bun : undefined);
  if (bunVersion !== undefined) {
    if (!hasMinimumVersion(bunVersion, 1, 4, 4)) {
      return fail("Checker requires Bun 1.4.4 or newer within Bun 1");
    }
  } else if (!hasMinimumVersion(options.nodeVersion ?? process.versions.node, 26, 15, 1)) {
    return fail("Checker requires Node 26.15.1 or newer within Node 26");
  }
  try {
    const baseline = await (options.readBaseline ?? readCommittedBaseline)(args[1]);
    return runOutput(
      await checkUpstream(baseline, {
        now: options.now ?? (() => performance.now()),
        transport: options.transport ?? githubTransport(),
      }),
    );
  } catch {
    return fail("Committed baseline or checker prerequisites are unavailable");
  }
};

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const output = await checkerCommand(process.argv.slice(2), {
    projectId: process.env.BB_PROJECT_ID,
  });
  process.stdout.write(output.stdout);
  process.stderr.write(output.stderr);
  process.exitCode = output.exitCode;
}
