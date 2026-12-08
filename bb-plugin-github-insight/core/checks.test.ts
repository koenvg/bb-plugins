import { describe, expect, it } from "vitest";
import {
  failingCheckRunIds,
  latestCheckCandidates,
  mapCheckRunStatus,
  markWaitingStatuses,
  QUIET_STATUS_MS,
  mapStatusContextState,
  toCheck,
} from "./checks";
import type { CheckNode, CheckRunNode, StatusContextNode } from "./checks";

const checkRun = function checkRun(overrides: Partial<CheckRunNode> = {}): CheckRunNode {
  return {
    __typename: "CheckRun",
    checkSuite: { workflowRun: { databaseId: 1, workflow: { databaseId: 10 } } },
    conclusion: "SUCCESS",
    databaseId: 1,
    detailsUrl: "https://github.com/o/r/actions/runs/1/job/1",
    id: "CR_1",
    isRequired: false,
    name: "build",
    startedAt: "2026-09-24T10:00:00Z",
    status: "COMPLETED",
    summary: null,
    title: null,
    ...overrides,
  };
};

const statusContext = function statusContext(
  overrides: Partial<StatusContextNode> = {},
): StatusContextNode {
  return {
    __typename: "StatusContext",
    context: "Storybook Publish",
    createdAt: "2026-09-24T10:00:00Z",
    description: null,
    isRequired: false,
    state: "SUCCESS",
    targetUrl: "https://example.com/storybook",
    ...overrides,
  };
};

describe("mapCheckRunStatus", () => {
  it.each([
    ["FAILURE", "failed"],
    ["TIMED_OUT", "failed"],
    ["ACTION_REQUIRED", "failed"],
    ["STARTUP_FAILURE", "failed"],
    ["CANCELLED", "cancelled"],
    ["STALE", "cancelled"],
    ["SUCCESS", "passed"],
    ["SKIPPED", "skipped"],
    ["NEUTRAL", "skipped"],
  ] as const)("maps completed conclusion %s to %s", (conclusion, expected) => {
    expect(mapCheckRunStatus("COMPLETED", conclusion)).toBe(expected);
  });

  it.each(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"] as const)(
    "maps status %s without a conclusion to running",
    (status) => {
      expect(mapCheckRunStatus(status, null)).toBe("running");
    },
  );
});

describe("mapStatusContextState", () => {
  it.each([
    ["ERROR", "failed"],
    ["FAILURE", "failed"],
    ["PENDING", "running"],
    ["EXPECTED", "running"],
    ["SUCCESS", "passed"],
  ] as const)("maps state %s to %s", (state, expected) => {
    expect(mapStatusContextState(state)).toBe(expected);
  });
});

const buildChecks = function buildChecks(nodes: readonly CheckNode[]) {
  return latestCheckCandidates(nodes).map((candidate) => toCheck(candidate, new Map()));
};

const threeNodeOrders = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const;

const inRun = (runId: number, workflowId: number) => ({
  checkSuite: { workflowRun: { databaseId: runId, workflow: { databaseId: workflowId } } },
});

