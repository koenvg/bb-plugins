// @vitest-environment jsdom
import {
  experimental_makeActionContext,
  experimental_makePanelController,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useCallback } from "react";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import type { InsightResult, ReviewResult, rpcContract, TimelineResult } from "../contract";
import type { ImageWireResult } from "../core/image-content";
import type { ReviewThread } from "../core/review-threads";
import type { TimelineEvent } from "../core/timeline";
import { postIntent } from "./command-intents";
import { GITHUB_COMMANDS } from "./commands";
import { forgetInsights } from "./pr-availability";
import { forgetSubTabs } from "./pr-sub-tab";
import type * as AppSdk from "@get-bb/plugin-sdk/app";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { forgetPrViews } from "./pr-view-snapshots";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof AppSdk>()),
  Markdown: ({ content }: { content: string }) => {
    const attach = useCallback(
      (node: HTMLDivElement | null) => {
        if (node) {
          const parsed = new DOMParser().parseFromString(
            content.replaceAll(' id="', ' id="user-content-'),
            "text/html",
          );
          node.replaceChildren(...parsed.body.childNodes);
        }
      },
      [content],
    );
    return <div data-testid="bb-markdown" ref={attach} />;
  },
}));

const Unobserved = function Unobserved() {
  return { disconnect: () => {}, observe: () => {} };
};

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", Unobserved);
  vi.stubGlobal("IntersectionObserver", Unobserved);
});

const app = await loadPluginApp(() => import("../app"));
const prTab = requireFixtureValue(app.threadPanelActions.find((action) => action.id === "pr"));

afterEach(() => {
  cleanup();
  forgetInsights();
  forgetSubTabs();
  forgetPrViews();
  vi.restoreAllMocks();
});

const emptyReview: ReviewResult = {
  commentDrafts: [],
  draftMedia: {},
  drafts: {},
  files: [],
  head: {
    oid: "def456",
    prNodeId: "PR_1",
    state: "OPEN",
    viewerIsAuthor: false,
    viewerReview: null,
  },
  kind: "ok",
  newCommentIds: [],
  summaryDraft: null,
  threads: { outdated: [], placed: [] },
  viewedMarks: {},
};

interface Handlers {
  getInsight?: () => InsightResult | Promise<InsightResult>;
  getReview?: () => ReviewResult | Promise<ReviewResult>;
  getTimeline?: () => TimelineResult | Promise<TimelineResult>;
  getPrBodyImage?: () => ImageWireResult;
}

const fail = () => ({ kind: "error" as const, message: "unused" });

const renderPanel = function renderPanel(threadId = "thr_1", handlers: Handlers = {}) {
  return renderSlot<ExperimentalThreadActionTabProps, typeof rpcContract>(
    prTab,
    { environment: null, params: null, threadId },
    {
      rpc: {
        addPrComment: fail,
        archiveReview: fail,
        createCommentDraft: fail,
        deleteCommentDraft: fail,
        discardDraft: fail,
        getDrafts: () => ({ kind: "no_pr" }),
        getInsight: handlers.getInsight ?? (() => ({ kind: "no_pr" })),
        getPrBodyImage:
          handlers.getPrBodyImage ??
          (() => ({ code: "read", kind: "error", message: "unavailable" })),
        getPrImage: () => ({ code: "read", kind: "error", message: "unavailable" }),
        getPrInsight: () => ({ kind: "no_pr" }),
        getPrSummary: () => ({ kind: "no_pr" }),
        getPrVideo: () => ({ code: "read", kind: "error", message: "unavailable" }),
        getPrimaryHost: () => ({ hostId: null }),
        getReview: handlers.getReview ?? (() => emptyReview),
        getReviewPrompt: () => ({ prompt: "" }),
        getReviewQueue: () => ({ kind: "error", lastGood: null, message: "unused" }),
        getTimeline: handlers.getTimeline ?? (() => ({ kind: "no_pr" })),
        listReviewPrompts: () => ({ defaultPrompt: "", projects: [] }),
        localCommitsAhead: () => ({ kind: "unknown" }),
        markCommentsSeen: fail,
        markNeedsReview: fail,
        markQueueSeen: fail,
        markReviewed: fail,
        markThreadOpened: fail,
        prefetchPr: () => ({}),
        refresh: () => ({ kind: "no_pr" }),
        refreshPrInsight: () => ({ kind: "no_pr" }),
        refreshReviewQueue: () => ({ kind: "error", lastGood: null, message: "unused" }),
        reply: () => ({ kind: "post_failed", message: "unused" }),
        runPrAction: fail,
        saveCommentDraft: fail,
        saveDraft: fail,
        saveReviewPrompt: () => ({ defaultPrompt: "", projects: [] }),
        saveSummaryDraft: fail,
        sendToAgent: fail,
        setResolved: fail,
        startReview: () => ({ threadId: "unused" }),
        submitReview: () => ({ kind: "error", message: "unused", url: null }),
        updateViewed: fail,
      },
    },
  );
};

