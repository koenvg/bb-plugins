import { describe, expect, it } from "vitest";
import pageOne from "../test/fixtures/pr-25337-overview-page-1.json";
import pageTwo from "../test/fixtures/pr-25337-overview-page-2.json";
import checkRunDetails from "../test/fixtures/pr-25337-check-run-details.json";
import type { Check } from "./checks";
import { collectInsight } from "./overview";
import type { PrInsight } from "./overview";
import type { Reviewer } from "./reviewers";
import {
  buildSummary,
  MAX_SUMMARY_BYTES,
  SUMMARY_HEARTBEAT_MS,
  shouldWriteSummary,
} from "./summary";
import type { PrSummary } from "./summary";

const recordedPages: Record<string, unknown> = { MTAw: pageTwo, start: pageOne };
const refreshedAt = Date.parse("2026-09-24T10:00:00Z");

const recordedInsight = async function recordedInsight(): Promise<PrInsight> {
  const { insight: collectedInsight } = await collectInsight({
    fetchCheckRunDetails: () => Promise.try(() => checkRunDetails),
    fetchOverviewPage: (after) => Promise.try(() => recordedPages[after ?? "start"]),
  });
  return collectedInsight;
};

const check = function check(name: string, status: Check["status"]): Check {
  return { failure: null, name, required: false, status, url: null };
};

const reviewer = function reviewer(name: string, overrides: Partial<Reviewer> = {}): Reviewer {
  return { codeOwner: false, kind: "user", name, state: "pending", ...overrides };
};

const insight = function insight(overrides: Partial<PrInsight> = {}): PrInsight {
  return {
    autoMergeAction: { kind: "none" },
    blockers: [],
    canUpdateBranch: false,
    checks: [],
    mergeAction: { kind: "none" },
    mergeQueue: null,
    pr: {
      additions: 1,
      author: "koenvg",
      baseRefName: "main",
      changedFiles: 1,
      deletions: 0,
      headOid: "abc",
      headOwner: null,
      headRefName: "feature",
      isCrossRepository: false,
      number: 1,
      state: "open",
      title: "t",
      url: "https://github.com/o/r/pull/1",
    },
    reviewers: [],
    ...overrides,
  };
};

describe("buildSummary on PR 25337", () => {
  it("gives the version 1 summary with counts, names, and blocker codes", async () => {
    const summary = buildSummary({
      error: null,
      insight: await recordedInsight(),
      refreshedAt,
    });

    expect(summary).toMatchInlineSnapshot(`
      {
        "blockers": [
          "checks_failed",
          "behind",
          "review_required",
        ],
        "checks": {
          "cancelled": 1,
          "failed": 1,
          "failedNames": [
            "trigger-testing / a11y-test (1) / a11y-test",
          ],
          "passed": 98,
          "running": 0,
          "skipped": 8,
          "waiting": 0,
        },
        "error": null,
        "mergeQueue": null,
        "pr": {
          "number": 25337,
          "state": "open",
          "url": "https://github.com/collibra/frontend/pull/25337",
        },
        "reviewers": {
          "approved": 5,
          "changesRequested": 0,
          "pending": 6,
          "pendingNames": [
            "workflows-frontend (team)",
            "semantic-model-ontology-frontend (team)",
            "knowledge-graph-model-frontend (team)",
            "control-tower-frontend (team)",
            "catalog-integrations (team)",
          ],
        },
        "updatedAt": "2026-09-24T10:00:00.000Z",
        "version": 1,
      }
    `);
  });

  it("stays under 4 KiB and holds no annotation text", async () => {
    const recorded = await recordedInsight();
    const json = JSON.stringify(buildSummary({ error: null, insight: recorded, refreshedAt }));

    expect(new TextEncoder().encode(json).length).toBeLessThan(MAX_SUMMARY_BYTES);
    const failureTexts = recorded.checks
      .flatMap((candidate) =>
        candidate.failure === null
          ? []
          : [candidate.failure.reason, ...candidate.failure.annotations.map((a) => a.message)],
      )
      .filter((text) => text !== "");
    expect(failureTexts.length).toBeGreaterThan(0);
    for (const text of failureTexts) {
      expect(json).not.toContain(text);
    }
  });
});