describe("latestCheckCandidates", () => {
  it("drops a cancelled job that a later run of its workflow replaced under another job name", () => {
    const checks = buildChecks([
      checkRun({
        ...inRun(48_018_331_762, 134_009_931),
        conclusion: "CANCELLED",
        databaseId: 147_312_832_938,
        name: "run-e2e-tests-v4",
        startedAt: "2026-12-08T08:18:29Z",
      }),
      checkRun({
        ...inRun(48_018_331_711, 134_009_931),
        conclusion: "SUCCESS",
        databaseId: 147_313_882_177,
        name: "run-e2e-tests-v4 (1, 4)",
        startedAt: "2026-12-08T08:20:52Z",
      }),
    ]);

    expect(checks.map(({ name, status }) => [name, status])).toEqual([
      ["run-e2e-tests-v4 (1, 4)", "passed"],
    ]);
  });

  it("drops a cancelled job when the later run of its workflow has not started that job yet", () => {
    const checks = buildChecks([
      checkRun({
        ...inRun(2, 10),
        conclusion: "CANCELLED",
        name: "validate-pr-p0-tests",
        startedAt: "2026-12-08T08:18:29Z",
      }),
      checkRun({
        ...inRun(1, 10),
        conclusion: null,
        databaseId: 2,
        name: "Build and Publish",
        startedAt: "2026-12-08T08:20:49Z",
        status: "IN_PROGRESS",
      }),
    ]);

    expect(checks.map(({ name, status }) => [name, status])).toEqual([
      ["Build and Publish", "running"],
    ]);
  });

  it("keeps a cancelled job when only another workflow ran later", () => {
    const checks = buildChecks([
      checkRun({
        ...inRun(1, 10),
        conclusion: "CANCELLED",
        name: "e2e",
        startedAt: "2026-12-08T08:18:29Z",
      }),
      checkRun({
        ...inRun(2, 20),
        databaseId: 2,
        name: "lint",
        startedAt: "2026-12-08T08:20:00Z",
      }),
    ]);

    expect(checks.map(({ name, status }) => [name, status])).toEqual([
      ["e2e", "cancelled"],
      ["lint", "passed"],
    ]);
  });

  it("keeps a cancelled job when its own run started the later jobs", () => {
    const checks = buildChecks([
      checkRun({ conclusion: "CANCELLED", name: "e2e", startedAt: "2026-12-08T08:18:29Z" }),
      checkRun({ databaseId: 2, name: "report", startedAt: "2026-12-08T08:20:00Z" }),
    ]);

    expect(checks.map(({ status }) => status)).toEqual(["cancelled", "passed"]);
  });

  it("shows a check re-run after a cancel once, as passed", () => {
    const checks = buildChecks([
      checkRun({
        conclusion: "CANCELLED",
        databaseId: 1,
        name: "renovate-gate",
        startedAt: "2026-09-24T10:00:00Z",
      }),
      checkRun({
        conclusion: "SUCCESS",
        databaseId: 2,
        detailsUrl: "https://github.com/o/r/actions/runs/2/job/2",
        name: "renovate-gate",
        startedAt: "2026-09-24T10:05:00Z",
      }),
    ]);

    expect(checks).toMatchObject([
      {
        name: "renovate-gate",
        status: "passed",
        url: "https://github.com/o/r/actions/runs/2/job/2",
      },
    ]);
  });

  it("breaks a startedAt tie by the higher databaseId", () => {
    const checks = buildChecks([
      checkRun({ conclusion: "FAILURE", databaseId: 9 }),
      checkRun({ conclusion: "SUCCESS", databaseId: 3 }),
    ]);

    expect(checks.map((check) => check.status)).toEqual(["failed"]);
  });

  it("treats a queued re-run without startedAt as the newest run", () => {
    const checks = buildChecks([
      checkRun({ conclusion: "FAILURE", databaseId: 1 }),
      checkRun({
        conclusion: null,
        databaseId: 2,
        startedAt: null,
        status: "QUEUED",
      }),
    ]);

    expect(checks.map((check) => check.status)).toEqual(["running"]);
  });

  describe.each([
    { completedId: 2, queuedId: 1, required: true, runId: "completed", status: "passed" },
    { completedId: 1, queuedId: 2, required: false, runId: "queued", status: "running" },
  ] as const)("queued attempt $queuedId versus completed attempt $completedId", (expected) => {
    it.each([false, true])("selects the newest attempt with reversed input %s", (reverse) => {
      const nodes = [
        checkRun({
          conclusion: null,
          databaseId: expected.queuedId,
          detailsUrl: "https://github.com/o/r/actions/runs/queued",
          id: "queued",
          name: "Tests",
          startedAt: null,
          status: "QUEUED",
        }),
        checkRun({
          databaseId: expected.completedId,
          detailsUrl: "https://github.com/o/r/actions/runs/completed",
          id: "completed",
          isRequired: true,
          name: "Tests",
          startedAt: "2026-10-15T12:00:00Z",
        }),
      ];
      const candidates = latestCheckCandidates(
        reverse
          ? Array.from({ length: nodes.length }, (_, index) => nodes[nodes.length - index - 1])
          : nodes,
      );

      expect(candidates.map((candidate) => candidate.runId)).toEqual([expected.runId]);
      expect(candidates.map((candidate) => toCheck(candidate, new Map()))).toEqual([
        {
          failure: null,
          name: "Tests",
          required: expected.required,
          status: expected.status,
          url: `https://github.com/o/r/actions/runs/${expected.runId}`,
        },
      ]);
    });
  });

  it.each(threeNodeOrders)(
    "selects the latest failure regardless of execution order in permutation %s %s %s",
    (first, second, third) => {
      const attempts = [
        checkRun({
          conclusion: "CANCELLED",
          databaseId: 1,
          id: "old-cancelled",
          startedAt: "2026-10-15T12:10:00Z",
        }),
        checkRun({
          conclusion: null,
          databaseId: 2,
          id: "queued",
          startedAt: null,
          status: "QUEUED",
        }),
        checkRun({
          conclusion: "FAILURE",
          databaseId: 3,
          detailsUrl: "https://github.com/o/r/actions/runs/3/job/3",
          id: "latest-failed",
          isRequired: true,
          startedAt: "2026-10-15T12:00:00Z",
        }),
      ];
      const candidates = latestCheckCandidates([
        attempts[first],
        attempts[second],
        attempts[third],
      ]);
      const annotations = new Map([
        ["old-cancelled", [{ line: 1, message: "old failure", path: "old.ts" }]],
        ["latest-failed", [{ line: 3, message: "latest failure", path: "latest.ts" }]],
      ]);

      expect(candidates.map((candidate) => candidate.runId)).toEqual(["latest-failed"]);
      expect(failingCheckRunIds(candidates)).toEqual(["latest-failed"]);
      expect(candidates.map((candidate) => toCheck(candidate, annotations))).toEqual([
        {
          failure: {
            annotationCount: 1,
            annotations: [{ line: 3, message: "latest failure", path: "latest.ts" }],
            reason: "latest failure",
          },
          name: "build",
          required: true,
          status: "failed",
          url: "https://github.com/o/r/actions/runs/3/job/3",
        },
      ]);
    },
  );

  describe.each([
    { completedId: 2, queuedId: 1, required: true, runId: null, status: "failed" },
    { completedId: 1, queuedId: 2, required: false, runId: "queued", status: "running" },
  ] as const)("same-name status context with queued attempt $queuedId", (expected) => {
    it.each(threeNodeOrders)(
      "compares source winners by recency in permutation %s %s %s",
      (first, second, third) => {
        const nodes = [
          checkRun({
            conclusion: null,
            databaseId: expected.queuedId,
            detailsUrl: "https://github.com/o/r/actions/runs/queued",
            id: "queued",
            startedAt: null,
            status: "QUEUED",
          }),
          checkRun({
            databaseId: expected.completedId,
            id: "completed",
            startedAt: "2026-10-15T12:00:00Z",
          }),
          statusContext({
            context: "build",
            createdAt: "2026-10-15T13:00:00Z",
            description: "status failure",
            isRequired: true,
            state: "FAILURE",
          }),
        ];
        const candidates = latestCheckCandidates([nodes[first], nodes[second], nodes[third]]);

        expect(candidates.map((candidate) => candidate.runId)).toEqual([expected.runId]);
        expect(candidates.map((candidate) => toCheck(candidate, new Map()))).toEqual([
          {
            failure:
              expected.runId === null
                ? { annotationCount: 0, annotations: [], reason: "status failure" }
                : null,
            name: "build",
            required: expected.required,
            status: expected.status,
            url:
              expected.runId === null
                ? "https://example.com/storybook"
                : "https://github.com/o/r/actions/runs/queued",
          },
        ]);
      },
    );
  });

  it("keeps the newest status context by createdAt", () => {
    const checks = buildChecks([
      statusContext({ createdAt: "2026-09-24T11:00:00Z", state: "SUCCESS" }),
      statusContext({ createdAt: "2026-09-24T10:00:00Z", state: "PENDING" }),
    ]);

    expect(checks).toMatchObject([
      {
        name: "Storybook Publish",
        status: "passed",
        url: "https://example.com/storybook",
      },
    ]);
  });

  it("gives a null url when GitHub has no link", () => {
    const [check] = buildChecks([checkRun({ detailsUrl: null })]);

    expect(check?.url).toBeNull();
  });
});