type Slot = ReturnType<typeof renderPanel>;

const subTab = function subTab(slot: Slot, name: "Overview" | "Files") {
  return slot.getByRole("tab", { name });
};

const selected = function selected(slot: Slot) {
  return slot.getByRole("tab", { selected: true }).querySelector("[data-tab-label]")?.textContent;
};

const reviewCalls = function reviewCalls(slot: Slot) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "getReview");
};

const never = () => Promise.withResolvers<never>().promise;

describe("PR panel", () => {
  it("registers one flush PR action and no Review action", () => {
    expect(app.threadPanelActions.map(({ id }) => id)).toEqual(["pr"]);
    expect(prTab).toMatchObject({ layout: "flush", title: "PR" });
  });

  it("starts a new PR tab on Overview", async () => {
    const slot = renderPanel();

    await slot.findAllByText("No pull request for this thread");

    expect(selected(slot)).toBe("Overview");
    expect(slot.getByRole("tabpanel").id).toBe(
      subTab(slot, "Overview").getAttribute("aria-controls"),
    );
  });

  it("switches to Files on a click", async () => {
    const slot = renderPanel();

    fireEvent.click(subTab(slot, "Files"));

    expect(selected(slot)).toBe("Files");
    expect(await slot.findByText("0 files changed")).toBeTruthy();
  });

  it("switches with the arrow keys", () => {
    const slot = renderPanel();

    fireEvent.keyDown(subTab(slot, "Overview"), { key: "ArrowRight" });

    expect(selected(slot)).toBe("Files");
    expect(document.activeElement).toBe(subTab(slot, "Files"));
  });

  it("does not read the PR files before Files shows", async () => {
    const slot = renderPanel();

    await slot.findAllByText("No pull request for this thread");

    expect(reviewCalls(slot)).toEqual([]);
  });

  it("keeps Files mounted and hidden while Overview shows", async () => {
    const slot = renderPanel();
    fireEvent.click(subTab(slot, "Files"));
    const files = await slot.findByText("0 files changed");

    fireEvent.click(subTab(slot, "Overview"));

    expect(files.isConnected).toBe(true);
    expect(files.closest("[role=tabpanel]")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(subTab(slot, "Files"));
    expect(slot.getByText("0 files changed")).toBe(files);
    expect(reviewCalls(slot)).toHaveLength(1);
  });

  it("keeps the selected sub-tab after an unmount", () =>
    Promise.try(() => {
      const first = renderPanel();
      fireEvent.click(subTab(first, "Files"));
      first.lifecycle.unmount();

      const second = renderPanel();

      expect(selected(second)).toBe("Files");
    }));

  it("keeps the sub-tab of each thread", () => {
    const first = renderPanel("thr_a");
    fireEvent.click(subTab(first, "Files"));
    first.lifecycle.unmount();

    expect(selected(renderPanel("thr_b"))).toBe("Overview");
  });

  it("selects the sub-tab that an intent names", () =>
    Promise.try(() => {
      const slot = renderPanel();

      act(() => postIntent("thr_1", "pr", "show-files"));
      expect(selected(slot)).toBe("Files");

      act(() => postIntent("thr_1", "pr", "show-overview"));
      expect(selected(slot)).toBe("Overview");
    }));

  it("does not read the PR files when an Overview open meets a tab remembered on Files", async () => {
    const first = renderPanel("thr_remembered");
    fireEvent.click(subTab(first, "Files"));
    first.lifecycle.unmount();
    postIntent("thr_remembered", "pr", "show-overview");

    const second = renderPanel("thr_remembered");

    expect(selected(second)).toBe("Overview");
    await second.findAllByText("No pull request for this thread");
    expect(reviewCalls(second)).toEqual([]);
  });

  it("selects the sub-tab of an intent posted before it mounts", () => {
    postIntent("thr_1", "pr", "show-files");

    expect(selected(renderPanel())).toBe("Files");
  });

  it.each(["Overview", "Files"] as const)("shows the no PR state on %s", async (name) => {
    const slot = renderPanel("thr_1", { getReview: () => ({ kind: "no_pr" }) });

    fireEvent.click(subTab(slot, name));

    const panel = slot.getByRole("tabpanel");
    expect(await within(panel).findByText("No pull request for this thread")).toBeTruthy();
  });

  it.each(["Overview", "Files"] as const)("shows loading on %s", (name) => {
    const slot = renderPanel("thr_1", { getInsight: never, getReview: never });

    fireEvent.click(subTab(slot, name));

    expect(within(slot.getByRole("tabpanel")).getByText("Loading pull request…")).toBeTruthy();
  });

  it.each(["Overview", "Files"] as const)("shows the read error on %s", async (name) => {
    const slot = renderPanel("thr_1", {
      getInsight: () => ({ kind: "error", message: "gh not logged in" }),
      getReview: () => ({ kind: "error", message: "gh not logged in" }),
    });

    fireEvent.click(subTab(slot, name));

    const panel = slot.getByRole("tabpanel");
    expect(await within(panel).findByText("gh not logged in")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: /Retry/u })).toBeTruthy();
  });
});

