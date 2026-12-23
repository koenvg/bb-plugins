// @vitest-environment jsdom
import {
  experimental_makeActionContext,
  experimental_makePanelController,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, renderHook, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import type { ActionResult, InsightResult, ReturnedReason, rpcContract } from "./contract";
import type { Check } from "./core/checks";
import { collectInsight } from "./core/overview";
import type { PrInsight } from "./core/overview";
import requiredChecksPage from "./test/fixtures/pr-cli-14583-overview-required-checks.json";
import { postIntent, useCommandIntent } from "./ui/command-intents";
import { GITHUB_COMMANDS } from "./ui/commands";
import { forgetInsights } from "./ui/pr-availability";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";
import { prSummarySlot } from "./test/pr-summary.test-support";

const app = await loadPluginApp(() => import("./app"));
const prTab = requireFixtureValue(app.threadPanelActions.find((action) => action.id === "pr"));

afterEach(() => {
  cleanup();
  forgetInsights();
});

const check = function check(
  name: string,
  status: Check["status"],
  failure: Check["failure"] = null,
): Check {
  return { failure, name, required: false, status, url: `https://github.com/o/r/runs/${name}` };
};

const pr = {
  additions: 1,
  author: "koenvg",
  baseRefName: "main",
  changedFiles: 1,
  deletions: 0,
  headOid: "2c850077d3529aa67c8178c80d09517377124ea9",
  headOwner: null,
  headRefName: "feature",
  isCrossRepository: false,
  number: 25_337,
  state: "open",
  title: "feat(*): add ootbDomainTypesIds constants",
  url: "https://github.com/collibra/frontend/pull/25337",
} as const;

const queuePrRow = {
  author: "alice",
  ci: "passed",
  closedAt: null,
  createdAt: "2026-10-01T10:00:00Z",
  draft: false,
  headOid: "head-15",
  headRefName: "rate-limits",
  number: 15,
  projectIds: [],
  repo: "acme/api",
  requested: true,
  review: "needs_review",
  reviewDecision: "REVIEW_REQUIRED",
  state: "open",
  title: "Add rate limits",
  updatedAt: "2026-10-01T10:00:00Z",
  url: "https://github.com/acme/api/pull/15",
  yourReview: null,
} as const;

const emptyInsight: PrInsight = {
  autoMergeAction: { kind: "none" },
  blockers: [],
  canUpdateBranch: false,
  checks: [],
  mergeAction: { kind: "none" },
  mergeQueue: null,
  pr,
  reviewers: [],
};

const unusedReviewRpc = {
  addPrComment: () => ({ kind: "error" as const, message: "unused" }),
  archiveReview: () => ({ kind: "error" as const, message: "unused" }),
  createCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  deleteCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  discardDraft: () => ({ kind: "error" as const, message: "unused" }),
  getDrafts: () => ({ kind: "no_pr" as const }),
  getPrBodyImage: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getPrImage: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getPrInsight: () => ({ kind: "no_pr" as const }),
  getPrSummary: () => ({ kind: "no_pr" as const }),
  getPrVideo: () => ({ code: "read" as const, kind: "error" as const, message: "unavailable" }),
  getPrimaryHost: () => ({ hostId: null }),
  getReview: () => ({ kind: "no_pr" as const }),
  getReviewPrompt: () => ({ prompt: "" }),
  getReviewQueue: () => ({ kind: "error" as const, lastGood: null, message: "unused" }),
  getTimeline: () => ({ kind: "no_pr" as const }),
  listReviewPrompts: () => ({ defaultPrompt: "", projects: [] }),
  localCommitsAhead: () => ({ kind: "unknown" as const }),
  markCommentsSeen: () => ({ kind: "error" as const, message: "unused" }),
  markNeedsReview: () => ({ kind: "error" as const, message: "unused" }),
  markQueueSeen: () => ({ kind: "error" as const, message: "unused" }),
  markReviewed: () => ({ kind: "error" as const, message: "unused" }),
  markThreadOpened: () => ({ kind: "error" as const, message: "unused" }),
  prefetchPr: () => ({}),
  refreshPrInsight: () => ({ kind: "no_pr" as const }),
  refreshReviewQueue: () => ({ kind: "error" as const, lastGood: null, message: "unused" }),
  reply: () => ({ kind: "post_failed" as const, message: "unused" }),
  runPrAction: () => ({ kind: "error" as const, message: "unused" }),
  saveCommentDraft: () => ({ kind: "error" as const, message: "unused" }),
  saveDraft: () => ({ kind: "error" as const, message: "unused" }),
  saveReviewPrompt: () => ({ defaultPrompt: "", projects: [] }),
  saveSummaryDraft: () => ({ kind: "error" as const, message: "unused" }),
  sendToAgent: () => ({ kind: "error" as const, message: "unused" }),
  setResolved: () => ({ kind: "error" as const, message: "unused" }),
  startReview: () => ({ threadId: "unused" }),
  submitReview: () => ({ kind: "error" as const, message: "unused", url: null }),
  updateViewed: () => ({ kind: "error" as const, message: "unused" }),
};

const REFRESHED_AT = Date.parse("2026-09-24T10:00:00Z");

const ok = function ok(insight: PrInsight, error: string | null = null): InsightResult {
  return { error, insight, kind: "ok", refreshedAt: REFRESHED_AT };
};

const insight = ok({
  autoMergeAction: { kind: "none" },
  blockers: [
    { code: "checks_failed", text: "1 check failed" },
    { code: "review_required", text: "Review required" },
  ],
  canUpdateBranch: false,
  checks: [
    check("lint", "passed"),
    check("a11y-test", "failed", {
      annotationCount: 1,
      annotations: [
        { line: 4092, message: "Process completed with exit code 1.", path: ".github" },
      ],
      reason: "Process completed with exit code 1.",
    }),
    check("e2e", "cancelled", { annotationCount: 0, annotations: [], reason: "" }),
    check("build", "running"),
    check("container", "skipped"),
    check("typecheck", "passed"),
  ],
  mergeAction: { kind: "none" },
  mergeQueue: null,
  pr,
  reviewers: [
    { codeOwner: true, kind: "team", name: "ai-governance", state: "pending" },
    { codeOwner: false, kind: "user", name: "alice", state: "approved" },
  ],
});

const insightMethods = function insightMethods(slot: {
  inspection: { rpcCalls: { method: string }[] };
}) {
  return slot.inspection.rpcCalls
    .map((call) => call.method)
    .filter((method) => method !== "getTimeline");
};

const renderTab = function renderTab(
  result: InsightResult | (() => InsightResult | Promise<InsightResult>),
  refresh: () => InsightResult | Promise<InsightResult> = () => ({ kind: "no_pr" }),
) {
  const getInsight = typeof result === "function" ? result : () => result;
  return renderSlot<ExperimentalThreadActionTabProps, typeof rpcContract>(
    prTab,
    { environment: null, params: null, threadId: "thr_1" },
    { rpc: { getInsight, refresh, ...unusedReviewRpc } },
  );
};

// In the Unicode regexes, (?-i:…) keeps the original ASCII case folding and word boundaries.
describe("palette commands", () => {
  it("registers the GitHub commands in the command palette", () => {
    const { commandPaletteActions } = app as unknown as { commandPaletteActions: { id: string }[] };

    expect(commandPaletteActions.map(({ id }) => id)).toEqual([
      "merge-pr",
      "open-pr-tab",
      "open-pr-files",
      "submit-review",
      "next-comment",
      "previous-comment",
      "refresh-pr",
      "open-pr-on-github",
    ]);
  });
});

const settle = () =>
  act(() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      setTimeout(() => resolve(undefined), 20);
    } catch (error) {
      reject(error);
    }
    return promise;
  });

