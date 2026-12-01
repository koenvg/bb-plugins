import { describe, expect, it, vi } from "vitest";
import { setup, linkedPr, ok, failed, prHeadResponse } from "./test/plugin-harness";
import { imageBasisKey } from "./core/pr-image-basis";
import type { ReviewResult } from "./contract";
import threads from "./test/fixtures/pr-25259-review-threads.json";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const headSha = "1111111111111111111111111111111111111111";
const baseSha = "2222222222222222222222222222222222222222";
const mergeBaseSha = "3333333333333333333333333333333333333333";
const head = function head(sha = headSha) {
  const response = prHeadResponse({ oid: sha });
  return {
    data: {
      repository: {
        pullRequest: {
          ...response.data.repository.pullRequest,
          baseRefOid: baseSha,
          baseRepository: { name: "frontend", owner: { login: "collibra" } },
          headRepository: { name: "frontend", owner: { login: "fork-owner" } },
        },
      },
    },
  };
};
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
const fixture = async function fixture(status = "renamed", moving = false, path = "new.png") {
  let reads = 0;
  const harness = await setup({
    host: ({ method }) => {
      if (method === "fetchPrHead") {
        return ok(
          head(moving && (reads += 1) > 1 ? "4444444444444444444444444444444444444444" : headSha),
        );
      }
      if (method === "fetchPrFiles") {
        return ok([{ filename: path, previous_filename: "old.png", status }]);
      }
      if (method === "fetchReviewThreads") {
        return ok(threads);
      }
      if (method === "fetchImageMergeBase") {
        return ok({ merge_base_commit: { sha: mergeBaseSha } });
      }
      if (method === "readPrImage") {
        return { content: "iVBORw0KGgoAAAAA", kind: "ready", mime: "image/png", sizeBytes: 12 };
      }
      throw new Error(`Unexpected ${method}`);
    },
    pullRequests: { env_1: linkedPr(43) },
    threads: [{ environmentId: "env_1", id: "thr_1" }],
  });
  const review = (await harness.behavior.callRpc("getReview", { threadId: "thr_1" })) as Extract<
    ReviewResult,
    { kind: "ok" }
  >;
  expect(review.kind).toBe("ok");
  return { harness, review };
};
describe("PR image RPC", () => {
  it.each(["head", "files"])(
    "starts review threads while %s is pending inside the revision bracket",
    async (boundary) => {
      const pending = deferred<unknown>();
      const events: string[] = [];
      let headReads = 0;
      const harness = await setup({
        host: ({ method }) => {
          if (method === "fetchPrHead") {
            events.push("head");
            if ((headReads += 1) === 1 && boundary === "head") {
              return pending.promise;
            }
            return ok(head());
          }
          if (method === "fetchPrFiles") {
            events.push("files");
            return boundary === "files"
              ? pending.promise
              : ok([{ filename: "new.png", status: "added" }]);
          }
          if (method === "fetchReviewThreads") {
            events.push("threads");
            return ok(threads);
          }
          if (method === "fetchImageMergeBase") {
            events.push("compare");
            return ok({ merge_base_commit: { sha: mergeBaseSha } });
          }
          throw new Error(`Unexpected ${method}`);
        },
        pullRequests: { env_1: linkedPr(43) },
        threads: [{ environmentId: "env_1", id: "thr_1" }],
      });
      const loading = harness.behavior.callRpc("getReview", { threadId: "thr_1" });
      try {
        await vi.waitFor(() => expect(events).toEqual(["head", "files", "threads"]));
      } finally {
        pending.resolve(
          boundary === "head" ? ok(head()) : ok([{ filename: "new.png", status: "added" }]),
        );
        await loading;
      }
      expect(await loading).toMatchObject({
        files: [{ patch: null, path: "new.png", previousPath: null, status: "added" }],
        head: { oid: headSha },
        imageBasis: { headSha, mergeBaseSha },
        kind: "ok",
      });
      expect(events).toEqual(["head", "files", "threads", "files", "head", "compare"]);
    },
  );

  it.each([
    { expectedFiles: [], files: [], name: "empty" },
    {
      expectedFiles: [
        {
          patch: "@@ -1 +1 @@\n-old\n+new",
          path: "readme.md",
          previousPath: null,
          status: "modified",
        },
        { patch: null, path: "logo.svg", previousPath: null, status: "added" },
      ],
      files: [
        { filename: "readme.md", patch: "@@ -1 +1 @@\n-old\n+new", status: "modified" },
        { filename: "logo.svg", status: "added" },
      ],
      name: "text and SVG only",
    },
  ])("skips optional image revisions for $name file lists", async ({ files, expectedFiles }) => {
    const calls: string[] = [];
    const harness = await setup({
      host: ({ method }) => {
        calls.push(method);
        if (method === "fetchPrHead") {
          return ok(head());
        }
        if (method === "fetchPrFiles") {
          return ok(files);
        }
        if (method === "fetchReviewThreads") {
          return ok(threads);
        }
        throw new Error(`Unexpected ${method}`);
      },
      pullRequests: { env_1: linkedPr(43) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });
    const review = (await harness.behavior.callRpc("getReview", {
      threadId: "thr_1",
    })) as ReviewResult;
    expect(review).toMatchObject({ head: { oid: headSha }, imageBasis: null, kind: "ok" });
    if (review.kind !== "ok") {
      throw new Error("Expected loaded review");
    }
    expect(review.files).toEqual(expectedFiles);
    expect(calls).toEqual(["fetchPrHead", "fetchPrFiles", "fetchReviewThreads"]);
  });

  it("resolves image basis for a rename whose previous path alone is raster", async () => {
    const { harness, review } = await fixture("renamed", false, "renamed.bin");
    expect(review.imageBasis).toEqual({
      baseRepo: { owner: "collibra", repo: "frontend" },
      baseSha,
      headRepo: { owner: "fork-owner", repo: "frontend" },
      headSha,
      hostId: "host-1",
      mergeBaseSha,
    });
    expect(
      await harness.behavior.callRpc("getPrImage", {
        expectedBasisKey: imageBasisKey(requireFixtureValue(review.imageBasis)),
        path: "renamed.bin",
        side: "before",
        threadId: "thr_1",
      }),
    ).toEqual({ content: "iVBORw0KGgoAAAAA", kind: "ready", mime: "image/png", sizeBytes: 12 });
    expect(
      harness.experimental_hostRpcCalls
        .filter(({ method }) => method === "readPrImage")
        .map(({ input }) => input),
    ).toEqual([{ owner: "collibra", path: "old.png", repo: "frontend", sha: mergeBaseSha }]);
  });

  it.each(["files", "threads"])(
    "propagates %s failure while its sibling is pending and handles later sibling failure",
    async (failing) => {
      const files = deferred<unknown>();
      const threadRead = deferred<unknown>();
      const events: string[] = [];
      const harness = await setup({
        host: ({ method }) => {
          events.push(method);
          if (method === "fetchPrHead") {
            return ok(head());
          }
          if (method === "fetchPrFiles") {
            return files.promise;
          }
          if (method === "fetchReviewThreads") {
            return threadRead.promise;
          }
          throw new Error(`Unexpected ${method}`);
        },
        pullRequests: { env_1: linkedPr(43) },
        threads: [{ environmentId: "env_1", id: "thr_1" }],
      });
      let result: unknown = null;
      const loading = harness.behavior.callRpc("getReview", { threadId: "thr_1" }).then((value) => {
        result = value;
        return value;
      });
      try {
        await vi.waitFor(() =>
          expect(events).toEqual(["fetchPrHead", "fetchPrFiles", "fetchReviewThreads"]),
        );
        (failing === "files" ? files : threadRead).resolve(
          failed({ kind: "failed", message: `${failing} failed` }),
        );
        await vi.waitFor(() =>
          expect(result).toEqual({ kind: "error", message: `${failing} failed` }),
        );
      } finally {
        files.resolve(failed({ kind: "failed", message: "files failed" }));
        threadRead.resolve(failed({ kind: "failed", message: "threads failed" }));
        await loading;
      }
    },
  );
  it("uses the true merge base and private fork host identity, not base tip", async () => {
    const { harness, review } = await fixture();
    expect(review.imageBasis).toEqual({
      baseRepo: { owner: "collibra", repo: "frontend" },
      baseSha,
      headRepo: { owner: "fork-owner", repo: "frontend" },
      headSha,
      hostId: "host-1",
      mergeBaseSha,
    });
    await Array.fromAsync(["before", "after"], async (side) => {
      expect(
        await harness.behavior.callRpc("getPrImage", {
          expectedBasisKey: imageBasisKey(requireFixtureValue(review.imageBasis)),
          path: "new.png",
          side,
          threadId: "thr_1",
        }),
      ).toEqual({ content: "iVBORw0KGgoAAAAA", kind: "ready", mime: "image/png", sizeBytes: 12 });
    });
    expect(
      harness.experimental_hostRpcCalls
        .filter(({ method }) => method === "readPrImage")
        .map(({ input, hostId }) => ({ hostId, input })),
    ).toEqual([
      {
        hostId: "host-1",
        input: { owner: "collibra", path: "old.png", repo: "frontend", sha: mergeBaseSha },
      },
      {
        hostId: "host-1",
        input: { owner: "fork-owner", path: "new.png", repo: "frontend", sha: headSha },
      },
    ]);
  });
  it.each([
    ["added", "before"],
    ["removed", "after"],
  ])("does not fetch absent %s %s", async (status, side) => {
    const { harness, review } = await fixture(status);
    expect(
      await harness.behavior.callRpc("getPrImage", {
        expectedBasisKey: imageBasisKey(requireFixtureValue(review.imageBasis)),
        path: "new.png",
        side,
        threadId: "thr_1",
      }),
    ).toEqual({ kind: "absent" });
    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "readPrImage"),
    ).toEqual([]);
  });
  it("rejects unlisted paths and stale basis", async () => {
    const { harness, review } = await fixture();
    await Array.fromAsync(
      [
        ["other.png", imageBasisKey(requireFixtureValue(review.imageBasis))],
        ["new.png", "old-basis"],
      ],
      async ([path, key]) => {
        expect(
          await harness.behavior.callRpc("getPrImage", {
            expectedBasisKey: key,
            path,
            side: "after",
            threadId: "thr_1",
          }),
        ).toMatchObject({ code: "stale", kind: "error" });
      },
    );
  });
  it("retries file pagination when the PR head moves", async () => {
    const { harness, review } = await fixture("renamed", true);
    expect(review.imageBasis?.headSha).toBe("4444444444444444444444444444444444444444");
    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "fetchPrFiles"),
    ).toHaveLength(3);
  });
});