const runCommand = function runCommand(id: string, threadId = "thr_1") {
  const found = requireFixtureValue(GITHUB_COMMANDS.find((entry) => entry.id === id));
  void found.run({
    ...experimental_makeActionContext({
      panel: experimental_makePanelController({ openTab: () => true }),
    }),
    projectId: null,
    threadId,
  });
};

describe("PR panel palette commands", () => {
  it("Submit review opens a closed PR tab on Files with the Submit panel", async () => {
    runCommand("submit-review");
    const slot = renderPanel();

    expect(selected(slot)).toBe("Files");
    expect(await slot.findByRole("region", { name: "Submit review" })).toBeTruthy();
  });

  it("Submit review switches an open PR tab from Overview to Files", async () => {
    const slot = renderPanel();
    await slot.findAllByText("No pull request for this thread");

    act(() => runCommand("submit-review"));

    expect(selected(slot)).toBe("Files");
    expect(await slot.findByRole("region", { name: "Submit review" })).toBeTruthy();
  });

  it("does not open the Submit panel again after a remount", async () => {
    runCommand("submit-review");
    const first = renderPanel();
    await first.findByRole("region", { name: "Submit review" });
    fireEvent.click(first.getByRole("button", { name: "Submit review" }));
    first.lifecycle.unmount();

    const second = renderPanel();

    await second.findByText("0 files changed");
    expect(second.queryByRole("region", { name: "Submit review" })).toBeNull();
  });

  it.each(["next-comment", "previous-comment", "open-pr-files"])(
    "%s switches an open PR tab to Files",
    async (id) => {
      const slot = renderPanel();
      await slot.findAllByText("No pull request for this thread");

      act(() => runCommand(id));

      expect(selected(slot)).toBe("Files");
      expect(await slot.findByText("0 files changed")).toBeTruthy();
    },
  );

  it.each(["open-pr-tab", "refresh-pr"])("%s switches an open PR tab to Overview", (id) => {
    const slot = renderPanel();
    fireEvent.click(subTab(slot, "Files"));

    act(() => runCommand(id));

    expect(selected(slot)).toBe("Overview");
  });

  it("Open PR on GitHub keeps the sub-tab", () => {
    const slot = renderPanel();
    fireEvent.click(subTab(slot, "Files"));

    act(() => runCommand("open-pr-on-github"));

    expect(selected(slot)).toBe("Files");
  });
});