describe("PR tab", () => {
  it("asks for the insight of its own thread", async () => {
    const slot = renderTab({ kind: "no_pr" });

    await slot.findByText("No pull request for this thread");
    expect(slot.inspection.rpcCalls).toEqual([
      expect.objectContaining({
        input: { threadId: "thr_1" },
        method: "getInsight",
      }),
    ]);
  });

  it("shows the PR number, title, state, and link", async () => {
    const slot = renderTab(insight);

    await slot.findByText("feat(*): add ootbDomainTypesIds constants");
    expect(slot.getByText("#25337")).toBeTruthy();
    expect(slot.getByText("Open")).toBeTruthy();
    expect(slot.getByRole("link", { name: /open on github/iu }).getAttribute("href")).toBe(
      "https://github.com/collibra/frontend/pull/25337",
    );
  });

  it("makes the merged outcome explicit while keeping PR details and checks visible", async () => {
    const slot = renderTab(
      ok({
        ...emptyInsight,
        checks: [check("lint", "passed")],
        pr: { ...pr, state: "merged" },
      }),
    );

    const heading = await slot.findByRole("heading", { name: "Pull request merged" });
    expect(heading.closest("output")).toBeTruthy();
    expect(slot.getByText("#25337")).toBeTruthy();
    expect(slot.getByRole("heading", { name: pr.title })).toBeTruthy();
    expect(slot.getByRole("link", { name: "Open on GitHub" }).getAttribute("href")).toBe(pr.url);
    expect(slot.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(slot.getByTestId("check-group-heading").textContent).toBe("1 passed");
    expect(slot.queryByText("Merged", { exact: true })).toBeNull();
    expect(slot.queryByRole("button", { name: /merge/iu })).toBeNull();
  });

  it.each([
    ["open", "Open"],
    ["draft", "Draft"],
    ["closed", "Closed"],
  ] as const)("does not show a merged outcome for a %s PR", async (state, label) => {
    const slot = renderTab(ok({ ...emptyInsight, pr: { ...pr, state } }));

    await slot.findByText(label);
    expect(slot.queryByRole("heading", { name: "Pull request merged" })).toBeNull();
  });

  it("shows the header, the merge status with the reviewers, and the checks in this order", async () => {
    const slot = renderTab(insight);

    await slot.findByText("#25337");
    await settle();
    const sections = slot
      .getAllByRole("region")
      .map((section) => section.getAttribute("aria-label"));
    expect(sections).toEqual(["Merge status", "Checks"]);
  });

  it("lists the merge blockers in order", async () => {
    const slot = renderTab(insight);

    const blockers = await slot.findByRole("list", { name: "Merge blockers" });
    expect(
      Array.from(blockers.querySelectorAll(":scope > li"), (item) => item.textContent),
    ).toEqual([
      expect.stringContaining("1 check failed"),
      expect.stringContaining("Review required"),
    ]);
  });

  it("shows a pending code owner team with its labels", async () => {
    const slot = renderTab(insight);

    const byText = await slot.findByText("ai-governance (team)");
    const row = requireFixtureValue(byText.closest("li"));
    expect(within(row).getByText("Pending")).toBeTruthy();
    expect(within(row).getByText("code owner")).toBeTruthy();
  });

  it("shows an approved user without the code owner label", async () => {
    const slot = renderTab(insight);

    const byText2 = await slot.findByText("alice");
    const row = requireFixtureValue(byText2.closest("li"));
    expect(within(row).getByText("Approved")).toBeTruthy();
    expect(within(row).queryByText("code owner")).toBeNull();
  });

  it("leaves out the blockers and reviewers of a PR without them", async () => {
    const slot = renderTab(ok({ ...emptyInsight, checks: [check("lint", "passed")] }));

    await slot.findByText("#25337");
    expect(slot.queryByRole("list", { name: "Merge blockers" })).toBeNull();
    expect(slot.queryByRole("region", { name: "Reviewers" })).toBeNull();
  });

  it("groups checks by status, with the failed checks in the merge status card", async () => {
    const slot = renderTab(insight);

    await slot.findByText("#25337");
    const headings = slot
      .getAllByTestId("check-group-heading")
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["1 cancelled", "1 running", "2 passed, 1 skipped"]);
  });

  it("shows a waiting check open with its own icon and no spinner", async () => {
    const slot = renderTab(
      ok({ ...emptyInsight, checks: [check("UI Review", "waiting"), check("lint", "passed")] }),
    );

    const byRole = await slot.findByRole("link", { name: "UI Review" });
    const row = requireFixtureValue(byRole.closest("li"));
    expect(slot.getAllByTestId("check-group-heading").map((h) => h.textContent)).toEqual([
      "1 waiting",
      "1 passed",
    ]);
    expect(row.querySelector('[data-icon="UserRound"]')).toBeTruthy();
    expect(row.querySelector('[data-icon="Spinner"]')).toBeNull();
  });

  it("links each check to GitHub", async () => {
    const slot = renderTab(insight);
    fireEvent.click(await slot.findByRole("button", { name: /1 check failed/u }));

    const link = await slot.findByRole("link", { name: "a11y-test" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/runs/a11y-test");
  });

  it("collapses passed and skipped checks until the user expands them", async () => {
    const slot = renderTab(insight);

    const byText3 = await slot.findByText("2 passed, 1 skipped");
    const collapsed = requireFixtureValue(byText3.closest("details"));
    expect(collapsed.open).toBe(false);

    fireEvent.click(within(collapsed).getByText("2 passed, 1 skipped"));
    expect(collapsed.open).toBe(true);
    expect(within(collapsed).getByText("lint")).toBeTruthy();
  });

  it("shows the annotations of a failed check without repeating the reason", async () => {
    const slot = renderTab(insight);
    fireEvent.click(await slot.findByRole("button", { name: /1 check failed/u }));

    const byRole2 = await slot.findByRole("link", { name: "a11y-test" });
    const row = requireFixtureValue(byRole2.closest("li"));
    expect(within(row).getByText(".github:4092")).toBeTruthy();
    expect(within(row).queryByTestId("check-reason")).toBeNull();
    expect(within(row).getAllByText(/Process completed with exit code 1\./u)).toHaveLength(1);
  });

  it("keeps the link of a cancelled check without reason text", async () => {
    const slot = renderTab(insight);

    const byRole3 = await slot.findByRole("link", { name: "e2e" });
    const row = requireFixtureValue(byRole3.closest("li"));
    expect(within(row).queryByTestId("check-reason")).toBeNull();
  });

  it("says how many more annotations there are", async () => {
    const annotations = Array.from({ length: 5 }, (_, index) => ({
      line: index + 1,
      message: `error ${index + 1}`,
      path: "src/app.ts",
    }));
    const slot = renderTab(
      ok({
        ...emptyInsight,
        checks: [
          check("lint", "failed", {
            annotationCount: 12,
            annotations,
            reason: "error 1",
          }),
        ],
      }),
    );

    await slot.findByText("7 more");
    expect(slot.getAllByTestId("check-annotation")).toHaveLength(5);
  });

  it("shows the error text when the insight cannot be read", async () => {
    const slot = renderTab({ kind: "error", message: "gh not logged in" });

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("gh not logged in")).toBeTruthy();
  });

  it("retries a failed read with a manual refresh", async () => {
    const slot = renderTab({ kind: "error", message: "gh not installed" }, () => insight);

    fireEvent.click(await slot.findByRole("button", { name: "Retry" }));

    await slot.findByText("#25337");
    expect(insightMethods(slot)).toEqual(["getInsight", "refresh"]);
  });

  it("keeps the last good data with its time when the last refresh failed", async () => {
    const slot = renderTab(ok(emptyInsight, "rate limited"));

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("rate limited")).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      within(alert)
        .getByText(/la(?-i:[sS])t updated/iu)
        .querySelector("time")?.dateTime,
    ).toBe("2026-09-24T10:00:00.000Z");
    expect(slot.getByText("#25337")).toBeTruthy();
  });

  it("does not show a refresh time while the data is current", async () => {
    const slot = renderTab(insight);

    await slot.findByText("#25337");
    expect(slot.queryByText(/la(?-i:[sS])t updated/iu)).toBeNull();
  });

  it("shows progress during a manual refresh and then the new data", async () => {
    const { promise, resolve: finish } = Promise.withResolvers<InsightResult>();
    const slot = renderTab(insight, () => promise);

    fireEvent.click(await slot.findByRole("button", { name: "Refresh" }));

    const busy = await slot.findByRole("button", { name: "Refreshing…" });
    expect(busy).toHaveProperty("disabled", true);
    await act(() =>
      Promise.try(() => finish(ok({ ...emptyInsight, pr: { ...pr, state: "merged" } }))),
    );
    await slot.findByText("Pull request merged");
    expect(slot.getByRole("button", { name: "Refresh" })).toHaveProperty("disabled", false);
  });

  it("does not show another thread's refresh as in progress", async () => {
    const slot = renderTab(insight, () => Promise.withResolvers<InsightResult>().promise);
    fireEvent.click(await slot.findByRole("button", { name: "Refresh" }));
    await slot.findByRole("button", { name: "Refreshing…" });

    const Tab = prTab.component;
    slot.lifecycle.rerender(<Tab threadId="thr_2" params={null} environment={null} />);

    expect(await slot.findByRole("button", { name: "Refresh" })).toHaveProperty("disabled", false);
  });

  it("shows new data when the server says this thread's insight changed", async () => {
    let current = insight;
    const slot = renderTab(() => current);
    await slot.findByText("Open");

    current = ok({ ...emptyInsight, pr: { ...pr, state: "merged" } });
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    await slot.findByText("Pull request merged");
  });

  it("ignores insight changes of other threads", async () => {
    const slot = renderTab(insight);
    await slot.findByText("Open");

    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_2"] });

    expect(insightMethods(slot)).toHaveLength(1);
  });

  it.each([
    ["queued", "In merge queue (#3)"],
    ["awaiting_checks", "Merge queue checks running (#3)"],
    ["merging", "Merging"],
    ["failed", "Merge queue failed"],
  ] as const)("shows the %s queue state as text instead of merge blockers", async (state, text) => {
    const slot = renderTab(ok({ ...emptyInsight, mergeQueue: { position: 3, state } }));

    const summary = await slot.findByRole("status", { name: "Merge verdict" });
    expect(summary.textContent).toBe(text);
    expect(slot.queryByRole("list", { name: "Merge blockers" })).toBeNull();
  });

  it("shows a failed queue entry in the problem tone", async () => {
    const slot = renderTab(ok({ ...emptyInsight, mergeQueue: { position: 1, state: "failed" } }));

    const summary = await slot.findByRole("status", { name: "Merge verdict" });
    expect(within(summary).getByText("Merge queue failed").className).toContain("text-destructive");
  });

  it("leaves out the merge queue of a PR that is not queued", async () => {
    const slot = renderTab(insight);

    await slot.findByRole("list", { name: "Merge blockers" });
    expect(slot.queryByRole("region", { name: "Merge queue" })).toBeNull();
  });

  it("says so when the PR has no checks", async () => {
    const slot = renderTab(ok(emptyInsight));

    await slot.findByText("No checks on the head commit");
  });
});