describe("toCheck", () => {
  it("gives a failed status context its description as reason", () => {
    const [check] = buildChecks([
      statusContext({ description: "Storybook build failed", state: "ERROR" }),
    ]);

    expect(check?.failure).toEqual({
      annotationCount: 0,
      annotations: [],
      reason: "Storybook build failed",
    });
  });

  it("gives a failed check run the annotations of its run", () => {
    const [candidate] = latestCheckCandidates([checkRun({ conclusion: "FAILURE", id: "CR_9" })]);
    const annotation = { line: 3, message: "boom", path: "src/a.ts" };

    const check = toCheck(candidate, new Map([["CR_9", [annotation]]]));

    expect(check.failure).toEqual({
      annotationCount: 1,
      annotations: [annotation],
      reason: "boom",
    });
  });

  it("keeps the link of a failed check without reason text", () => {
    const [check] = buildChecks([checkRun({ conclusion: "FAILURE" })]);

    expect(check?.failure?.reason).toBe("");
    expect(check?.url).toBe("https://github.com/o/r/actions/runs/1/job/1");
  });

  it("gives no failure detail to a check that did not fail", () => {
    const [check] = buildChecks([checkRun({ conclusion: "SUCCESS" })]);

    expect(check?.failure).toBeNull();
  });
});

