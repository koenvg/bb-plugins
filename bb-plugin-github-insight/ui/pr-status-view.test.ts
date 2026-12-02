import { describe, expect, it } from "vitest";
import type { PrInsight } from "../core/overview";
import { prStatusView, prSummaryLine } from "./pr-status-view";

const base: PrInsight = {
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
    title: "Status",
    url: "https://github.com/o/r/pull/1",
  },
  reviewers: [],
};
const passedCheck = {
  failure: null,
  name: "CI",
  required: false,
  status: "passed" as const,
  url: null,
};
const skippedCheck = {
  failure: null,
  name: "CI",
  required: false,
  status: "skipped" as const,
  url: null,
};
const failed = { code: "checks_failed", text: "2 checks failed" } as const;
const conflict = { code: "conflicts", text: "Merge conflicts" } as const;

describe("PR status presentation", () => {
  it.each([
    ["draft", "Draft"],
    ["open", "Open"],
    ["closed", "Closed"],
    ["merged", "Pull request merged"],
  ] as const)("keeps %s visible without blockers or an action", (state, label) => {
    const status = prStatusView({ ...base, pr: { ...base.pr, state } });
    expect(status.lifecycle.text).toBe(label);
    expect(status.detail).toBeNull();
    expect(status.action).toBeNull();
  });

  it("keeps Draft beside blockers without duplicate Draft text or source mutation", () => {
    const insight: PrInsight = {
      ...base,
      blockers: [failed, { code: "draft", text: "Draft" }, conflict],
      pr: { ...base.pr, state: "draft" },
    };
    const before = structuredClone(insight);
    const status = prStatusView(insight);
    expect(status.lifecycle.text).toBe("Draft");
    expect(status.detail?.text).toBe("2 checks failed · Merge conflicts");
    expect(status.blockers).toEqual(insight.blockers);
    expect(insight).toEqual(before);
  });

  it.each(["draft", "closed", "merged"] as const)(
    "rejects contradictory actions for %s",
    (state) => {
      for (const mergeAction of [
        { kind: "merge", method: "SQUASH" },
        { kind: "enqueue" },
      ] as const) {
        const status = prStatusView({ ...base, mergeAction, pr: { ...base.pr, state } });
        expect(status.action).toBeNull();
        expect(status.detail).toBeNull();
      }
    },
  );

  it.each(["closed", "merged"] as const)(
    "suppresses obsolete blockers and queue detail for %s",
    (state) => {
      const status = prStatusView({
        ...base,
        blockers: [failed],
        mergeAction: { kind: "queued" },
        mergeQueue: { position: 3, state: "failed" },
        pr: { ...base.pr, state },
      });
      expect(status.detail).toBeNull();
      expect(status.blockers).toEqual([]);
      expect(status.action).toBeNull();
    },
  );

  it.each(["merge", "enqueue"] as const)("offers only a valid open %s action", (kind) => {
    const action = kind === "merge" ? { kind, method: "SQUASH" as const } : { kind };
    const status = prStatusView({ ...base, checks: [passedCheck], mergeAction: action });
    expect(status.lifecycle.text).toBe("Open");
    expect(status.detail).toMatchObject({
      icon: "CircleCheck",
      iconClassName: "text-success",
      kind: "ready",
      text: kind === "merge" ? "Ready to merge" : "Ready to enqueue",
    });
    expect(status.action).toEqual(action);
    expect(
      prStatusView({ ...base, blockers: [failed], checks: [passedCheck], mergeAction: action })
        .action,
    ).toBeNull();
  });

  it("shows neutral No checks when zero checks ran while keeping the merge action", () => {
    const action = { kind: "merge", method: "SQUASH" } as const;
    const status = prStatusView({ ...base, checks: [], mergeAction: action });
    expect(status.detail).toEqual({
      icon: "Circle",
      iconClassName: "text-muted-foreground",
      kind: "no_checks",
      text: "No checks",
      textClassName: "text-muted-foreground",
    });
    expect(status.action).toEqual(action);
  });

  it("keeps skipped checks as Ready to merge", () => {
    const action = { kind: "merge", method: "SQUASH" } as const;
    const status = prStatusView({ ...base, checks: [skippedCheck], mergeAction: action });
    expect(status.detail).toMatchObject({
      icon: "CircleCheck",
      iconClassName: "text-success",
      kind: "ready",
      text: "Ready to merge",
    });
  });

  it.each([
    ["queued", "In merge queue (#3)", "text-muted-foreground"],
    ["awaiting_checks", "Merge queue checks running (#3)", "text-attention"],
    ["merging", "Merging", "text-success"],
    ["failed", "Merge queue failed", "text-destructive"],
  ] as const)("shows %s queue detail without blockers or an action", (state, text, tone) => {
    const status = prStatusView({
      ...base,
      blockers: [failed],
      mergeAction: { kind: "enqueue" },
      mergeQueue: { position: 3, state },
    });
    expect(status.lifecycle.text).toBe("Open");
    expect(status.detail).toMatchObject({ iconClassName: tone, kind: "queue", text });
    expect(status.blockers).toEqual([]);
    expect(status.action).toBeNull();
  });
});