const readyInsight = ok({ ...emptyInsight, mergeAction: { kind: "merge", method: "SQUASH" } });

const renderMergeTab = function renderMergeTab({
  runPrAction = () => ({ kind: "ok" }),
  result = () => readyInsight,
}: {
  runPrAction?: () => ActionResult | Promise<ActionResult>;
  result?: () => InsightResult;
} = {}) {
  return renderSlot<ExperimentalThreadActionTabProps, typeof rpcContract>(
    prTab,
    { environment: null, params: null, threadId: "thr_1" },
    {
      rpc: {
        getInsight: result,
        refresh: result,
        ...unusedReviewRpc,
        runPrAction,
      },
    },
  );
};

const rejectedMerge = {
  kind: "error",
  message: "Head branch was modified. Review and try the merge again.",
} as const;

const mergeCalls = function mergeCalls(slot: ReturnType<typeof renderMergeTab>) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "runPrAction");
};

const openMergeDialog = async function openMergeDialog(slot: ReturnType<typeof renderMergeTab>) {
  fireEvent.click(await slot.findByRole("button", { name: "Squash and merge" }));
  return slot.findByRole("alertdialog");
};

describe("PR tab merge", () => {
  it("names the default merge method on the button", async () => {
    const slot = renderMergeTab();

    expect(await slot.findByRole("button", { name: "Squash and merge" })).toBeTruthy();
  });

  it.each([
    ["merge commit", "MERGE", "Create merge commit"],
    ["rebase", "REBASE", "Rebase and merge"],
  ] as const)("labels a %s default", async (_, method, label) => {
    const slot = renderMergeTab({
      result: () => ok({ ...emptyInsight, mergeAction: { kind: "merge", method } }),
    });

    expect(await slot.findByRole("button", { name: label })).toBeTruthy();
  });

  it("shows no merge button when the PR offers no merge", async () => {
    const slot = renderMergeTab({ result: () => ok(emptyInsight) });

    await slot.findByText("#25337");
    expect(slot.queryByRole("button", { name: /merge/iu })).toBeNull();
  });

  it("asks to confirm with the PR number, title, and method", async () => {
    const slot = renderMergeTab();

    const dialog = await openMergeDialog(slot);

    expect(within(dialog).getByText("Merge pull request #25337?")).toBeTruthy();
    expect(within(dialog).getByText(pr.title)).toBeTruthy();
    expect(within(dialog).getByText("Method: Squash and merge")).toBeTruthy();
    expect(mergeCalls(slot)).toEqual([]);
  });

  it("sends no merge when the user cancels", async () => {
    const slot = renderMergeTab();

    const dialog = await openMergeDialog(slot);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(slot.queryByRole("alertdialog")).toBeNull();
    expect(mergeCalls(slot)).toEqual([]);
  });

  it("sends one merge with the head commit the tab showed when the user confirms", async () => {
    const slot = renderMergeTab();

    const dialog = await openMergeDialog(slot);
    const confirm = within(dialog).getByRole("button", { name: "Squash and merge" });
    await act(() =>
      Promise.try(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      }),
    );

    expect(mergeCalls(slot)).toEqual([
      expect.objectContaining({
        input: { action: "merge", expectedHeadOid: pr.headOid, threadId: "thr_1" },
      }),
    ]);
  });

  it("disables the button while the merge runs", async () => {
    const { promise, resolve: finish } = Promise.withResolvers<ActionResult>();
    const slot = renderMergeTab({
      runPrAction: () => promise,
    });

    const dialog = await openMergeDialog(slot);
    fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));

    const busy = await slot.findByRole("button", { name: "Merging…" });
    expect(busy).toHaveProperty("disabled", true);
    fireEvent.click(busy);
    await act(() => Promise.try(() => finish({ kind: "ok" })));
    expect(mergeCalls(slot)).toHaveLength(1);
  });

  it("shows the GitHub error and gives the button back when the merge fails", async () => {
    const slot = renderMergeTab({ runPrAction: () => rejectedMerge });

    const dialog = await openMergeDialog(slot);
    fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));

    const byRole4 = await slot.findByRole("alert");
    expect(byRole4.textContent).toBe(rejectedMerge.message);
    expect(slot.getByRole("button", { name: "Squash and merge" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("drops the merge error once the tab shows a new head commit", async () => {
    let current = readyInsight;
    const slot = renderMergeTab({ result: () => current, runPrAction: () => rejectedMerge });
    const dialog = await openMergeDialog(slot);
    fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));
    await slot.findByRole("alert");

    current = ok({
      ...emptyInsight,
      mergeAction: { kind: "merge", method: "SQUASH" },
      pr: { ...pr, headOid: "9f1e" },
    });
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    expect(slot.queryByRole("alert")).toBeNull();
  });
});