describe("failingCheckRunIds", () => {
  it("lists only the failed and cancelled check runs", () => {
    const ids = failingCheckRunIds(
      latestCheckCandidates([
        checkRun({ conclusion: "FAILURE", id: "CR_failed", name: "a" }),
        checkRun({ conclusion: "CANCELLED", id: "CR_cancelled", name: "b" }),
        checkRun({ conclusion: "SUCCESS", id: "CR_passed", name: "c" }),
        statusContext({ state: "FAILURE" }),
      ]),
    );

    expect(ids).toEqual(["CR_failed", "CR_cancelled"]);
  });
});

const statusOf = (nodes: readonly CheckNode[], now: number, name: string) =>
  markWaitingStatuses(latestCheckCandidates(nodes), now).find((c) => c.name === name)?.status;

describe("markWaitingStatuses", () => {
  const pendingSince = "2026-09-24T10:00:00Z";
  const quietFor = (ms: number) => Date.parse(pendingSince) + ms;
  const uiReview = statusContext({
    context: "UI Review",
    createdAt: pendingSince,
    state: "PENDING",
  });
  it("marks a pending status as waiting once it is quiet and every check run is done", () => {
    expect(statusOf([checkRun(), uiReview], quietFor(5 * 60_000), "UI Review")).toBe("waiting");
  });

  it("marks a pending status as waiting exactly at the quiet threshold", () => {
    expect(statusOf([uiReview], quietFor(QUIET_STATUS_MS), "UI Review")).toBe("waiting");
  });

  it("keeps a recently updated pending status running", () => {
    expect(statusOf([checkRun(), uiReview], quietFor(60_000), "UI Review")).toBe("running");
  });

  it("keeps a quiet pending status running while a check run is running", () => {
    const build = checkRun({ conclusion: null, status: "IN_PROGRESS" });
    expect(statusOf([build, uiReview], quietFor(20 * 60_000), "UI Review")).toBe("running");
  });

  it("never marks a check run as waiting", () => {
    const e2e = checkRun({ conclusion: null, name: "e2e", startedAt: null, status: "QUEUED" });
    expect(statusOf([e2e], quietFor(30 * 60_000), "e2e")).toBe("running");
  });

  it("leaves finished statuses alone", () => {
    const published = statusContext({ createdAt: pendingSince });
    expect(statusOf([published], quietFor(30 * 60_000), "Storybook Publish")).toBe("passed");
  });
});
