// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import type { InsightResult, rpcContract } from "../contract";
import type { PrInsight } from "../core/overview";
import { forgetInsights } from "./pr-availability";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { prSummarySlot } from "../test/pr-summary.test-support";

type StatusMethods = Pick<
  typeof rpcContract,
  "getInsight" | "refresh" | "runPrAction" | "prefetchPr"
>;
const app = await loadPluginApp(() => import("../app"));
const banner = prSummarySlot(app);
const tab = requireFixtureValue(app.threadPanelActions.find((action) => action.id === "pr"));
const pr = {
  additions: 1,
  author: "koenvg",
  baseRefName: "main",
  changedFiles: 1,
  deletions: 0,
  headOid: "a",
  headOwner: null,
  headRefName: "feature",
  isCrossRepository: false,
  number: 7,
  state: "open" as const,
  title: "Status parity",
  url: "https://github.com/o/r/pull/7",
};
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
const blocked: PrInsight = {
  ...emptyInsight,
  blockers: [
    { code: "checks_failed", text: "2 checks failed" },
    { code: "behind", text: "Branch out of date" },
    { code: "review_required", text: "Review required" },
  ],
  reviewers: [{ codeOwner: true, kind: "team", name: "ai-governance", state: "pending" }],
};
const ok = (insight: PrInsight): InsightResult => ({
  error: null,
  insight,
  kind: "ok",
  refreshedAt: 1,
});
const rpc = (result: InsightResult) => ({
  getInsight: () => result,
  prefetchPr: () => ({}),
  refresh: () => result,
  runPrAction: () => {
    throw new Error("Status presentation must not write to GitHub");
  },
});
afterEach(() => {
  cleanup();
  forgetInsights();
});

const renderBanner = function renderBanner(result: InsightResult) {
  return renderSlot<object, StatusMethods>(
    banner,
    {},
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId: "thr_1" },
      },
      experimental_panel: { openTab: () => true },
      rpc: rpc(result),
    },
  );
};
const renderTab = function renderTab(result: InsightResult) {
  return renderSlot<ExperimentalThreadActionTabProps, StatusMethods>(
    tab,
    { environment: null, params: null, threadId: "thr_1" },
    { rpc: rpc(result) },
  );
};

const prefetches = (slot: ReturnType<typeof renderBanner>) =>
  slot.inspection.rpcCalls.filter(({ method }) => method === "prefetchPr");

describe("PR read ahead", () => {
  it("asks the server to read the PR tab data ahead when the thread has a PR", async () => {
    const slot = renderBanner(ok(emptyInsight));

    await vi.waitFor(() =>
      expect(prefetches(slot)).toEqual([expect.objectContaining({ input: { threadId: "thr_1" } })]),
    );
  });

  it("reads nothing ahead for a thread without a PR", async () => {
    const slot = renderBanner({ kind: "no_pr" });

    await vi.waitFor(() => expect(slot.inspection.rpcCalls.length).toBeGreaterThan(0));
    expect(prefetches(slot)).toEqual([]);
  });
});