const enqueueInsight = ok({ ...emptyInsight, mergeAction: { kind: "enqueue" } });

describe("PR tab enqueue", () => {
  it("shows an enqueue button and no merge button for a ready PR on a merge queue branch", async () => {
    const slot = renderMergeTab({ result: () => enqueueInsight });

    expect(await slot.findByRole("button", { name: "Enqueue" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: /merge/iu })).toBeNull();
  });

  it("sends one enqueue with the head commit the tab showed, without a dialog", async () => {
    const slot = renderMergeTab({ result: () => enqueueInsight });

    const enqueue = await slot.findByRole("button", { name: "Enqueue" });
    await act(() =>
      Promise.try(() => {
        fireEvent.click(enqueue);
        fireEvent.click(enqueue);
      }),
    );

    expect(slot.queryByRole("alertdialog")).toBeNull();
    expect(mergeCalls(slot)).toEqual([
      expect.objectContaining({
        input: { action: "enqueue", expectedHeadOid: pr.headOid, threadId: "thr_1" },
      }),
    ]);
  });

  it("disables the button while the enqueue runs", async () => {
    const { promise, resolve: finish } = Promise.withResolvers<ActionResult>();
    const slot = renderMergeTab({
      result: () => enqueueInsight,
      runPrAction: () => promise,
    });

    fireEvent.click(await slot.findByRole("button", { name: "Enqueue" }));

    expect(await slot.findByRole("button", { name: "Enqueuing…" })).toHaveProperty(
      "disabled",
      true,
    );
    await act(() => Promise.try(() => finish({ kind: "ok" })));
  });

  it("shows the GitHub error and gives the button back when the enqueue fails", async () => {
    const message = "Pull request is not mergeable";
    const slot = renderMergeTab({
      result: () => enqueueInsight,
      runPrAction: () => ({ kind: "error", message }),
    });

    fireEvent.click(await slot.findByRole("button", { name: "Enqueue" }));

    const byRole5 = await slot.findByRole("alert");
    expect(byRole5.textContent).toBe(message);
    expect(slot.getByRole("button", { name: "Enqueue" })).toHaveProperty("disabled", false);
  });

  it("shows Queued once the refresh after the enqueue arrives", async () => {
    let current = enqueueInsight;
    const slot = renderMergeTab({ result: () => current });

    fireEvent.click(await slot.findByRole("button", { name: "Enqueue" }));
    current = ok({
      ...emptyInsight,
      mergeAction: { kind: "queued" },
      mergeQueue: { position: 1, state: "queued" },
    });
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    await slot.findByText("In merge queue (#1)");
    expect(slot.queryByRole("button", { name: "Enqueue" })).toBeNull();
  });

  it("shows Queued and no button for a queued PR with running checks", async () => {
    const slot = renderMergeTab({
      result: () =>
        ok({
          ...emptyInsight,
          checks: [check("build", "running")],
          mergeAction: { kind: "queued" },
          mergeQueue: { position: 2, state: "awaiting_checks" },
        }),
    });

    await slot.findByText("Merge queue checks running (#2)");
    expect(
      slot.queryByRole("button", {
        name: /^(?:Enqueue|(?-i:[sS])qua(?-i:[sS])h and merge|Reba(?-i:[sS])e and merge|Create merge commit)$/iu,
      }),
    ).toBeNull();
  });
});

