import { describe, expect, it } from "vitest";
import pageOne from "../test/fixtures/pr-25337-overview-page-1.json";
import pageTwo from "../test/fixtures/pr-25337-overview-page-2.json";
import checkRunDetails from "../test/fixtures/pr-25337-check-run-details.json";
import readyToEnqueuePage from "../test/fixtures/pr-25693-overview-ready-to-enqueue.json";
import inMergeQueuePage from "../test/fixtures/pr-25597-overview-in-merge-queue.json";
import requiredChecksPage from "../test/fixtures/pr-cli-14583-overview-required-checks.json";
import supersededPageOne from "../test/fixtures/pr-27951-overview-page-1.json";
import supersededPageTwo from "../test/fixtures/pr-27951-overview-page-2.json";
import { MAX_CONTEXT_PAGES, collectInsight } from "./overview";
import type { GitHubReader } from "./overview";

const recordedPages: Record<string, unknown> = { MTAw: pageTwo, start: pageOne };

const recordedGitHub = function recordedGitHub(
  overrides: Partial<GitHubReader> = {},
): GitHubReader {
  return {
    fetchCheckRunDetails: () => Promise.try(() => checkRunDetails),
    fetchOverviewPage: (after) => Promise.try(() => recordedPages[after ?? "start"]),
    ...overrides,
  };
};