describe("PR body image RPC", () => {
  const request = { owner: "collibra", path: "docs/top.png", repo: "frontend", sha: headSha };
  const ready = { content: "iVBORw0KGgoAAAAA", kind: "ready", mime: "image/png", sizeBytes: 12 };

  it("reads the repo file on the host of the thread's PR", async () => {
    const harness = await setup({
      host: ({ method }) => {
        if (method === "readPrImage") {
          return ready;
        }
        throw new Error(`Unexpected ${method}`);
      },
      pullRequests: { env_1: linkedPr(43) },
      threads: [{ environmentId: "env_1", id: "thr_1" }],
    });

    expect(
      await harness.behavior.callRpc("getPrBodyImage", { threadId: "thr_1", ...request }),
    ).toEqual(ready);
    expect(
      harness.experimental_hostRpcCalls
        .filter(({ method }) => method === "readPrImage")
        .map(({ input, hostId }) => ({ hostId, input })),
    ).toEqual([{ hostId: "host-1", input: request }]);
  });

  it("reads nothing for a thread without a PR", async () => {
    const harness = await setup({ threads: [{ environmentId: null, id: "thr_1" }] });

    expect(
      await harness.behavior.callRpc("getPrBodyImage", { threadId: "thr_1", ...request }),
    ).toMatchObject({ code: "read", kind: "error" });
    expect(harness.experimental_hostRpcCalls).toEqual([]);
  });
});