const banner = prSummarySlot(app);

const renderBanner = function renderBanner(
  result: InsightResult | (() => InsightResult),
  runPrAction: () => ActionResult | Promise<ActionResult> = () => ({ kind: "ok" }),
) {
  const getInsight = typeof result === "function" ? result : () => result;
  return renderSlot<object, typeof rpcContract>(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId: "thr_1" },
      },
      experimental_panel: { openTab: () => true },
      rpc: { getInsight, refresh: getInsight, ...unusedReviewRpc, runPrAction },
    },
  );
};

const blocked: PrInsight = {
  ...emptyInsight,
  blockers: [
    { code: "checks_failed", text: "2 checks failed" },
    { code: "behind", text: "Branch out of date" },
    { code: "review_required", text: "Review required" },
  ],
  reviewers: [{ codeOwner: true, kind: "team", name: "ai-governance", state: "pending" }],
};
const blockedInsight = ok(blocked);

const insightCalls = function insightCalls(slot: ReturnType<typeof renderBanner>) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "getInsight");
};

const settled = async function settled(slot: ReturnType<typeof renderBanner>) {
  await act(async () => {});
  expect(insightCalls(slot)).toHaveLength(1);
};

const queueWithThread = function queueWithThread(
  status: "idle" | "needs_you",
  returned: ReturnedReason | null,
) {
  const reviewPr = {
    ...queuePrRow,
    thread: { id: "thr_1", isReviewThread: true, returned, status },
  };
  return {
    hasReturned: returned !== null,
    hasUnseen: false,
    kind: "ok",
    loadedAt: 1,
    needsReview: [{ prs: [reviewPr], repo: "acme/api" }],
    reviewed: [],
    truncated: false,
  };
};