const openPr = (refreshedAt: number): InsightResult => ({
  error: null,
  insight: {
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
      headOid: "def456",
      headOwner: null,
      headRefName: "feature",
      isCrossRepository: false,
      number: 42,
      state: "open",
      title: "Split the panel",
      url: "https://github.com/o/r/pull/42",
    },
    reviewers: [],
  },
  kind: "ok",
  refreshedAt,
});

const timelineOf = (events: TimelineEvent[]): TimelineResult => ({
  description: { at: "2026-10-01T09:00:00Z", author: "koenvg", body: "" },
  events,
  kind: "ok",
  locked: false,
  newCommentIds: [],
  olderCursor: null,
  prNodeId: "PR_1",
  viewerCanUpdate: true,
});

const timelineReads = function timelineReads(slot: Slot) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "getTimeline");
};

describe("PR panel Overview conversation", () => {
  it("shows the file count and an unresolved threads dot on the Files tab", async () => {
    const pr = openPr(1);
    const withThreads: InsightResult =
      pr.kind === "ok"
        ? {
            ...pr,
            insight: {
              ...pr.insight,
              blockers: [{ code: "unresolved_threads", text: "1 unresolved thread" }],
              pr: { ...pr.insight.pr, changedFiles: 18 },
            },
          }
        : pr;
    const slot = renderPanel("thr_1", { getInsight: () => withThreads });

    const files = subTab(slot, "Files");
    await vi.waitFor(() => expect(files.textContent).toContain("18"));
    expect(files.querySelector("[title='Unresolved review threads']")).toBeTruthy();
    expect(
      document.querySelector(
        `#${CSS.escape(requireFixtureValue(files.getAttribute("aria-describedby")))}`,
      )?.textContent,
    ).toBe("18 changed files, unresolved review threads");
  });

  it("shows the conversation below the PR status", async () => {
    const slot = renderPanel("thr_1", {
      getInsight: () => openPr(1),
      getTimeline: () => timelineOf([]),
    });

    expect(await slot.findByText("No conversation yet")).toBeTruthy();
    expect(slot.getByText("#42")).toBeTruthy();
  });

  it.each([
    ["Markdown", (src: string) => `![top](${src} "Top")`],
    ["HTML", (src: string) => `<img width="300" alt="top" src="${src}">`],
  ])("shows a %s image of a private repo file in the description", async (_form, image) => {
    const sha = "dffbecff4ed7e07f585558fe80a74ce684f9aae8";
    const src = `https://github.com/collibra/frontend/raw/${sha}/ac-image-AC-1-1-top.png`;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:top");
    const slot = renderPanel("thr_1", {
      getInsight: () => openPr(1),
      getPrBodyImage: () => ({
        content: "iVBORw0KGgoAAAAA",
        kind: "ready",
        mime: "image/png",
        sizeBytes: 12,
      }),
      getTimeline: () => ({
        ...timelineOf([]),
        description: { at: "2026-10-01T09:00:00Z", author: "koenvg", body: `| ${image(src)} |` },
      }),
    });

    const shown = await slot.findByRole("img", { name: "top" });

    expect(shown.getAttribute("src")).toBe("blob:top");
    expect(
      slot.inspection.rpcCalls
        .filter((call) => call.method === "getPrBodyImage")
        .map((call) => call.input),
    ).toEqual([
      {
        owner: "collibra",
        path: "ac-image-AC-1-1-top.png",
        repo: "frontend",
        sha,
        threadId: "thr_1",
      },
    ]);
  });

  it("keeps the PR status when the conversation read fails", async () => {
    const slot = renderPanel("thr_1", {
      getInsight: () => openPr(1),
      getTimeline: () => ({ kind: "error", message: "rate limited" }),
    });

    const alert = await slot.findByRole("alert");

    expect(alert.textContent).toContain("rate limited");
    expect(slot.getByText("#42")).toBeTruthy();
  });

  it("reads the conversation again when the PR status refreshes", async () => {
    let refreshedAt = 1;
    const slot = renderPanel("thr_1", {
      getInsight: () => openPr(refreshedAt),
      getTimeline: () => timelineOf([]),
    });
    await slot.findByText("No conversation yet");
    expect(timelineReads(slot)).toHaveLength(1);

    refreshedAt = 2;
    await slot.behavior.emitRealtime("insight.updated", { threadIds: ["thr_1"] });

    await vi.waitFor(() => expect(timelineReads(slot)).toHaveLength(2));
  });
});

