import { describe, expect, it } from "vitest";
import recordedThreads from "../test/fixtures/pr-25259-review-threads.json";
import { collectReviewThreads, MAX_THREAD_PAGES, parseReviewThreads } from "./review-threads";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const threadsPage = function threadsPage(
  nodes: unknown[],
  pagination?: { hasNextPage: boolean; endCursor: string | null },
) {
  const pageInfo = pagination ?? {
    endCursor: null,
    hasNextPage: false,
  };
  return { data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo } } } } };
};

const threadNode = function threadNode(id: string) {
  return {
    comments: { nodes: [], totalCount: 0 },
    diffSide: "RIGHT",
    id,
    isOutdated: false,
    isResolved: false,
    line: 1,
    originalLine: 1,
    path: "src/a.ts",
  };
};

const byId = function byId(id: string) {
  return requireFixtureValue(
    parseReviewThreads([recordedThreads]).find((thread) => thread.id === id),
  );
};

describe("parseReviewThreads", () => {
  it("reads an open thread with its line and side", () => {
    expect(byId("PRRT_kwDOHI7l-86jxula")).toMatchObject({
      line: 46,
      originalLine: 44,
      outdated: false,
      path: "apps/shell/e2e/catalog/integrations/components/asset/generic-configuration/createDatabricksOutboundSyncConfigurationComponent.ts",
      resolved: false,
      side: "RIGHT",
    });
  });

  it("reads a resolved thread", () => {
    expect(byId("PRRT_kwDOHI7l-86jvKxS")).toMatchObject({ resolved: true });
  });

  it("reads an outdated thread without a line", () => {
    expect(byId("PRRT_kwDOHI7l-86jx0SN")).toMatchObject({
      line: null,
      originalLine: 32,
      outdated: true,
    });
  });

  it("reads all comments of a thread with replies, in order", () => {
    const thread = byId("PRRT_kwDOHI7l-86jx0SN");

    expect(thread.comments.map(({ author, createdAt }) => [author, createdAt])).toEqual([
      ["a-bandziuk", "2026-09-18T14:39:06Z"],
      ["RuslanPleskunCollibra", "2026-09-18T15:18:00Z"],
    ]);
    expect(thread.comments[0]).toMatchObject({
      body: expect.stringContaining("actionTimeout"),
      diffHunk: expect.stringMatching(/^@@ -10,22 \+14,31 @@/u),
      url: expect.stringContaining("#discussion_r"),
    });
  });

  it("names a deleted account ghost, as GitHub does", () => {
    const node = threadNode("t1");
    node.comments.nodes = [
      {
        author: null,
        body: "hi",
        bodyHTML: "<p>hi</p>",
        createdAt: "2026-09-18T14:39:06Z",
        diffHunk: "@@ -1 +1 @@",
        id: "c1",
        url: "https://github.com/o/r/pull/1#discussion_r1",
      },
    ] as never[];
    node.comments.totalCount = 1;

    expect(parseReviewThreads([threadsPage([node])])[0].comments[0].author).toBe("ghost");
  });

  it("tells when GitHub has more comments than the page holds", () => {
    const node = threadNode("t1");
    node.comments.totalCount = 101;

    expect(parseReviewThreads([threadsPage([node])])[0].hasMoreComments).toBe(true);
    expect(byId("PRRT_kwDOHI7l-86jx0SN").hasMoreComments).toBe(false);
  });
});

const comment = (id: string, author: unknown, publishedAt: string | null) => ({
  author,
  body: "hi",
  bodyHTML: "<p>hi</p>",
  createdAt: "2026-10-01T09:00:00Z",
  diffHunk: "@@ -1 +1 @@",
  id,
  publishedAt,
  url: `https://github.com/o/r/pull/1#discussion_${id}`,
});

describe("collectReviewThreads", () => {
  it("follows the cursor and joins all pages", async () => {
    const asked: (string | null)[] = [];
    const { threads, complete } = await collectReviewThreads((after) =>
      Promise.try(() => {
        asked.push(after);
        return after === null
          ? threadsPage([threadNode("t1")], { endCursor: "c1", hasNextPage: true })
          : threadsPage([threadNode("t2")]);
      }),
    );

    expect(asked).toEqual([null, "c1"]);
    expect(threads.map((thread) => thread.id)).toEqual(["t1", "t2"]);
    expect(complete).toBe(true);
  });

  it(`stops after ${MAX_THREAD_PAGES} pages and says the list is not complete`, async () => {
    let calls = 0;
    const { complete } = await collectReviewThreads(() =>
      Promise.try(() => {
        calls += 1;
        return threadsPage([threadNode(`t${calls}`)], { endCursor: "next", hasNextPage: true });
      }),
    );

    expect(calls).toBe(MAX_THREAD_PAGES);
    expect(complete).toBe(false);
  });

  it("lists the comments of other people with their publish time", async () => {
    const node = threadNode("t1");
    node.comments.nodes = [
      comment("c1", { __typename: "User", login: "alice" }, "2026-10-01T11:00:00Z"),
      comment("c2", { __typename: "User", login: "me" }, null),
      comment("c3", { __typename: "Bot", login: "renovate" }, null),
      comment("c4", null, null),
    ] as never[];
    const page = { data: { viewer: { login: "me" }, ...threadsPage([node]).data } };

    const { othersComments } = await collectReviewThreads(() => Promise.try(() => page));

    expect(othersComments).toEqual([{ id: "c1", postedAt: "2026-10-01T11:00:00Z" }]);
  });

  it("lists no comments of other people without a viewer", async () => {
    const result = await collectReviewThreads(() => Promise.try(() => recordedThreads));
    expect(result.othersComments).toEqual([]);
  });
});