describe("PR summary line", () => {
  const review = { code: "review_required", text: "Review required" } as const;

  it("shows the only blocker", () => {
    expect(prSummaryLine({ ...base, blockers: [review] })).toMatchObject({
      more: 0,
      text: "Review required",
    });
  });

  it("shows the first blocker and how many more", () => {
    expect(prSummaryLine({ ...base, blockers: [conflict, failed, review] })).toMatchObject({
      more: 2,
      text: "Merge conflicts",
    });
  });

  it("leaves out Draft, which the state label already shows", () => {
    const draft = { ...base.pr, state: "draft" } as const;
    expect(
      prSummaryLine({ ...base, blockers: [{ code: "draft", text: "Draft" }], pr: draft }),
    ).toBeNull();
    expect(
      prSummaryLine({ ...base, blockers: [review, { code: "draft", text: "Draft" }], pr: draft }),
    ).toMatchObject({ more: 0, text: "Review required" });
  });

  it.each([
    ["merge", "Ready to merge"],
    ["enqueue", "Ready to enqueue"],
  ] as const)("shows a PR ready to %s", (kind, text) => {
    const mergeAction =
      kind === "merge" ? ({ kind, method: "SQUASH" } as const) : ({ kind } as const);
    expect(prSummaryLine({ ...base, checks: [passedCheck], mergeAction })).toMatchObject({
      more: 0,
      text,
    });
  });

  it("shows No checks in the summary line when zero checks ran", () => {
    expect(
      prSummaryLine({ ...base, checks: [], mergeAction: { kind: "merge", method: "SQUASH" } }),
    ).toMatchObject({
      icon: "Circle",
      iconClassName: "text-muted-foreground",
      more: 0,
      text: "No checks",
      textClassName: "text-muted-foreground",
    });
  });

  it("shows the merge queue state instead of blockers", () => {
    expect(
      prSummaryLine({ ...base, blockers: [review], mergeQueue: { position: 2, state: "queued" } }),
    ).toMatchObject({ more: 0, text: "In merge queue (#2)" });
  });

  it("shows auto-merge that is on instead of blockers", () => {
    expect(
      prSummaryLine({
        ...base,
        autoMergeAction: { kind: "disable", method: "SQUASH" },
        blockers: [review],
      }),
    ).toMatchObject({ more: 0, text: "Auto-merge on (squash)" });
  });

  it.each(["merged", "closed"] as const)("shows nothing for a %s PR", (state) => {
    expect(prSummaryLine({ ...base, blockers: [review], pr: { ...base.pr, state } })).toBeNull();
  });
});
