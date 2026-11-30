import { describe, expect, it, vi } from "vitest";
import { checkUpstream, runOutput } from "./checker.ts";
import type { Transport } from "./checker.ts";
import { githubTransport } from "./transport.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const baseline = {
  branch: "main",
  repository: "https://github.com/get-bb/bb.git",
  revision: base,
  schemaVersion: 1,
  sourcePath: "plugins/provider-pi",
  watchedContractPaths: ["packages/plugin-sdk"],
};
const malicious =
  "https://user:password@evil.test/?token=secret /private/operator/file remote-message";
const responses = [
  { commit: { sha: head } },
  {
    ahead_by: 1,
    base_commit: { sha: base },
    commits: [{ sha: head }],
    merge_base_commit: { sha: base },
    status: "ahead",
    total_commits: 1,
  },
  { commit: { tree: { sha: tree } }, files: [], parents: [{ sha: base }], sha: head },
  { commit: { tree: { sha: tree } }, sha: base },
];
const stages = ["branch", "comparison", "commit-files", "tree-coverage", "tree-coverage"] as const;

const failures: {
  label: string;
  reason: string;
  respond: () => Response | Promise<Response>;
  bytes?: "response" | "total";
}[] = [
  {
    bytes: "response",
    label: "per-response byte limit",
    reason: "Upstream response bound exhausted",
    respond: () => new Response(JSON.stringify({ malicious: malicious.repeat(20) })),
  },
  {
    bytes: "total",
    label: "cumulative byte limit",
    reason: "Upstream response bound exhausted",
    respond: () => new Response(JSON.stringify({ malicious })),
  },
  { label: "missing body", reason: "Missing upstream body", respond: () => new Response(null) },
  {
    label: "malformed UTF-8",
    reason: "Invalid upstream UTF-8",
    respond: () => new Response(Buffer.concat([Buffer.from(malicious), Buffer.from([0xc3, 0x28])])),
  },
  {
    label: "malformed JSON",
    reason: "Invalid upstream JSON",
    respond: () => new Response(`{"remote":"${malicious}"`),
  },
  {
    label: "invalid data shape",
    reason: "Invalid upstream data",
    respond: () => new Response(JSON.stringify([malicious])),
  },
  {
    label: "foreign pagination",
    reason: "Invalid upstream pagination",
    respond: () => new Response("{}", { headers: { link: `<${malicious}>; rel="next"` } }),
  },
  {
    label: "invalid pagination URL",
    reason: "Invalid upstream pagination",
    respond: () => new Response("{}", { headers: { link: '<https://[invalid>; rel="next"' } }),
  },
  {
    label: "network rejection",
    reason: "Upstream network failure",
    respond: () =>
      Promise.try(() => {
        throw new Error(malicious);
      }),
  },
  {
    label: "untrusted SyntaxError",
    reason: "Upstream network failure",
    respond: () =>
      Promise.try(() => {
        throw new SyntaxError(malicious);
      }),
  },
  {
    label: "stream read failure",
    reason: "Upstream network failure",
    respond: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(malicious));
            controller.error(new Error(malicious));
          },
        }),
      ),
  },
  ...([403, 429, 500] as const).map((status) => ({
    label: `HTTP ${status}`,
    reason: status === 500 ? "Upstream unavailable" : "Upstream access refused or rate limited",
    respond: () => new Response(malicious, { headers: { link: malicious }, status }),
  })),
];

describe.each(stages.map((stage, index) => ({ index, stage })))(
  "safe failures at $stage request $index",
  ({ stage, index }) => {
    it.each(failures)("reports $label without remote text or a retry", async (failure) => {
      const fetcher = vi.fn<typeof fetch>();
      for (const response of responses.slice(0, index)) {
        fetcher.mockResolvedValueOnce(new Response(JSON.stringify(response)));
      }
      fetcher.mockImplementationOnce(() => Promise.try(() => failure.respond()));
      const priorBytes = responses
        .slice(0, index)
        .reduce((total, response) => total + Buffer.byteLength(JSON.stringify(response)), 0);
      const transport = githubTransport(fetcher, {
        responseBytes: failure.bytes === "response" ? 1024 : 4 * 1024 * 1024,
        totalBytes: failure.bytes === "total" ? priorBytes + 1 : 32 * 1024 * 1024,
      });
      const result = await checkUpstream(baseline, { now: () => 0, transport });
      const expected = {
        baseline: base,
        reason: failure.reason,
        stage,
        status: "inconclusive",
        ...(index > 0 ? { head } : {}),
      };
      // Exact output also rules out raw errors, stacks, headers, bodies and request paths.
      expect(result).toEqual(expected);
      expect(runOutput(result)).toEqual({
        exitCode: 1,
        stderr: `{"status":"inconclusive","reason":${JSON.stringify(failure.reason)},"stage":${JSON.stringify(stage)},"baseline":${JSON.stringify(base)}${index > 0 ? `,"head":${JSON.stringify(head)}` : ""}}\n`,
        stdout: "",
      });
      expect(fetcher).toHaveBeenCalledTimes(index + 1);
      for (const [, options] of fetcher.mock.calls) {
        expect(options).toMatchObject({ credentials: "omit", method: "GET", redirect: "error" });
      }
    });
  },
);

it.each([
  [
    '<https://api.github.com/repos/get-bb/bb/compare/RANGE?per_page=100&page=3>; rel="next"',
    "Incomplete upstream pagination",
  ],
  [
    '<https://api.github.com/repos/get-bb/bb/compare/RANGE?per_page=100&page=2>; rel="last"',
    "Incomplete upstream pagination",
  ],
  [`<${malicious}>; rel="next"`, "Invalid upstream pagination"],
  ['<https://[invalid>; rel="next"', "Invalid upstream pagination"],
])("reports rejected comparison pagination %s", async (link, reason) => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify(responses[0])))
    .mockResolvedValueOnce(
      new Response("{}", { headers: { link: link.replace("RANGE", `${base}...${head}`) } }),
    );
  const result = await checkUpstream(baseline, {
    now: () => 0,
    transport: githubTransport(fetcher),
  });
  expect(result).toEqual({
    baseline: base,
    head,
    reason,
    stage: "comparison",
    status: "inconclusive",
  });
  expect(runOutput(result).exitCode).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("reports baseline-stage failures without making requests", async () => {
  const transport = vi.fn();
  const result = await checkUpstream(
    { ...baseline, revision: malicious },
    { now: () => 0, transport },
  );
  expect(result).toEqual({
    reason: "Missing or invalid baseline or upstream data",
    stage: "baseline",
    status: "inconclusive",
  });
  expect(transport).not.toHaveBeenCalled();
});

it("retains the request-timeout category and stage", async () => {
  vi.useFakeTimers();
  try {
    const transport = vi.fn<Transport>(() => Promise.withResolvers<never>().promise);
    const pending = checkUpstream(baseline, { bounds: { requestMs: 1 }, now: () => 0, transport });
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      baseline: base,
      reason: "Upstream request timed out",
      stage: "branch",
      status: "inconclusive",
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1].aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