const openedCalls = function openedCalls(slot: ReturnType<typeof renderBanner>) {
  return slot.inspection.rpcCalls
    .filter((call) => call.method === "markThreadOpened")
    .map((call) => call.input);
};

describe("Composer banner", () => {
  it("shows only on thread composers", () => {
    expect(
      app.composerCustomizations.find((customization) => customization.id === "pr-insight"),
    ).toMatchObject({ scopes: ["thread"] });
  });

  it("reports its thread as opened", async () => {
    const slot = renderBanner(blockedInsight);

    await vi.waitFor(() => expect(openedCalls(slot)).toEqual([{ threadId: "thr_1" }]));
  });

  it("reports again when the open thread's agent comes back", async () => {
    const slot = renderBanner(blockedInsight);
    await vi.waitFor(() => expect(openedCalls(slot)).toHaveLength(1));

    await slot.behavior.emitRealtime("review-queue.updated", queueWithThread("idle", null));
    expect(openedCalls(slot)).toHaveLength(1);

    await slot.behavior.emitRealtime("review-queue.updated", queueWithThread("idle", "finished"));
    await vi.waitFor(() => expect(openedCalls(slot)).toHaveLength(2));
  });

  it("does not report a returned thread that waits for the user", async () => {
    const slot = renderBanner(blockedInsight);
    await vi.waitFor(() => expect(openedCalls(slot)).toHaveLength(1));

    await slot.behavior.emitRealtime(
      "review-queue.updated",
      queueWithThread("needs_you", "needs_you"),
    );

    expect(openedCalls(slot)).toHaveLength(1);
  });

  it("shows failed checks, pending review, and an out of date branch", async () => {
    const slot = renderBanner(blockedInsight);

    const button = await slot.findByRole("button");
    expect(button.textContent).toContain("2 checks failed");
    expect(button.textContent).toContain("1 review pending");
    expect(button.textContent).toContain("Branch out of date");
    expect(button.textContent).not.toContain("Review required");
  });

  it("opens the PR tab on click", async () => {
    const slot = renderBanner(blockedInsight);

    fireEvent.click(await slot.findByRole("button"));

    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]);
  });

  it("opens the PR tab on Overview", async () => {
    const subTab: string[] = [];
    renderHook(() => useCommandIntent("thr_1", "pr", (intent) => subTab.push(intent)));
    const slot = renderBanner(blockedInsight);
    const button = await slot.findByRole("button");
    subTab.length = 0;

    fireEvent.click(button);

    expect(subTab).toEqual(["show-overview"]);
  });

  it("asks for the insight of the composer's thread", async () => {
    const slot = renderBanner(blockedInsight);

    await slot.findByRole("button");
    expect(insightCalls(slot)).toEqual([
      expect.objectContaining({ input: { threadId: "thr_1" }, method: "getInsight" }),
    ]);
  });

  it("shows Open without readiness when no action is available", async () => {
    const slot = renderBanner(ok(emptyInsight));

    await settled(slot);
    expect(slot.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("is hidden when the thread has no PR", async () => {
    const slot = renderBanner({ kind: "no_pr" });

    await settled(slot);
    expect(slot.queryByRole("button")).toBeNull();
  });

  it("shows a merged PR banner that opens the PR tab without writing to GitHub", async () => {
    const slot = renderBanner(ok({ ...blocked, pr: { ...pr, state: "merged" } }));

    const button = await slot.findByRole("button", { name: "Pull request merged" });
    expect(slot.getAllByRole("button")).toHaveLength(1);
    expect(button.querySelector('[data-icon="GitMerge"]')).toBeTruthy();
    fireEvent.click(button);
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]);
    expect(slot.inspection.rpcCalls.some(({ method }) => method === "runPrAction")).toBe(false);
  });

  it("shows Closed without obsolete blockers", async () => {
    const slot = renderBanner(ok({ ...blocked, pr: { ...pr, state: "closed" } }));

    await settled(slot);
    expect(slot.getByRole("button", { name: "Closed" })).toBeTruthy();
  });

  it("shows the read error and Retry without a merge action", async () => {
    const slot = renderBanner({ kind: "error", message: "gh not logged in" });

    await settled(slot);
    expect(slot.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(slot.getByRole("alert").textContent).toContain("gh not logged in");
    expect(slot.queryByRole("button", { name: /merge|enqueue/iu })).toBeNull();
  });

  it("keeps showing the last good data when the last refresh failed", async () => {
    const slot = renderBanner(ok(blocked, "rate limited"));

    const byRole6 = await slot.findByRole("button", { name: /Open/u });
    expect(byRole6.textContent).toContain("2 checks failed");
    const alert = slot.getByRole("alert");
    expect(alert.textContent).toMatch(/^rate limited· Updated \d.*Retry$/u);
  });

  it("updates when the server says this thread's insight changed", async () => {
    let current: InsightResult = blockedInsight;
    const slot = renderBanner(() => current);
    await slot.findByRole("button");

    current = ok(emptyInsight);
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    expect(slot.getByRole("button", { name: "Open" })).toBeTruthy();
  });
});

