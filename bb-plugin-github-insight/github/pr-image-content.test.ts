import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as unknown[][],
  error: null as object | null,
  stdout: (_args: string[]): string | Buffer => "",
}));
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return {
    execFile: Object.assign(() => {}, {
      [promisify.custom]: (...args: unknown[]) => {
        state.calls.push(args);
        return Object.assign(
          state.error
            ? Promise.reject(state.error)
            : Promise.resolve({ stdout: state.stdout(args[1] as string[]) }),
          { child: { stdin: { end: () => {} } } },
        );
      },
    }),
  };
});
const fetchCalls = vi.hoisted(() => [] as string[]);
vi.stubGlobal("fetch", (url: string) => {
  fetchCalls.push(url);
  return Promise.resolve(
    Response.json({ merge_base_commit: { sha: "3333333333333333333333333333333333333333" } }),
  );
});
const { default: host } = await import("../host");
const request = {
  owner: "private-owner",
  path: "images/a b#?.png",
  repo: "private-repo",
  sha: "1111111111111111111111111111111111111111",
};
const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
const blobSha = "2222222222222222222222222222222222222222";
const contentsUrl =
  "repos/private-owner/private-repo/contents/images/a%20b%23%3F.png?ref=1111111111111111111111111111111111111111";
const serve = function serve(contents: object, blob: object = {}) {
  state.stdout = (args) =>
    JSON.stringify(args[1].includes("/git/blobs/") ? blob : { sha: blobSha, ...contents });
};
const readyPng = {
  content: "iVBORw0KGgoAAAAA",
  kind: "ready",
  mime: "image/png",
  sizeBytes: 12,
};
const resetGh = function resetGh() {
  state.calls = [];
  state.error = null;
};
describe("authenticated bounded image host", () => {
  it("reads base64 content from the JSON contents response at a literal immutable ref", async () => {
    resetGh();
    serve({ content: `${png.toString("base64")}\n`, encoding: "base64", size: 12 });
    const { signal } = new AbortController();
    expect(await host.handlers.readPrImage(request, { signal } as never)).toEqual(readyPng);
    expect(state.calls.map((call) => call[1])).toEqual([["api", contentsUrl]]);
    expect(state.calls[0]?.[2]).toMatchObject({ signal });
  });
  it("reads the blob when the contents response omits content for files over 1 MB", async () => {
    resetGh();
    serve(
      { content: "", encoding: "none", size: 12 },
      { content: png.toString("base64"), encoding: "base64", sha: blobSha, size: 12 },
    );
    expect(
      await host.handlers.readPrImage(request, { signal: new AbortController().signal } as never),
    ).toEqual(readyPng);
    expect(state.calls.map((call) => call[1])).toEqual([
      ["api", contentsUrl],
      ["api", `repos/private-owner/private-repo/git/blobs/${blobSha}`],
    ]);
  });
  it("does not download content over the preview limit", async () => {
    resetGh();
    serve({ content: "", encoding: "none", size: 4 * 1024 * 1024 + 1 });
    expect(
      await host.handlers.readPrImage(request, { signal: new AbortController().signal } as never),
    ).toMatchObject({ code: "too_large", kind: "error" });
    expect(state.calls).toHaveLength(1);
  });
  it("rejects content shorter than the reported size", async () => {
    resetGh();
    serve({ content: png.toString("base64"), encoding: "base64", size: 13 });
    expect(
      await host.handlers.readPrImage(request, { signal: new AbortController().signal } as never),
    ).toMatchObject({ code: "read", kind: "error" });
  });
  it("rejects repository and path traversal before starting gh", async () => {
    resetGh();
    await Array.fromAsync(
      [
        { ...request, repo: ".." },
        { ...request, path: "../secret.png" },
      ],
      async (input) => {
        expect(
          await host.handlers.readPrImage(input, { signal: new AbortController().signal } as never),
        ).toMatchObject({ code: "read", kind: "error" });
      },
    );
    expect(state.calls).toEqual([]);
  });
  it("compares pinned fork refs through the authenticated GitHub API in the base repository", async () => {
    const { signal } = new AbortController();
    expect(
      await host.handlers.fetchImageMergeBase(
        {
          baseRepo: { owner: "base-owner", repo: "private-repo" },
          baseSha: "1111111111111111111111111111111111111111",
          headRepo: { owner: "fork-owner", repo: "renamed-fork" },
          headSha: "2222222222222222222222222222222222222222",
        },
        { signal } as never,
      ),
    ).toEqual({
      data: { merge_base_commit: { sha: "3333333333333333333333333333333333333333" } },
      ok: true,
    });
    expect(fetchCalls).toEqual([
      "https://api.github.com/repos/base-owner/private-repo/compare/1111111111111111111111111111111111111111...fork-owner%3A2222222222222222222222222222222222222222",
    ]);
  });
  it.each([
    [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stdout: "partial" }, "too_large"],
    [{ stderr: "secret token HTTP 403", stdout: "partial" }, "auth"],
    [{ stderr: "secret HTTP 404" }, "missing"],
    [{ code: "ABORT_ERR" }, "read"],
    [{ killed: true }, "read"],
  ])("returns sanitized failures without partial data", async (failure, code) => {
    resetGh();
    state.error = failure;
    const result = await host.handlers.readPrImage(request, {
      signal: new AbortController().signal,
    } as never);
    expect(result).toMatchObject({ code, kind: "error" });
    expect(JSON.stringify(result)).not.toMatch(/secret|partial|token/u);
  });
});