describe("PR state parity", () => {
  it.each([
    ["draft", "Draft"],
    ["open", "Open"],
    ["closed", "Closed"],
    ["merged", "Pull request merged"],
  ] as const)("keeps %s visible in both views without an action", async (state, label) => {
    const data = ok({ ...emptyInsight, pr: { ...pr, state } });
    const chat = renderBanner(data);
    const panel = renderTab(data);
    const status = await within(chat.container).findByRole("button", { name: label });
    await within(panel.container).findByText(label);
    expect(chat.container.querySelector("button button")).toBeNull();
    fireEvent.click(status);
    expect(chat.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: { availability: "action", context: { kind: "thread" }, id: "pr" } },
      },
    ]);
    expect(chat.inspection.rpcCalls.some(({ method }) => method === "runPrAction")).toBe(false);
  });

  it("keeps Draft beside failed checks and conflicts without repeating Draft in the banner", async () => {
    const data = ok({
      ...emptyInsight,
      blockers: [
        { code: "checks_failed", text: "1 check failed" },
        { code: "conflicts", text: "Merge conflicts" },
        { code: "draft", text: "Draft" },
      ],
      pr: { ...pr, state: "draft" },
    });
    const chat = renderBanner(data);
    const panel = renderTab(data);
    const button = await within(chat.container).findByRole("button", {
      name: /Draft.*1 check failed.*Merge conflicts/u,
    });
    expect(button.textContent?.match(/Draft/gu)).toHaveLength(1);
    await within(panel.container).findByRole("list", { name: "Merge blockers" });
    expect(panel.container.querySelector("[data-testid=pr-header]")?.textContent).toContain(
      "Draft",
    );
    expect(within(chat.container).queryByText(/Ready to/u)).toBeNull();
  });

  it.each(["closed", "merged"] as const)(
    "suppresses stale details and actions for %s in both views",
    async (state) => {
      const data = ok({
        ...blocked,
        mergeAction: { kind: "enqueue" },
        mergeQueue: { position: 3, state: "failed" },
        pr: { ...pr, state },
      });
      const chat = renderBanner(data);
      const panel = renderTab(data);
      await within(chat.container).findByRole("button", {
        name: state === "closed" ? "Closed" : "Pull request merged",
      });
      await within(panel.container).findByText(
        state === "closed" ? "Closed" : "Pull request merged",
      );
      for (const container of [chat.container, panel.container]) {
        expect(within(container).queryByText("2 checks failed")).toBeNull();
        expect(within(container).queryByText("Merge queue failed")).toBeNull();
        expect(within(container).queryByRole("button", { name: "Enqueue" })).toBeNull();
      }
    },
  );

  it.each([
    ["queued", "In merge queue (#3)"],
    ["awaiting_checks", "Merge queue checks running (#3)"],
    ["merging", "Merging"],
    ["failed", "Merge queue failed"],
  ] as const)("shows matching %s queue detail in both views", async (state, text) => {
    const data = ok({
      ...blocked,
      mergeAction: { kind: "queued" },
      mergeQueue: { position: 3, state },
    });
    const chat = renderBanner(data);
    const panel = renderTab(data);
    await within(chat.container).findByText(text);
    await within(panel.container).findByText(text);
    expect(within(chat.container).getByText("Open")).toBeTruthy();
    for (const container of [chat.container, panel.container]) {
      expect(within(container).queryByText("2 checks failed")).toBeNull();
      expect(within(container).queryByText("Queued", { exact: true })).toBeNull();
      expect(within(container).queryByText("Pull request merged")).toBeNull();
      expect(within(container).queryByRole("button", { name: "Enqueue" })).toBeNull();
      if (state === "failed") {
        expect(within(container).getByText(text).className).toContain("text-destructive");
      }
    }
  });

  it("shows neutral No checks and warns on merge confirmation when zero checks ran, while skipped checks stay ready", async () => {
    const noChecks = ok({
      ...emptyInsight,
      checks: [],
      mergeAction: { kind: "merge", method: "SQUASH" },
    });
    const chat = renderBanner(noChecks);
    const panel = renderTab(noChecks);
    await within(chat.container).findByRole("button", { name: "Open: No checks" });
    expect(chat.container.querySelector(".text-success")).toBeNull();
    expect(within(chat.container).queryByText("Ready to merge")).toBeNull();

    const mergeCard = await within(panel.container).findByRole("region", { name: "Merge status" });
    expect(within(mergeCard).getByText("No checks")).toBeTruthy();
    expect(mergeCard.className).not.toContain("border-success");
    expect(mergeCard.querySelector(".text-success")).toBeNull();

    fireEvent.click(within(chat.container).getByRole("button", { name: "Squash and merge" }));
    const dialog = await within(document.body).findByRole("alertdialog");
    expect(within(dialog).getByText("No checks have run on this commit.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    cleanup();
    forgetInsights();

    const skippedOnly = ok({
      ...emptyInsight,
      checks: [{ failure: null, name: "CI", required: false, status: "skipped", url: null }],
      mergeAction: { kind: "merge", method: "SQUASH" },
    });
    const skippedChat = renderBanner(skippedOnly);
    await within(skippedChat.container).findByRole("button", { name: "Open: Ready to merge" });
    expect(skippedChat.container.querySelector(".text-success")).not.toBeNull();
    fireEvent.click(
      within(skippedChat.container).getByRole("button", { name: "Squash and merge" }),
    );
    const skippedDialog = await within(document.body).findByRole("alertdialog");
    expect(within(skippedDialog).queryByText("No checks have run on this commit.")).toBeNull();
  });
});
