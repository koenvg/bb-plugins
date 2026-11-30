import { describe, expect, it } from "vitest";
import { ok, queuePr, reviewThread, view } from "../test/review-queue-fixtures";
import { formatQueueList, queueListOf } from "./queue-list";
import type { QueueList } from "./queue-list";

const listed = function listed(result: Parameters<typeof queueListOf>[0]): QueueList {
  const load = queueListOf(result);
  if (load.kind !== "ok") {
    throw new Error(`expected ok, got ${load.kind}`);
  }
  return load.list;
};

describe("queueListOf", () => {
  it("lists needs-review PRs before reviewed PRs, in panel order", () => {
    const list = listed(
      ok(
        view([
          queuePr({ number: 1, repo: "acme/api", review: "reviewed" }),
          queuePr({ number: 2, repo: "acme/web" }),
          queuePr({ number: 3, repo: "acme/api" }),
        ]),
      ),
    );

    expect(list.prs.map(({ key, section }) => [key, section])).toEqual([
      ["acme/web#2", "needs_review"],
      ["acme/api#3", "needs_review"],
      ["acme/api#1", "reviewed"],
    ]);
  });

  it("maps a PR to its key, title, url, author, and no marks or thread", () => {
    const list = listed(ok(view([queuePr()])));

    expect(list).toEqual({
      error: null,
      loadedAt: "2026-10-02T09:30:00.000Z",
      prs: [
        {
          author: "alice",
          key: "acme/api#15",
          labels: [],
          marks: [],
          section: "needs_review",
          thread: null,
          title: "Add rate limits",
          url: "https://github.com/acme/api/pull/15",
        },
      ],
      truncated: false,
    });
  });

  it("marks new commits first, then the new activity", () => {
    const list = listed(
      ok(
        view([
          queuePr({
            newActivity: ["new_comments", "requested_again"],
            review: "updated_since_review",
          }),
        ]),
      ),
    );

    expect(list.prs[0]?.marks).toEqual(["New commits", "New comments", "Review requested again"]);
  });

  it.each([
    [{ returned: null, status: "running" }, "running"],
    [{ returned: null, status: "needs_you" }, "needs_you"],
    [{ returned: null, status: "idle" }, "idle"],
    [{ returned: null, status: "error" }, "failed"],
    [{ returned: "finished", status: "idle" }, "finished"],
    [{ returned: "failed", status: "idle" }, "failed"],
    [{ returned: "needs_you", status: "running" }, "needs_you"],
  ] as const)("shows the linked thread %o as %s", (thread, status) => {
    const list = listed(ok(view([queuePr({ thread: { ...reviewThread, ...thread } })])));

    expect(list.prs[0]?.thread).toEqual({ id: "thr_review", status });
  });

  it("lists the label names of a PR in GitHub order", () => {
    const labels = [
      { color: "B60205", name: "DO NOT MERGE" },
      { color: "D93F0B", name: "DO NOT REVIEW" },
    ];

    const list = listed(ok(view([queuePr({ labels })])));

    expect(list.prs[0]?.labels).toEqual(["DO NOT MERGE", "DO NOT REVIEW"]);
  });

  it("keeps truncated from the stored view", () => {
    expect(listed(ok(view([queuePr()], true))).truncated).toBe(true);
  });

  it("lists the last good queue with the refresh error", () => {
    const list = listed({
      kind: "error",
      lastGood: view([queuePr()]),
      message: "gh: rate limited",
    });

    expect(list.error).toBe("gh: rate limited");
    expect(list.prs.map(({ key }) => key)).toEqual(["acme/api#15"]);
  });

  it("reports the error when no queue ever loaded", () => {
    expect(queueListOf({ kind: "error", lastGood: null, message: "gh: not logged in" })).toEqual({
      kind: "error",
      message: "gh: not logged in",
    });
  });

  it("reports loading when nothing is stored", () => {
    expect(queueListOf({ kind: "loading" })).toEqual({ kind: "loading" });
  });
});

describe("formatQueueList", () => {
  it("prints one line per PR under its section, with the error first", () => {
    const list = listed({
      kind: "error",
      lastGood: view([
        queuePr({ number: 1, review: "updated_since_review", thread: reviewThread }),
        queuePr({ author: null, number: 2, review: "reviewed", title: "Fix cache" }),
      ]),
      message: "gh: rate limited",
    });

    expect(formatQueueList(list)).toBe(
      [
        "Error: gh: rate limited",
        "Showing the queue loaded at 2026-10-02T09:30:00.000Z",
        "Needs review",
        "  acme/api#1  Add rate limits  by alice  [New commits]  thread thr_review running",
        "Reviewed",
        "  acme/api#2  Fix cache",
        "",
      ].join("\n"),
    );
  });

  it("prints the label names after the marks", () => {
    const list = listed(
      ok(
        view([
          queuePr({
            labels: [{ color: "D93F0B", name: "DO NOT REVIEW" }],
            review: "updated_since_review",
          }),
        ]),
      ),
    );

    expect(formatQueueList(list)).toContain(
      "  acme/api#15  Add rate limits  by alice  [New commits]  labels: DO NOT REVIEW\n",
    );
  });

  it("says when the queue is empty", () => {
    expect(formatQueueList(listed(ok(view([]))))).toBe("No pull requests in the review queue\n");
  });
});