const readyBanner = ok({
  ...emptyInsight,
  checks: [{ failure: null, name: "CI", required: false, status: "passed", url: null }],
  mergeAction: { kind: "merge", method: "SQUASH" },
});

const bannerMergeCalls = function bannerMergeCalls(slot: ReturnType<typeof renderBanner>) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "runPrAction");
};

describe("Composer banner merge action", () => {
  it.each([
    ["CLEAN", false, false, "Ready to merge", "Squash and merge"],
    ["HAS_HOOKS", true, true, "Ready to enqueue", "Enqueue"],
  ] as const)(
    "shows collected cancelled CI under %s until a newer successful rerun",
    async (mergeStateStatus, isRequired, isMergeQueueEnabled, readyText, actionText) => {
      const page = structuredClone(requiredChecksPage);
      page.data.repository.viewerDefaultMergeMethod = "SQUASH";
      const { pullRequest } = page.data.repository;
      pullRequest.mergeStateStatus = mergeStateStatus;
      pullRequest.isMergeQueueEnabled = isMergeQueueEnabled;
      const { contexts } = pullRequest.commits.nodes[0].commit.statusCheckRollup;
      const cancelled = {
        ...contexts.nodes[0],
        conclusion: "CANCELLED",
        isRequired,
        name: "CI",
      };
      contexts.nodes = [cancelled];
      const github = {
        fetchCheckRunDetails: () => Promise.try(() => ({ data: { nodes: [] } })),
        fetchOverviewPage: () => Promise.try(() => page),
      };
      const result2 = await collectInsight(github);
      let current = ok(result2.insight);
      const slot = renderBanner(() => current);

      const cancelledCheck = await slot.findByRole("button", { name: /1 check cancelled/u });
      expect(cancelledCheck.getAttribute("aria-label")).toBe("Open: 1 check cancelled");
      expect(slot.queryByText(/Ready to merge|Ready to enqueue/u)).toBeNull();
      expect(slot.container.querySelector(".text-success")).toBeNull();
      expect(slot.queryByRole("button", { name: /merge|enqueue/iu })).toBeNull();

      contexts.nodes = [
        cancelled,
        {
          ...cancelled,
          conclusion: "SUCCESS",
          databaseId: cancelled.databaseId + 1,
          id: "newer-ci",
        },
      ];
      const result3 = await collectInsight(github);
      current = ok(result3.insight);
      await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

      const byRole7 = await slot.findByRole("button", { name: new RegExp(readyText, "u") });
      expect(byRole7.getAttribute("aria-label")).toBe(`Open: ${readyText}`);
      expect(slot.getByRole("button", { name: actionText })).toHaveProperty("disabled", false);
      expect(slot.container.querySelector(".text-success")).not.toBeNull();
      expect(slot.queryByText(/cancelled/u)).toBeNull();
      expect(bannerMergeCalls(slot)).toEqual([]);
    },
  );

  it("shows Ready to merge and the merge button for a ready PR", async () => {
    const slot = renderBanner(readyBanner);

    expect(await slot.findByRole("button", { name: /Ready to merge/u })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Squash and merge" })).toBeTruthy();
  });

  it("opens the PR tab and sends no write when the user clicks the text", async () => {
    const slot = renderBanner(readyBanner);

    fireEvent.click(await slot.findByRole("button", { name: /Ready to merge/u }));
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]);
    expect(bannerMergeCalls(slot)).toEqual([]);
  });

  it("sends one merge with the shown head commit when the user confirms", async () => {
    const slot = renderBanner(readyBanner);

    fireEvent.click(await slot.findByRole("button", { name: "Squash and merge" }));
    const dialog = await slot.findByRole("alertdialog");
    expect(bannerMergeCalls(slot)).toEqual([]);
    const confirm = within(dialog).getByRole("button", { name: "Squash and merge" });
    await act(() =>
      Promise.try(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      }),
    );

    expect(bannerMergeCalls(slot)).toEqual([
      expect.objectContaining({
        input: { action: "merge", expectedHeadOid: pr.headOid, threadId: "thr_1" },
      }),
    ]);
  });

  it("sends one enqueue without a dialog for a ready PR on a merge queue branch", async () => {
    const slot = renderBanner(
      ok({
        ...emptyInsight,
        checks: [{ failure: null, name: "CI", required: false, status: "passed", url: null }],
        mergeAction: { kind: "enqueue" },
      }),
    );

    expect(await slot.findByRole("button", { name: /Ready to enqueue/u })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Enqueue" }));
    await act(async () => {});

    expect(slot.queryByRole("alertdialog")).toBeNull();
    expect(bannerMergeCalls(slot)).toEqual([
      expect.objectContaining({
        input: { action: "enqueue", expectedHeadOid: pr.headOid, threadId: "thr_1" },
      }),
    ]);
  });

  it("shows Queued and no merge or enqueue button for a queued PR", async () => {
    const slot = renderBanner(
      ok({
        ...emptyInsight,
        checks: [check("build", "running")],
        mergeAction: { kind: "queued" },
        mergeQueue: { position: 2, state: "awaiting_checks" },
      }),
    );

    expect(
      await slot.findByRole("button", { name: "Open: Merge queue checks running (#2)" }),
    ).toBeTruthy();
    expect(
      slot.queryByRole("button", {
        name: /^(?:Enqueue|(?-i:[sS])qua(?-i:[sS])h and merge|Reba(?-i:[sS])e and merge|Create merge commit)$/iu,
      }),
    ).toBeNull();
  });

  it("shows the blockers and no merge button for a PR with blockers", async () => {
    const slot = renderBanner(blockedInsight);

    const byRole8 = await slot.findByRole("button");
    expect(byRole8.textContent).toContain("2 checks failed");
    expect(slot.queryByRole("button", { name: /merge|enqueue/iu })).toBeNull();
  });

  it("replaces the merge controls with the merged banner once the PR is merged", async () => {
    let current: InsightResult = readyBanner;
    const slot = renderBanner(() => current);
    await slot.findByRole("button", { name: /Ready to merge/u });

    current = ok({ ...emptyInsight, pr: { ...pr, state: "merged" } });
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    expect(await slot.findByRole("button", { name: "Pull request merged" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: /Ready to merge/u })).toBeNull();
    expect(slot.queryByRole("button", { name: "Squash and merge" })).toBeNull();
    expect(slot.getAllByRole("button")).toHaveLength(1);
  });

  it.each([
    ["ready", readyBanner],
    ["queued", ok({ ...emptyInsight, mergeAction: { kind: "queued" } })],
    ["blocked", blockedInsight],
  ])("puts no button inside another button for a %s PR", async (_, result) => {
    const slot = renderBanner(result);

    await slot.findAllByRole("button");
    expect(slot.container.querySelector("button button")).toBeNull();
  });
});