const reviewComment = (id: string) => ({
  author: "bob",
  avatarUrl: null,
  body: `comment ${id}`,
  createdAt: "2026-10-01T10:00:00Z",
  diffHunk: "@@ -1 +1 @@",
  id,
  url: `https://github.com/o/r/pull/42#discussion_${id}`,
});

const outdatedThread = (id: string, commentId: string, resolved: boolean): ReviewThread => ({
  comments: [reviewComment(commentId)],
  hasMoreComments: false,
  id,
  line: null,
  originalLine: 1,
  outdated: true,
  path: "src/a.ts",
  resolved,
  side: "RIGHT",
});

const bobReview: TimelineEvent = {
  actor: "bob",
  at: "2026-10-01T10:00:00Z",
  body: "Split this",
  id: "R1",
  inlineCommentIds: ["C2", "C3"],
  inlineCount: 2,
  kind: "review",
  state: "changes_requested",
  url: "https://github.com/o/r/pull/42#pullrequestreview-1",
};

const renderWithReview = function renderWithReview(threads: ReviewThread[]) {
  return renderPanel("thr_1", {
    getInsight: () => openPr(1),
    getReview: () => ({ ...emptyReview, threads: { outdated: threads, placed: [] } }),
    getTimeline: () => timelineOf([bobReview]),
  });
};

const jumped = function jumped(slot: Slot) {
  return Array.from(
    slot.container.querySelectorAll<HTMLElement>("[data-jumped]"),
    (element) => element.dataset.reviewThreadId,
  );
};

describe("PR panel review link", () => {
  it("shows Files and highlights the first thread of the review", async () => {
    const slot = renderWithReview([
      outdatedThread("T1", "C1", false),
      outdatedThread("T2", "C2", false),
      outdatedThread("T3", "C3", false),
    ]);

    fireEvent.click(await slot.findByRole("button", { name: "2 inline comments" }));

    expect(selected(slot)).toBe("Files");
    await vi.waitFor(() => expect(jumped(slot)).toEqual(["T2"]));
  });

  it("turns on Show resolved when all threads of the review are resolved", async () => {
    const slot = renderWithReview([
      outdatedThread("T2", "C2", true),
      outdatedThread("T3", "C3", true),
    ]);

    fireEvent.click(await slot.findByRole("button", { name: "2 inline comments" }));

    await vi.waitFor(() => expect(jumped(slot)).toEqual(["T2"]));
    expect(
      (slot.getByRole("checkbox", { name: "Show resolved" }) as HTMLInputElement).checked,
    ).toBe(true);
  });
});