describe("buildSummary", () => {
  it("keeps the first 5 failed check names", () => {
    const checks = [1, 2, 3, 4, 5, 6].map((index) => check(`check ${index}`, "failed"));

    const summary = buildSummary({ error: null, insight: insight({ checks }), refreshedAt });

    expect(summary.checks.failed).toBe(6);
    expect(summary.checks.failedNames).toEqual([
      "check 1",
      "check 2",
      "check 3",
      "check 4",
      "check 5",
    ]);
  });

  it("counts waiting checks apart from running checks and keeps the blocker code", () => {
    const summary = buildSummary({
      error: null,
      insight: insight({
        blockers: [{ code: "checks_waiting", text: "UI Review waiting for you" }],
        checks: [check("UI Review", "waiting"), check("lint", "passed")],
      }),
      refreshedAt,
    });

    expect(summary.version).toBe(1);
    expect(summary.checks.waiting).toBe(1);
    expect(summary.checks.running).toBe(0);
    expect(summary.blockers).toEqual(["checks_waiting"]);
  });

  it("marks pending teams and counts reviewers by state", () => {
    const reviewers = [
      reviewer("ai-governance", { codeOwner: true, kind: "team" }),
      reviewer("alice"),
      reviewer("bob", { state: "approved" }),
      reviewer("carol", { state: "changes_requested" }),
      reviewer("dave", { state: "commented" }),
    ];

    const summary = buildSummary({ error: null, insight: insight({ reviewers }), refreshedAt });

    expect(summary.reviewers).toEqual({
      approved: 1,
      changesRequested: 1,
      pending: 2,
      pendingNames: ["ai-governance (team)", "alice"],
    });
  });

  it.each([
    ["ascii", "x"],
    ["multi-byte", "日"],
    ["escaped", '"\\\u0001'],
  ])("shortens long %s names so the summary stays under 4 KiB", (_, unit) => {
    const long = unit.repeat(1000);
    const checks = [1, 2, 3, 4, 5].map((index) => check(`${index}${long}`, "failed"));
    const reviewers = [1, 2, 3, 4, 5].map((index) => reviewer(`${index}${long}`));

    const summary = buildSummary({
      error: long,
      insight: insight({ checks, reviewers }),
      refreshedAt,
    });

    expect(new TextEncoder().encode(JSON.stringify(summary)).length).toBeLessThan(
      MAX_SUMMARY_BYTES,
    );
  });

  it("gives the queue entry and no blockers for a queued PR", () => {
    const summary = buildSummary({
      error: null,
      insight: insight({ mergeQueue: { position: 2, state: "queued" } }),
      refreshedAt,
    });

    expect(summary).toMatchObject({
      blockers: [],
      mergeQueue: { position: 2, state: "queued" },
      version: 1,
    });
  });

  it("gives a null queue entry for a PR not in a queue", () => {
    expect(buildSummary({ error: null, insight: insight(), refreshedAt }).mergeQueue).toBeNull();
  });

  it("keeps the time of the last good refresh and the error", () => {
    const summary = buildSummary({ error: "rate limited", insight: insight(), refreshedAt });

    expect(summary).toMatchObject({ error: "rate limited", updatedAt: "2026-09-24T10:00:00.000Z" });
  });
});

describe("shouldWriteSummary", () => {
  const written = buildSummary({ error: null, insight: insight(), refreshedAt });
  const later = (ms: number) => refreshedAt + ms;
  const refreshedLater = (ms: number): PrSummary => ({
    ...written,
    updatedAt: new Date(later(ms)).toISOString(),
  });

  it("writes a summary the thread does not have yet", () => {
    expect(shouldWriteSummary(undefined, written, refreshedAt)).toBe(true);
  });

  it("skips a summary with the same data and a recent write", () => {
    expect(
      shouldWriteSummary(
        { summary: written, writtenAt: refreshedAt },
        refreshedLater(60_000),
        later(60_000),
      ),
    ).toBe(false);
  });

  it("writes when the data changed", () => {
    const next = { ...written, error: "rate limited" };

    expect(shouldWriteSummary({ summary: written, writtenAt: refreshedAt }, next, later(1))).toBe(
      true,
    );
  });

  it("writes a newer refresh time once the last write is 30 minutes old", () => {
    const next = refreshedLater(SUMMARY_HEARTBEAT_MS);

    expect(
      shouldWriteSummary(
        { summary: written, writtenAt: refreshedAt },
        next,
        later(SUMMARY_HEARTBEAT_MS),
      ),
    ).toBe(true);
  });

  it("does not rewrite the same failed-refresh summary", () => {
    const failing = { ...written, error: "rate limited" };

    expect(
      shouldWriteSummary(
        { summary: failing, writtenAt: refreshedAt },
        failing,
        later(2 * SUMMARY_HEARTBEAT_MS),
      ),
    ).toBe(false);
  });
});
