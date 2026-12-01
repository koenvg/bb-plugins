import { describe, expect, it } from "vitest";
import { setup, linkedPr, ok, prHeadResponse } from "./test/plugin-harness";
import { imageBasisKey } from "./core/pr-image-basis";
import type { ReviewResult } from "./contract";
import threads from "./test/fixtures/pr-25259-review-threads.json";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const headSha = "1111111111111111111111111111111111111111";
const baseSha = "2222222222222222222222222222222222222222";
const mergeBaseSha = "3333333333333333333333333333333333333333";
const ready = { content: "GkXfow==", kind: "ready", mime: "video/webm", sizeBytes: 4 };
const fixture = async function fixture(status = "renamed", path = "new.webm") {
  const raw = prHeadResponse({ oid: headSha });
  const harness = await setup({
    host: ({ method }) => {
      if (method === "fetchPrHead") {
        return ok({
          data: {
            repository: {
              pullRequest: {
                ...raw.data.repository.pullRequest,
                baseRefOid: baseSha,
                baseRepository: { name: "frontend", owner: { login: "collibra" } },
                headRepository: { name: "frontend", owner: { login: "private-fork" } },
              },
            },
          },
        });
      }
      if (method === "fetchPrFiles") {
        return ok([{ filename: path, previous_filename: "old.mp4", status }]);
      }
      if (method === "fetchReviewThreads") {
        return ok(threads);
      }
      if (method === "fetchImageMergeBase") {
        return ok({ merge_base_commit: { sha: mergeBaseSha } });
      }
      if (method === "readPrVideo") {
        return ready;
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
  expect(
    harness.experimental_hostRpcCalls.filter(({ method }) => method === "readPrVideo"),
  ).toHaveLength(0);
  return {
    harness,
    request: {
      expectedBasisKey: imageBasisKey(requireFixtureValue(review.imageBasis)),
      path,
      threadId: "thr_1",
    },
    review,
  };
};
describe("PR video public loader", () => {
  it.each(["renamed", "copied"])(
    "pins %s sides to the merge base and private fork on the actual host",
    async (status) => {
      const { harness, request, review } = await fixture(status);
      expect(review.imageBasis).toEqual({
        baseRepo: { owner: "collibra", repo: "frontend" },
        baseSha,
        headRepo: { owner: "private-fork", repo: "frontend" },
        headSha,
        hostId: "host-1",
        mergeBaseSha,
      });
      await Array.fromAsync(["before", "after"], async (side) => {
        expect(await harness.behavior.callRpc("getPrVideo", { ...request, side })).toEqual(ready);
      });
      expect(
        harness.experimental_hostRpcCalls
          .filter(({ method }) => method === "readPrVideo")
          .map(({ hostId, input }) => ({ hostId, input })),
      ).toEqual([
        {
          hostId: "host-1",
          input: { owner: "collibra", path: "old.mp4", repo: "frontend", sha: mergeBaseSha },
        },
        {
          hostId: "host-1",
          input: { owner: "private-fork", path: "new.webm", repo: "frontend", sha: headSha },
        },
      ]);
      expect(
        harness.experimental_hostRpcCalls.filter(({ method }) => method === "readPrImage"),
      ).toHaveLength(0);
    },
  );
  it.each([
    ["added", "before"],
    ["removed", "after"],
  ])("preserves absent %s %s", async (status, side) => {
    const { harness, request } = await fixture(status);
    expect(await harness.behavior.callRpc("getPrVideo", { ...request, side })).toEqual({
      kind: "absent",
    });
    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "readPrVideo"),
    ).toHaveLength(0);
  });
  it("rejects unlisted files and stale basis without reading video", async () => {
    const { harness, request } = await fixture();
    expect(
      await harness.behavior.callRpc("getPrVideo", {
        ...request,
        path: "secret.mp4",
        side: "after",
      }),
    ).toMatchObject({ code: "stale", kind: "error" });
    expect(
      await harness.behavior.callRpc("getPrVideo", {
        ...request,
        expectedBasisKey: "old",
        side: "before",
      }),
    ).toMatchObject({ code: "stale", kind: "error" });
    expect(
      harness.experimental_hostRpcCalls.filter(({ method }) => method === "readPrVideo"),
    ).toHaveLength(0);
  });
  it("resolves video revisions when only the previous path has a video suffix", async () => {
    const { harness, request } = await fixture("renamed", "renamed.bin");
    expect(await harness.behavior.callRpc("getPrVideo", { ...request, side: "before" })).toEqual(
      ready,
    );
    expect(await harness.behavior.callRpc("getPrVideo", { ...request, side: "after" })).toEqual(
      ready,
    );
  });
});