const renderBannerFor = function renderBannerFor(
  threadId: string,
  getInsight: () => InsightResult | Promise<InsightResult>,
) {
  return renderSlot<object, typeof rpcContract>(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId },
      },
      rpc: { getInsight, refresh: getInsight, ...unusedReviewRpc },
    },
  );
};

const listed = (threadId: string) =>
  GITHUB_COMMANDS.filter((entry) =>
    entry.isAvailable?.({
      ...experimental_makeActionContext({
        panel: experimental_makePanelController({ openTab: () => true }),
      }),
      projectId: null,
      threadId,
    }),
  ).map(({ id }) => id);

describe("palette command availability", () => {
  it("lists the commands once the composer banner has loaded a ready PR", async () => {
    const slot = renderSlot<object, typeof rpcContract>(
      banner,
      {},
      {
        composer: {
          scope: {
            environmentId: null,
            kind: "thread",
            projectId: "proj_1",
            threadId: "thr_banner",
          },
        },
        rpc: { getInsight: () => readyBanner, refresh: () => readyBanner, ...unusedReviewRpc },
      },
    );
    expect(listed("thr_banner")).toEqual([]);

    await slot.findByRole("button", { name: /Ready to merge/u });

    expect(listed("thr_banner")).toContain("merge-pr");
    expect(listed("thr_banner")).toHaveLength(8);
  });

  it("lists the commands once a later load shows a PR", async () => {
    let current: InsightResult = { kind: "no_pr" };
    const slot = renderBannerFor("thr_later_pr", () => current);
    await settle();
    expect(listed("thr_later_pr")).toEqual([]);

    current = readyBanner;
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_later_pr"] });
    await slot.findByRole("button", { name: /Ready to merge/u });

    expect(listed("thr_later_pr")).toHaveLength(8);
  });

  it("ignores a stale load that ends after a newer one", async () => {
    const { promise: firstLoad, resolve: finishFirst } = Promise.withResolvers<InsightResult>();
    let loads = 0;
    const slot = renderBannerFor("thr_stale", () =>
      (loads += 1) - 1 === 0 ? firstLoad : ok(emptyInsight),
    );
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_stale"] });
    await settle();

    await act(() => Promise.try(() => finishFirst(readyBanner)));
    await settle();

    expect(listed("thr_stale")).not.toContain("merge-pr");
    expect(listed("thr_stale")).toHaveLength(7);
  });
});

describe("PR tab palette commands", () => {
  it("refreshes with progress, the same as the refresh button", async () => {
    const { promise, resolve: finish } = Promise.withResolvers<InsightResult>();
    const slot = renderTab(insight, () => promise);
    await slot.findByText("#25337");

    await act(() => Promise.try(() => postIntent("thr_1", "overview", "refresh")));

    expect(await slot.findByRole("button", { name: "Refreshing…" })).toBeTruthy();
    await act(() =>
      Promise.try(() => finish(ok({ ...emptyInsight, pr: { ...pr, state: "merged" } }))),
    );
    await slot.findByText("Pull request merged");
  });

  it("opens the PR on GitHub", async () => {
    postIntent("thr_1", "overview", "open-on-github");
    const slot = renderTab(insight);

    await slot.findByText("#25337");

    await vi.waitFor(() =>
      expect(slot.inspection.navigateCalls).toEqual([{ method: "openUrl", url: pr.url }]),
    );
  });

  it("opens no URL for a thread without a PR", async () => {
    postIntent("thr_1", "overview", "open-on-github");
    const slot = renderTab({ kind: "no_pr" });

    await slot.findByText("No pull request for this thread");
    await settle();

    expect(slot.inspection.navigateCalls).toEqual([]);
  });
});