const onlyPassingChecksPage = function onlyPassingChecksPage(extraNodes: readonly unknown[] = []) {
  return {
    data: {
      repository: {
        ...pageOne.data.repository,
        pullRequest: {
          ...pageOne.data.repository.pullRequest,
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        ...pageOne.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.filter(
                          (node) => node.conclusion === "SUCCESS",
                        ),
                        ...extraNodes,
                      ],
                      pageInfo: { endCursor: null, hasNextPage: false },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
};

const queuedPage = function queuedPage(mergeQueueEntry: { position: number; state: string }) {
  return {
    data: {
      repository: {
        ...pageOne.data.repository,
        pullRequest: {
          ...pageOne.data.repository.pullRequest,
          mergeQueueEntry,
          mergeStateStatus: "BLOCKED",
        },
      },
    },
  };
};

const queuedGitHub = function queuedGitHub(state: string, position = 3): GitHubReader {
  return recordedGitHub({
    fetchOverviewPage: (after) =>
      Promise.try(() => (after === null ? queuedPage({ position, state }) : recordedPages[after])),
  });
};

describe("collectInsight on PR 25337", () => {
  it("gives the PR header", async () => {
    const { insight } = await collectInsight(recordedGitHub());

    expect(insight.pr).toEqual({
      additions: 120,
      author: "koenvg",
      baseRefName: "master",
      changedFiles: 12,
      deletions: 30,
      headOid: "2c850077d3529aa67c8178c80d09517377124ea9",
      headOwner: null,
      headRefName: "feat/ootb-domain-type-ids",
      isCrossRepository: false,
      number: 25_337,
      state: "open",
      title: "feat(*): add ootbDomainTypesIds constants and replace hardcoded domain type UUIDs",
      url: "https://github.com/collibra/frontend/pull/25337",
    });
  });

  it("keeps the PR node id out of the insight", async () => {
    const reading = await collectInsight(recordedGitHub());

    expect(reading.pullRequestId).toBe("PR_kwDOHI7l-88AAAABEiddXg");
    expect(JSON.stringify(reading.insight)).not.toContain("PR_kwDOHI7l-88AAAABEiddXg");
  });

  it("offers no merge on a PR with blockers", async () => {
    const { insight } = await collectInsight(recordedGitHub());

    expect(insight.mergeAction).toEqual({ kind: "none" });
  });

  it("gives one check per name across both pages", async () => {
    const { insight } = await collectInsight(recordedGitHub());
    const names = insight.checks.map((check) => check.name);

    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("Storybook Publish");
  });

  it("shows re-runs after a cancel as passed", async () => {
    const { insight } = await collectInsight(recordedGitHub());
    const build = insight.checks.find((check) => check.name === "trigger-testing / build / build");

    expect(build?.status).toBe("passed");
  });

  it("counts the newest run of every check by status", async () => {
    const { insight } = await collectInsight(recordedGitHub());
    const counts: Record<string, number> = {};
    for (const check of insight.checks) {
      counts[check.status] = (counts[check.status] ?? 0) + 1;
    }

    expect(counts).toMatchInlineSnapshot(`
      {
        "failed": 1,
        "passed": 98,
        "skipped": 8,
      }
    `);
  });

  it("asks annotations only for the newest failed and cancelled check runs", async () => {
    const requested: string[][] = [];

    await collectInsight(
      recordedGitHub({
        fetchCheckRunDetails: (ids) =>
          Promise.try(() => {
            requested.push(ids);
            return checkRunDetails;
          }),
      }),
    );

    expect(requested).toEqual([["CR_kwDOHI7l-88AAAAZCnoC7g"]]);
  });

  it("gives the failed Actions check its annotation as reason", async () => {
    const { insight } = await collectInsight(recordedGitHub());
    const a11y = insight.checks.find(
      (check) => check.name === "trigger-testing / a11y-test (1) / a11y-test",
    );

    expect(a11y).toEqual({
      failure: {
        annotationCount: 1,
        annotations: [
          { line: 4092, message: "Process completed with exit code 1.", path: ".github" },
        ],
        reason: "Process completed with exit code 1.",
      },
      name: "trigger-testing / a11y-test (1) / a11y-test",
      required: false,
      status: "failed",
      url: "https://github.com/collibra/frontend/actions/runs/35973768789/job/107549950702",
    });
  });

  it("keeps the link of a cancelled check without reason text", async () => {
    const page = structuredClone(pageOne);
    const { contexts } = page.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup;
    contexts.nodes = contexts.nodes.filter((node) => node.name === "run-e2e-tests-v4");
    contexts.pageInfo.hasNextPage = false;
    const { insight } = await collectInsight(
      recordedGitHub({ fetchOverviewPage: () => Promise.try(() => page) }),
    );
    const e2e = insight.checks.find((check) => check.name === "run-e2e-tests-v4");

    expect(e2e).toMatchObject({
      failure: { annotationCount: 0, annotations: [], reason: "" },
      status: "cancelled",
      url: expect.stringContaining("/job/107549298505"),
    });
  });

  it("lists the pending code owner teams before the approvals", async () => {
    const { insight } = await collectInsight(recordedGitHub());

    expect(insight.reviewers.slice(0, 2)).toEqual([
      { codeOwner: true, kind: "team", name: "workflows-frontend", state: "pending" },
      {
        codeOwner: true,
        kind: "team",
        name: "semantic-model-ontology-frontend",
        state: "pending",
      },
    ]);
    expect(insight.reviewers).toContainEqual({
      codeOwner: false,
      kind: "user",
      name: "koenvangeert",
      state: "approved",
    });
    expect(insight.reviewers).toHaveLength(11);
  });

  it("gives the merge blockers of a branch that is behind and needs review", async () => {
    const { insight } = await collectInsight(recordedGitHub());

    expect(insight.blockers).toEqual([
      { code: "checks_failed", text: "1 check failed" },
      { code: "behind", text: "Branch out of date" },
      { code: "review_required", text: "Review required" },
    ]);
  });

  it("skips the detail query when nothing failed or was cancelled", async () => {
    let detailCalls = 0;

    const { insight } = await collectInsight(
      recordedGitHub({
        fetchCheckRunDetails: () =>
          Promise.try(() => {
            detailCalls += 1;
            return checkRunDetails;
          }),
        fetchOverviewPage: () => Promise.try(() => onlyPassingChecksPage()),
      }),
    );

    expect(insight.checks.length).toBeGreaterThan(0);
    expect(detailCalls).toBe(0);
  });
});

const statusOf = (checks: readonly { name: string; status: string }[]) =>
  checks.find((check) => check.name === "UI Review")?.status;

describe("collectInsight waiting checks", () => {
  const uiReview = {
    __typename: "StatusContext",
    context: "UI Review",
    createdAt: "2026-10-08T13:45:13Z",
    description: "Go review the new and updated UI",
    isRequired: false,
    state: "PENDING",
    targetUrl: "https://www.chromatic.com/review",
  };
  const github = recordedGitHub({
    fetchOverviewPage: () => Promise.try(() => onlyPassingChecksPage([uiReview])),
  });
  it("reports a quiet pending status as waiting after every check run is done", async () => {
    const { insight } = await collectInsight(github, Date.parse("2026-10-08T13:50:00Z"));

    expect(statusOf(insight.checks)).toBe("waiting");
  });

  it("keeps a pending status running while it is still being updated", async () => {
    const { insight } = await collectInsight(github, Date.parse("2026-10-08T13:46:00Z"));

    expect(statusOf(insight.checks)).toBe("running");
  });
});

const requests = async (github: GitHubReader) => {
  const sent: string[] = [];
  await collectInsight({
    fetchCheckRunDetails: (ids) => {
      sent.push(`details:${ids.join(",")}`);
      return github.fetchCheckRunDetails(ids);
    },
    fetchOverviewPage: (after) => {
      sent.push(`overview:${after}`);
      return github.fetchOverviewPage(after);
    },
  });
  return sent;
};

describe("collectInsight merge queue", () => {
  it("gives no queue state for a PR without a queue entry", async () => {
    const { insight } = await collectInsight(recordedGitHub());

    expect(insight.mergeQueue).toBeNull();
  });

  it.each([
    ["QUEUED", "queued"],
    ["AWAITING_CHECKS", "awaiting_checks"],
    ["MERGEABLE", "merging"],
    ["LOCKED", "merging"],
    ["UNMERGEABLE", "failed"],
  ])("maps the GitHub entry state %s to %s", async (githubState, state) => {
    const { insight } = await collectInsight(queuedGitHub(githubState, 3));

    expect(insight.mergeQueue).toEqual({ position: 3, state });
  });

  it("gives no merge blockers for a queued PR", async () => {
    const { insight } = await collectInsight(queuedGitHub("QUEUED"));

    expect(insight.blockers).toEqual([]);
  });

  it("sends the same requests for a queued PR as for one without a queue entry", async () => {
    expect(await requests(queuedGitHub("QUEUED"))).toEqual(await requests(recordedGitHub()));
  });
});

const recordedPage = (page: unknown) =>
  recordedGitHub({ fetchOverviewPage: () => Promise.try(() => page) });

describe("collectInsight on a merge queue repo", () => {
  it("offers enqueue with no merge blockers for a PR that is ready to enqueue", async () => {
    const { insight } = await collectInsight(recordedPage(readyToEnqueuePage));

    expect(insight.blockers).toEqual([]);
    expect(insight.mergeQueue).toBeNull();
    expect(insight.mergeAction).toEqual({ kind: "enqueue" });
  });

  it("gives the queue position and state of a queued PR", async () => {
    const { insight } = await collectInsight(recordedPage(inMergeQueuePage));

    expect(insight.mergeQueue).toEqual({ position: 1, state: "awaiting_checks" });
    expect(insight.blockers).toEqual([]);
    expect(insight.mergeAction).toEqual({ kind: "queued" });
  });
});

const readyPage = function readyPage(
  overrides: Record<string, unknown> = {},
  extraNodes: readonly unknown[] = [],
) {
  const { repository } = onlyPassingChecksPage(extraNodes).data;
  return {
    data: {
      repository: {
        ...repository,
        autoMergeAllowed: true,
        pullRequest: {
          ...repository.pullRequest,
          isMergeQueueEnabled: false,
          mergeStateStatus: "CLEAN",
          ...overrides,
        },
        squashMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
      },
    },
  };
};

describe("collectInsight superseded runs", () => {
  it("drops the cancelled jobs of workflow runs that a later run replaced on the same commit", async () => {
    const { insight } = await collectInsight(
      recordedGitHub({
        fetchCheckRunDetails: () => Promise.try(() => ({ data: { nodes: [] } })),
        fetchOverviewPage: (after) =>
          Promise.try(() => (after === null ? supersededPageOne : supersededPageTwo)),
      }),
    );

    expect(insight.checks.filter((check) => check.status === "cancelled")).toEqual([]);
    expect(insight.checks.map((check) => check.name)).toContain("run-e2e-tests-v4 (1, 4)");
    expect(insight.checks.map((check) => check.name)).not.toContain("run-e2e-tests-v4");
  });
});

describe("collectInsight merge action", () => {
  const cancelledRun = {
    ...requiredChecksPage.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup
      .contexts.nodes[0],
    conclusion: "CANCELLED",
    databaseId: 1,
    id: "cancelled-ci",
    isRequired: false,
    name: "CI",
  };

  it.each([
    ["UNSTABLE", false, false, 0, 1, "1 check cancelled"],
    ["UNSTABLE", true, true, 0, 1, "1 check cancelled"],
    ["BLOCKED", false, true, 0, 1, "1 check cancelled"],
    ["BLOCKED", true, false, 0, 1, "1 check cancelled"],
    ["UNSTABLE", false, false, 2, 3, "2 checks failed, 3 checks cancelled"],
  ] as const)(
    "blocks cancelled CI under %s with required=%s, queue=%s, failed=%s, cancelled=%s",
    async (mergeStateStatus, isRequired, isMergeQueueEnabled, failed, cancelled, text) => {
      const nodes = [
        ...Array.from({ length: failed }, (_, index) => ({
          ...cancelledRun,
          conclusion: "FAILURE",
          id: `failed-${index}`,
          isRequired,
          name: `failed-${index}`,
        })),
        ...Array.from({ length: cancelled }, (_, index) => ({
          ...cancelledRun,
          id: `cancelled-${index}`,
          isRequired,
          name: `cancelled-${index}`,
        })),
      ];
      const { insight } = await collectInsight(
        recordedGitHub({
          fetchOverviewPage: () =>
            Promise.try(() =>
              readyPage(
                { isMergeQueueEnabled, mergeStateStatus, reviewDecision: "APPROVED" },
                nodes,
              ),
            ),
        }),
      );

      expect(insight.blockers).toEqual([
        { code: failed > 0 ? "checks_failed" : "checks_cancelled", text },
      ]);
      expect(insight.mergeAction).toEqual({ kind: "none" });
      expect(insight.autoMergeAction).toEqual({ kind: "none" });
    },
  );

  it.each([
    ["CLEAN", false, false, { kind: "merge", method: "SQUASH" }],
    ["CLEAN", true, true, { kind: "enqueue" }],
    ["HAS_HOOKS", false, true, { kind: "enqueue" }],
    ["HAS_HOOKS", true, false, { kind: "merge", method: "SQUASH" }],
    ["UNSTABLE", false, false, { kind: "merge", method: "SQUASH" }],
    ["UNSTABLE", true, true, { kind: "enqueue" }],
  ] as const)(
    "keeps CI blocking under %s with required=%s, queue=%s until the rerun passes",
    async (mergeStateStatus, isRequired, isMergeQueueEnabled, readyAction) => {
      const cancelled = { ...cancelledRun, isRequired };
      let nodes: readonly unknown[] = [cancelled];
      const read = () =>
        collectInsight(
          recordedGitHub({
            fetchOverviewPage: () =>
              Promise.try(() =>
                readyPage(
                  { isMergeQueueEnabled, mergeStateStatus, reviewDecision: "APPROVED" },
                  nodes,
                ),
              ),
          }),
          Date.parse("2026-10-08T14:00:00Z"),
        );

      const result = await read();
      const initial = result.insight;
      expect
        .soft(initial.blockers)
        .toEqual([{ code: "checks_cancelled", text: "1 check cancelled" }]);
      expect.soft(initial.mergeAction).toEqual({ kind: "none" });
      expect.soft(initial.autoMergeAction).toEqual({ kind: "none" });

      const rerun = { ...cancelled, databaseId: 2, id: "newer-ci" };
      nodes = [cancelled, { ...rerun, conclusion: null, startedAt: null, status: "QUEUED" }];
      const result2 = await read();
      const queued = result2.insight;
      expect.soft(queued.blockers).toEqual([{ code: "checks_running", text: "1 check running" }]);
      expect.soft(queued.mergeAction).toEqual({ kind: "none" });

      nodes = [cancelled, { ...rerun, conclusion: null, status: "IN_PROGRESS" }];
      const result3 = await read();
      const running = result3.insight;
      expect.soft(running.blockers).toEqual([{ code: "checks_running", text: "1 check running" }]);
      expect.soft(running.mergeAction).toEqual({ kind: "none" });

      nodes = [cancelled, { ...rerun, conclusion: "FAILURE" }];
      const result4 = await read();
      const failed = result4.insight;
      expect.soft(failed.blockers).toEqual([{ code: "checks_failed", text: "1 check failed" }]);
      expect.soft(failed.mergeAction).toEqual({ kind: "none" });
      expect.soft(failed.autoMergeAction).toEqual({ kind: "none" });

      const passed = { ...rerun, conclusion: "SUCCESS" };
      nodes = [
        cancelled,
        passed,
        {
          __typename: "StatusContext",
          context: "UI Review",
          createdAt: "2026-10-08T13:45:00Z",
          description: "Review the UI",
          isRequired,
          state: "PENDING",
          targetUrl: "https://example.com/review",
        },
      ];
      const result5 = await read();
      const waiting = result5.insight;
      expect
        .soft(waiting.blockers)
        .toEqual([{ code: "checks_waiting", text: "UI Review waiting for you" }]);
      expect.soft(waiting.mergeAction).toEqual({ kind: "none" });

      nodes = [cancelled, passed, { ...cancelled, conclusion: "SKIPPED", name: "not-needed" }];
      const result6 = await read();
      const successful = result6.insight;
      expect.soft(successful.blockers).toEqual([]);
      expect.soft(successful.mergeAction).toEqual(readyAction);
      expect.soft(successful.autoMergeAction).toEqual({ kind: "none" });
    },
  );

  it("merges a clean PR with the user's default method", async () => {
    const { insight } = await collectInsight(
      recordedGitHub({ fetchOverviewPage: () => Promise.try(() => readyPage()) }),
    );

    expect(insight.mergeAction).toEqual({ kind: "merge", method: "SQUASH" });
  });

  it("offers enqueue instead of merge when the base branch has a merge queue", async () => {
    const { insight } = await collectInsight(
      recordedGitHub({
        fetchOverviewPage: () => Promise.try(() => readyPage({ isMergeQueueEnabled: true })),
      }),
    );

    expect(insight.mergeAction).toEqual({ kind: "enqueue" });
  });
});

describe("collectInsight paging", () => {
  it("follows the contexts cursor to the last page", async () => {
    const cursors: (string | null)[] = [];
    const github = recordedGitHub();

    await collectInsight({
      ...github,
      fetchOverviewPage: (after) => {
        cursors.push(after);
        return github.fetchOverviewPage(after);
      },
    });

    expect(cursors).toEqual([null, "MTAw"]);
  });

  it("stops after the page limit", async () => {
    let calls = 0;

    await collectInsight(
      recordedGitHub({
        fetchOverviewPage: () =>
          Promise.try(() => {
            calls += 1;
            return pageOne;
          }),
      }),
    );

    expect(calls).toBe(MAX_CONTEXT_PAGES);
  });

  it("rejects a response without a pull request", async () => {
    await expect(
      collectInsight(
        recordedGitHub({
          fetchOverviewPage: () =>
            Promise.try(() => ({
              data: { repository: { pullRequest: null } },
            })),
        }),
      ),
    ).rejects.toThrow();
  });
});

const withPullRequest = function withPullRequest(overrides: Record<string, unknown>) {
  const { repository } = requiredChecksPage.data;
  return {
    data: {
      repository: { ...repository, pullRequest: { ...repository.pullRequest, ...overrides } },
    },
  };
};

const cliGitHub = function cliGitHub(page: unknown = requiredChecksPage): GitHubReader {
  return recordedGitHub({ fetchOverviewPage: () => Promise.try(() => page) });
};

describe("collectInsight on cli/cli PR 14583", () => {
  it("gives the branches, author, and diff size", async () => {
    const { insight } = await collectInsight(cliGitHub());

    expect(insight.pr).toMatchObject({
      additions: 122,
      author: "BagToad",
      baseRefName: "trunk",
      changedFiles: 1,
      deletions: 0,
      headOwner: null,
      headRefName: "bagtoad/add-accessibility-md",
      isCrossRepository: false,
    });
  });

  it("names the fork owner of a fork PR", async () => {
    const { insight } = await collectInsight(
      cliGitHub(
        withPullRequest({ headRepositoryOwner: { login: "alice" }, isCrossRepository: true }),
      ),
    );

    expect(insight.pr.headOwner).toBe("alice");
  });

  it("gives no author for a deleted account", async () => {
    const { insight } = await collectInsight(cliGitHub(withPullRequest({ author: null })));

    expect(insight.pr.author).toBeNull();
  });

  it("marks the required checks", async () => {
    const { insight } = await collectInsight(cliGitHub());
    const required = Object.fromEntries(
      insight.checks.map((check) => [check.name, check.required]),
    );

    expect(required).toEqual({
      "build (macos-latest)": true,
      "build (ubuntu-latest)": true,
      "build (windows-latest)": true,
      "close-from-default-branch / close-from-default-branch": false,
      "label-external / label_issues": false,
    });
  });

  it("offers to disable auto-merge that is on", async () => {
    const { insight } = await collectInsight(
      cliGitHub(withPullRequest({ autoMergeRequest: { mergeMethod: "SQUASH" } })),
    );

    expect(insight.autoMergeAction).toEqual({ kind: "disable", method: "SQUASH" });
  });

  it("offers no branch update for a clean PR", async () => {
    const { insight } = await collectInsight(cliGitHub());

    expect(insight.canUpdateBranch).toBe(false);
  });

  it("offers a branch update for a branch that is behind", async () => {
    const { insight } = await collectInsight(
      cliGitHub(withPullRequest({ mergeStateStatus: "BEHIND" })),
    );

    expect(insight.canUpdateBranch).toBe(true);
  });
});
