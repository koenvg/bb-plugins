// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { NewThreadComposerProps, PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type {
  ActionResult,
  InsightResult,
  LoadedReviewQueue,
  ReviewQueueResult,
  rpcContract,
} from "../contract";
import type { PrInsight } from "../core/overview";
import { buildReviewPrompt } from "../core/review-prompt";
import { ok, panelRpc, queuePr, reviewThread, view } from "../test/review-queue-fixtures";
import type { PanelRpc, QueueHandler } from "../test/review-queue-fixtures";
import { isBuiltinIconName } from "../components/ui/icon";
import { OVERVIEW_LAYOUT_KEY } from "./use-overview-layout";
import manifest from "../package.json";
import type * as AppSdk from "@get-bb/plugin-sdk/app";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const noop = () => {};

const submitOutcomes: Promise<"cleared" | "kept">[] = [];

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual = await importOriginal<typeof AppSdk>();
  const DraftKeepingComposer = (props: NewThreadComposerProps) => {
    const Composer = actual.experimental_NewThreadComposer;
    return (
      <Composer
        {...props}
        onSubmit={(request) => {
          submitOutcomes.push(
            Promise.resolve()
              .then(() => props.onSubmit(request))
              .then(
                () => "cleared" as const,
                () => "kept" as const,
              ),
          );
        }}
      />
    );
  };
  return { ...actual, experimental_NewThreadComposer: DraftKeepingComposer };
});

const app = await loadPluginApp(() => import("../app"));
const panel = requireFixtureValue(
  app.navPanels.find((registration) => registration.id === "pull-requests"),
);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  submitOutcomes.length = 0;
});

const renderPanel = function renderPanel(
  subPath: string,
  getReviewQueue: QueueHandler,
  rpc: Partial<PanelRpc> = {},
) {
  return renderSlot<PluginNavPanelProps, typeof rpcContract>(
    panel,
    { subPath },
    { rpc: panelRpc(getReviewQueue, rpc) },
  );
};

const findCard = async function findCard(
  slot: ReturnType<typeof renderPanel>,
  listName: string,
  name: string,
) {
  const section = await slot.findByRole("region", { name: listName });
  return within(section).getByRole("listitem", { name });
};

const rpcMethods = function rpcMethods(slot: ReturnType<typeof renderPanel>) {
  return slot.inspection.rpcCalls.map((call) => call.method);
};

// In the Unicode regexes, (?-i:…) keeps the original ASCII case folding and word boundaries.
describe("Pull Requests panel routes", () => {
  it("registers the Pull Requests nav panel", () => {
    expect(panel).toMatchObject({ path: "pull-requests", title: "Pull Requests" });
  });

  it("uses a bb icon name for the nav panel and the plugin branding, which bb shows in its place", () => {
    expect(isBuiltinIconName(panel.icon)).toBe(true);
    expect(manifest.bb.branding.icon).toBe(panel.icon);
  });

  it("leaves the panel title to the host header", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    await findCard(slot, "Needs review", "acme/api#15");
    expect(slot.queryByRole("heading", { name: "Pull Requests" })).toBeNull();
  });

  it("renders the lists at the panel root", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    expect(await slot.findByRole("region", { name: "Needs review" })).toBeTruthy();
    expect(slot.queryByTestId("bb-new-thread-composer")).toBeNull();
  });

  it("renders the composer for a review subpath", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])));

    expect(await slot.findByTestId("bb-new-thread-composer")).toBeTruthy();
    expect(slot.queryByRole("region", { name: "Needs review" })).toBeNull();
  });

  it("renders the lists for an unknown subpath", async () => {
    const slot = renderPanel("review/acme/api/not-a-number", () => ok(view([queuePr()])));

    expect(await slot.findByRole("region", { name: "Needs review" })).toBeTruthy();
  });
});

describe("Pull Requests lists", () => {
  it("shows the number of review requests in the list header", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr(), queuePr({ number: 12 }), queuePr({ number: 3, repo: "acme/web" })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getByTestId("queue-count").textContent).toBe("3");
  });

  it("shows the repo groups in server order", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr(), queuePr({ number: 3, repo: "acme/web" })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(
      within(reviews)
        .getAllByTestId("queue-group")
        .map((heading) => heading.textContent),
    ).toEqual(["acme/api", "acme/web"]);
  });

  it("shows the number, title, author, and age on a card", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByRole("heading").textContent).toBe("#15 Add rate limits");
    expect(within(card).getByText("alice")).toBeTruthy();
    expect(within(card).getByText("2 hours ago")).toBeTruthy();
    expect(within(card).queryByText("Draft")).toBeNull();
  });

  it("shows the repository on the group header and not on each card", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr(), queuePr({ number: 12 }), queuePr({ number: 9 })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getAllByText("acme/api")).toHaveLength(1);
    expect(within(reviews).getByTestId("queue-group").textContent).toBe("acme/api");
  });

  it("shows the time since the last update, not since creation", async () => {
    const slot = renderPanel("", () =>
      ok(
        view([
          queuePr({
            createdAt: new Date(Date.now() - 150 * 86_400_000).toISOString(),
            updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          }),
        ]),
      ),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByText("2 days ago")).toBeTruthy();
  });

  it("leads each row with the CI mark and keeps author, age, review decision, and Draft in one meta row", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ draft: true, reviewDecision: "APPROVED" })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(card.querySelector(":scope > [data-testid=queue-ci]")).toBe(card.firstElementChild);
    expect(card.firstElementChild).not.toBeNull();
    const meta = within(card).getByTestId("queue-meta");
    expect(within(meta).getByText("alice")).toBeTruthy();
    expect(within(meta).getByText("now")).toBeTruthy();
    expect(within(meta).getByTestId("queue-review-decision")).toBeTruthy();
    expect(within(meta).getByText("Draft")).toBeTruthy();
    expect(within(meta).queryByRole("button")).toBeNull();
    expect(within(card).getByRole("button", { name: "Start review" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Show overview" })).toBeTruthy();
  });

  it("shows each GitHub label in the meta row with its color as a dot", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ labels: [{ color: "D93F0B", name: "DO NOT REVIEW" }] })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const label = within(within(card).getByTestId("queue-meta")).getByTestId("queue-label");
    expect(label.textContent).toBe("DO NOT REVIEW");
    const dot = label.firstElementChild as HTMLElement;
    expect(dot.style.backgroundColor).toBe("rgb(217, 63, 11)");
  });

  it.each([
    ["DO NOT REVIEW", true],
    ["do not merge", true],
    ["accessibility", false],
    ["donotes", false],
  ])("marks the label %s as blocking: %s", async (name, blocking) => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ labels: [{ color: "D93F0B", name }] })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const label = within(card).getByTestId("queue-label");
    expect(Object.hasOwn(label.dataset, "blocking")).toBe(blocking);
  });

  it("shows a label with an invalid color with a neutral dot", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ labels: [{ color: "red;x", name: "odd" }] })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const dot = within(card).getByTestId("queue-label").firstElementChild as HTMLElement;
    expect(dot.getAttribute("style")).toBeNull();
    expect(dot.classList.contains("bg-muted-foreground/60")).toBe(true);
  });

  it("shows Draft on a draft card", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ ci: "failed", draft: true })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByText("Draft")).toBeTruthy();
    expect(within(within(card).getByTestId("queue-meta")).getByText("CI failed")).toBeTruthy();
  });

  it.each([
    ["merged", "Merged"],
    ["closed", "Closed"],
  ] as const)("shows a %s PR with its state label instead of Draft", async (state, text) => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ closedAt: new Date().toISOString(), draft: true, state })])),
    );

    const meta = within(await findCard(slot, "Needs review", "acme/api#15")).getByTestId(
      "queue-meta",
    );
    expect(within(meta).getByText(text)).toBeTruthy();
    expect(within(meta).queryByText("Draft")).toBeNull();
  });

  it("shows no state label on an open PR", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).queryByText("Merged")).toBeNull();
    expect(within(card).queryByText("Closed")).toBeNull();
  });

  it.each([
    ["passed", "CI passed"],
    ["failed", "CI failed"],
    ["running", "CI running"],
    ["none", "No checks"],
  ] as const)("shows CI state %s", async (ci, text) => {
    const slot = renderPanel("", () => ok(view([queuePr({ ci })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(within(card).getByTestId("queue-meta")).getByText(text)).toBeTruthy();
  });

  it.each([
    ["APPROVED", "Approved"],
    ["CHANGES_REQUESTED", "Changes requested"],
  ] as const)("shows review decision %s", async (reviewDecision, text) => {
    const slot = renderPanel("", () => ok(view([queuePr({ reviewDecision })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByTestId("queue-review-decision").textContent).toBe(text);
  });

  it.each([
    ["APPROVED", "You approved"],
    ["DISMISSED", "Your review was dismissed"],
    ["CHANGES_REQUESTED", "You requested changes"],
    ["COMMENTED", "You commented"],
    [null, "Not reviewed by you"],
  ] as const)("shows your review %s in the meta row", async (yourReview, text) => {
    const slot = renderPanel("", () => ok(view([queuePr({ yourReview })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const meta = within(card).getByTestId("queue-meta");
    expect(within(meta).getByTestId("queue-your-review").textContent).toBe(text);
  });

  it.each([null, "REVIEW_REQUIRED"] as const)(
    "shows no review decision when GitHub reports %s",
    async (reviewDecision) => {
      const slot = renderPanel("", () => ok(view([queuePr({ reviewDecision })])));

      const card = await findCard(slot, "Needs review", "acme/api#15");
      expect(within(card).queryByTestId("queue-review-decision")).toBeNull();
      expect(within(card).queryByText("Review required")).toBeNull();
    },
  );

  it("says when a list holds only the first 50 PRs", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()], true)));

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getByText("Showing first 50")).toBeTruthy();
  });

  it("says when a list is empty", async () => {
    const slot = renderPanel("", () => ok(view([])));

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getByText("Nothing to review")).toBeTruthy();
    expect(within(reviews).getByTestId("queue-count").textContent).toBe("0");
  });

  it("keeps the old lists visible during a manual refresh", async () => {
    let finish: (result: LoadedReviewQueue) => void = noop;
    const slot = renderPanel("", () => ok(view([queuePr()])), {
      refreshReviewQueue: () => {
        const { promise: pendingPromise, resolve } =
          Promise.withResolvers<Parameters<NonNullable<typeof finish>>[0]>();
        finish = resolve;
        return pendingPromise;
      },
    });

    await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));

    await slot.findByRole("button", { name: "Refreshing…" });
    expect(slot.getByText("Add rate limits")).toBeTruthy();
    await act(() =>
      Promise.try(() => finish(ok(view([queuePr({ title: "Add rate limits v2" })])))),
    );
    await slot.findByText("Add rate limits v2");
    expect(rpcMethods(slot)).toEqual(["getReviewQueue", "refreshReviewQueue"]);
  });
});

describe("Pull Requests card actions", () => {
  it("offers Start review on a review request with a project", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Start review" }));

    expect(within(card).queryByRole("button", { name: /^Open thread/u })).toBeNull();
    expect(slot.inspection.navigateCalls).toEqual([
      {
        method: "toPluginPanel",
        options: { subPath: "review/acme/api/15" },
        path: "pull-requests",
      },
    ]);
  });

  it("shows the no project hint once on the group header and no Start review on its cards", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ projectIds: [] }), queuePr({ number: 12, projectIds: [] })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getAllByText("No bb project for this repository")).toHaveLength(1);
    for (const name of ["acme/api#15", "acme/api#12"]) {
      const card = within(reviews).getByRole("listitem", { name });
      expect(within(card).queryByText("No bb project for this repository")).toBeNull();
      expect(within(card).queryByRole("button", { name: "Start review" })).toBeNull();
      expect(within(card).getByRole("button", { name: "Show overview" })).toBeTruthy();
    }
  });

  it("shows no project hint on a group that has a project", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr(), queuePr({ number: 3, projectIds: [], repo: "acme/web" })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).getAllByText("No bb project for this repository")).toHaveLength(1);
    expect(
      within(await findCard(slot, "Needs review", "acme/api#15")).getByRole("button", {
        name: "Start review",
      }),
    ).toBeTruthy();
  });

  it("offers Open thread on a review request with a linked thread", async () => {
    const slot = renderPanel("", () =>
      ok(
        view([
          queuePr({
            thread: { id: "thr_linked", isReviewThread: false, returned: null, status: "idle" },
          }),
        ]),
      ),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).queryByRole("button", { name: "Start review" })).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: /^Open thread/u }));

    expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_linked" }]);
  });
});

const prInsight = (overrides: Partial<PrInsight> = {}): InsightResult => ({
  error: null,
  insight: {
    autoMergeAction: { kind: "none" },
    blockers: [],
    canUpdateBranch: false,
    checks: [],
    mergeAction: { kind: "none" },
    mergeQueue: null,
    pr: {
      additions: 12,
      author: "alice",
      baseRefName: "main",
      changedFiles: 2,
      deletions: 3,
      headOid: "head-15",
      headOwner: null,
      headRefName: "rate-limits",
      isCrossRepository: false,
      number: 15,
      state: "open",
      title: "Add rate limits",
      url: "https://github.com/acme/api/pull/15",
    },
    reviewers: [],
    ...overrides,
  },
  kind: "ok",
  refreshedAt: Date.now(),
});

const overview = function overview(slot: ReturnType<typeof renderPanel>) {
  return slot.findByRole("complementary", { name: "Pull request overview" });
};

const prInsightCalls = function prInsightCalls(slot: ReturnType<typeof renderPanel>) {
  return slot.inspection.rpcCalls.filter(
    (call) => call.method === "getPrInsight" || call.method === "refreshPrInsight",
  );
};

const prTitle = function prTitle(title: string) {
  const result = prInsight();
  if (result.kind !== "ok") {
    throw new Error("unreachable");
  }
  return { ...result.insight.pr, title };
};

const renderOverview = function renderOverview() {
  return renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
    getPrInsight: () => prInsight(),
  });
};

const handleOf = async function handleOf(slot: ReturnType<typeof renderPanel>) {
  const handle = within(await overview(slot)).getByRole("separator", {
    name: "Resize overview",
  });
  return { handle, width: () => Number(handle.getAttribute("aria-valuenow")) };
};

const saved = function saved() {
  return JSON.parse(localStorage.getItem(OVERVIEW_LAYOUT_KEY) ?? "null");
};

describe("PR overview side panel", () => {
  it.each([
    ["without a thread", queuePr({ projectIds: [] })],
    ["with a thread", queuePr({ thread: reviewThread })],
  ])("opens the overview from the GitHub icon of a row %s", async (_, pr) => {
    const slot = renderPanel("", () => ok(view([pr])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Show overview" }));

    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", options: { subPath: "pr/acme/api/15" }, path: "pull-requests" },
    ]);
  });

  it("shows the list and the overview of the selected PR", async () => {
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () => prInsight(),
    });

    const overviewPanel = await overview(slot);
    expect(
      await within(overviewPanel).findByRole("heading", { name: "Add rate limits" }),
    ).toBeTruthy();
    expect(
      within(overviewPanel).getByRole("link", { name: "Open on GitHub" }).getAttribute("href"),
    ).toBe("https://github.com/acme/api/pull/15");
    expect(slot.getByRole("region", { name: "Needs review" })).toBeTruthy();
    expect(prInsightCalls(slot).map(({ method, input }) => ({ input, method }))).toEqual([
      { input: { number: 15, owner: "acme", repo: "api" }, method: "getPrInsight" },
    ]);
  });

  it("shows blockers, reviewers, and checks without thread actions", async () => {
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () =>
        prInsight({
          autoMergeAction: { kind: "enable", method: "SQUASH" },
          blockers: [
            { code: "behind", text: "Branch out of date" },
            { code: "conflicts", text: "Merge conflicts" },
          ],
          canUpdateBranch: true,
          checks: [{ failure: null, name: "lint", required: true, status: "passed", url: null }],
          mergeAction: { kind: "merge", method: "SQUASH" },
          reviewers: [{ codeOwner: false, kind: "user", name: "bob", state: "approved" }],
        }),
    });

    const overviewPanel = await overview(slot);
    const blockers = await within(overviewPanel).findByRole("list", { name: "Merge blockers" });
    expect(within(blockers).getByText("Branch out of date")).toBeTruthy();
    expect(within(blockers).getByRole("link", { name: /Resolve on GitHub/u })).toBeTruthy();
    expect(within(overviewPanel).getByRole("list", { name: "Reviewers" }).textContent).toContain(
      "bob",
    );
    expect(within(overviewPanel).getByRole("region", { name: "Checks" }).textContent).toContain(
      "1 passed",
    );
    expect(within(overviewPanel).getByText(/^Updated/u)).toBeTruthy();
    expect(
      within(overviewPanel)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual(["Maximize overview", "Close overview", "Refresh"]);
  });

  it("marks the selected row and closes the overview from its GitHub icon", async () => {
    const slot = renderPanel(
      "pr/acme/api/15",
      () => ok(view([queuePr(), queuePr({ number: 12 })])),
      {
        getPrInsight: () => prInsight(),
      },
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(card.getAttribute("aria-current")).toBe("true");
    const other = await findCard(slot, "Needs review", "acme/api#12");
    expect(other.getAttribute("aria-current")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Hide overview" }));

    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", options: { subPath: "" }, path: "pull-requests" },
    ]);
  });

  it("goes back to the plain list on Close overview", async () => {
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () => prInsight(),
    });

    fireEvent.click(within(await overview(slot)).getByRole("button", { name: "Close overview" }));

    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", options: { subPath: "" }, path: "pull-requests" },
    ]);
  });

  it("asks the server to read GitHub again on Refresh", async () => {
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () => prInsight(),
      refreshPrInsight: () => prInsight({ pr: { ...prTitle("Add rate limits v2") } }),
    });

    const overviewPanel = await overview(slot);
    fireEvent.click(await within(overviewPanel).findByRole("button", { name: "Refresh" }));

    expect(
      await within(overviewPanel).findByRole("heading", { name: "Add rate limits v2" }),
    ).toBeTruthy();
    expect(prInsightCalls(slot).map(({ method }) => method)).toEqual([
      "getPrInsight",
      "refreshPrInsight",
    ]);
  });

  it("keeps the last good overview when a refresh fails", async () => {
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () => prInsight(),
      refreshPrInsight: () => ({ kind: "error", message: "gh not logged in" }),
    });

    const overviewPanel = await overview(slot);
    fireEvent.click(await within(overviewPanel).findByRole("button", { name: "Refresh" }));

    const byRole = await within(overviewPanel).findByRole("alert");
    expect(byRole.textContent).toContain("gh not logged in");
    expect(within(overviewPanel).getByRole("heading", { name: "Add rate limits" })).toBeTruthy();
  });

  it("reloads when the server publishes an update for the PR", async () => {
    let title = "Add rate limits";
    const slot = renderPanel("pr/acme/api/15", () => ok(view([queuePr()])), {
      getPrInsight: () => prInsight({ pr: prTitle(title) }),
    });
    const overviewPanel = await overview(slot);
    await within(overviewPanel).findByRole("heading", { name: "Add rate limits" });

    title = "Add rate limits v2";
    await slot.behavior.emitRealtime("insight.updated", { prKeys: ["acme/api#14"], threadIds: [] });
    expect(prInsightCalls(slot)).toHaveLength(1);
    await slot.behavior.emitRealtime("insight.updated", { prKeys: ["acme/api#15"], threadIds: [] });

    expect(
      await within(overviewPanel).findByRole("heading", { name: "Add rate limits v2" }),
    ).toBeTruthy();
  });

  describe("layout", () => {
    beforeEach(() => {
      localStorage.clear();
      Element.prototype.setPointerCapture = vi.fn();
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function overviewBounds(this: HTMLElement) {
          const width =
            Number(
              this.style
                .getPropertyValue("--overview-width")
                .match(/^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u)?.[0],
            ) || 0;
          return {
            bottom: 0,
            height: 0,
            left: 0,
            right: width,
            toJSON: () => ({}),
            top: 0,
            width,
            x: 0,
            y: 0,
          };
        },
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
      delete (Element.prototype as Partial<Element>).setPointerCapture;
    });

    it("starts 440px wide", async () => {
      const slot = renderOverview();
      const { width } = await handleOf(slot);

      expect(width()).toBe(440);
      const result2 = await overview(slot);
      expect(result2.style.getPropertyValue("--overview-width")).toBe("440px");
    });

    it("grows 10px per ArrowLeft and shrinks per ArrowRight, and saves the width", async () => {
      const { handle, width } = await handleOf(renderOverview());

      fireEvent.keyDown(handle, { key: "ArrowLeft" });
      expect(width()).toBe(450);

      fireEvent.keyDown(handle, { key: "ArrowRight" });
      fireEvent.keyDown(handle, { key: "ArrowRight" });
      expect(width()).toBe(430);
      expect(saved()).toEqual({ maximized: false, width: 430 });
    });

    it("grows when dragged left and saves the width on release", async () => {
      const { handle, width } = await handleOf(renderOverview());

      fireEvent.pointerDown(handle, { button: 0, clientX: 500, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });

      expect(width()).toBe(540);
      expect(saved()).toBeNull();

      fireEvent.pointerUp(handle, { clientX: 400, pointerId: 1 });

      expect(saved()).toEqual({ maximized: false, width: 540 });
    });

    it.each([
      ["left", 0, 960],
      ["right", 1100, 360],
    ])("stops at the bounds when dragged far %s", async (_, to, expected) => {
      const { handle, width } = await handleOf(renderOverview());

      fireEvent.pointerDown(handle, { button: 0, clientX: 1000, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientX: to, pointerId: 1 });
      fireEvent.pointerUp(handle, { clientX: to, pointerId: 1 });

      expect(width()).toBe(expected);
    });

    it("resets to 440px on double-click", async () => {
      localStorage.setItem(OVERVIEW_LAYOUT_KEY, JSON.stringify({ maximized: false, width: 700 }));
      const { handle, width } = await handleOf(renderOverview());

      fireEvent.doubleClick(handle);

      expect(width()).toBe(440);
    });

    it("opens with the saved width after a remount", async () => {
      const first = renderOverview();
      const result3 = await handleOf(first);
      fireEvent.keyDown(result3.handle, { key: "ArrowLeft" });
      first.unmount();

      const { width } = await handleOf(renderOverview());

      expect(width()).toBe(450);
    });

    it("hides the list while maximized and shows it again on restore", async () => {
      const slot = renderOverview();
      const overviewPanel = await overview(slot);
      await findCard(slot, "Needs review", "acme/api#15");

      fireEvent.click(within(overviewPanel).getByRole("button", { name: "Maximize overview" }));

      expect(slot.queryByRole("region", { name: "Needs review" })).toBeNull();
      expect(within(overviewPanel).queryByRole("separator")).toBeNull();
      expect(saved()).toEqual({ maximized: true, width: 440 });

      fireEvent.click(within(overviewPanel).getByRole("button", { name: "Restore overview" }));

      expect(slot.getByRole("region", { name: "Needs review" })).toBeTruthy();
      expect(
        within(overviewPanel).getByRole("separator", { name: "Resize overview" }),
      ).toBeTruthy();
    });

    it("reopens maximized after a remount", async () => {
      const first = renderOverview();
      fireEvent.click(
        within(await overview(first)).getByRole("button", { name: "Maximize overview" }),
      );
      first.unmount();

      const slot = renderOverview();

      expect(
        within(await overview(slot)).getByRole("button", { name: "Restore overview" }),
      ).toBeTruthy();
      expect(slot.queryByRole("region", { name: "Needs review" })).toBeNull();
    });
  });
});

describe("Pull Requests updates", () => {
  it("renders the stored view on mount without a refresh", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    await findCard(slot, "Needs review", "acme/api#15");
    expect(rpcMethods(slot)).toEqual(["getReviewQueue"]);
  });

  it("shows loading until the first background load is published", async () => {
    const slot = renderPanel("", () => ({ kind: "loading" }));

    expect(await slot.findByText("Loading pull requests…")).toBeTruthy();
    await slot.behavior.emitRealtime("review-queue.updated", ok(view([queuePr()])));

    expect(await findCard(slot, "Needs review", "acme/api#15")).toBeTruthy();
    expect(slot.queryByText("Loading pull requests…")).toBeNull();
  });

  it("shows a published update without a call", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));
    await findCard(slot, "Needs review", "acme/api#15");

    await slot.behavior.emitRealtime(
      "review-queue.updated",
      ok(view([queuePr(), queuePr({ number: 16, title: "Add caching" })])),
    );

    expect(await findCard(slot, "Needs review", "acme/api#16")).toBeTruthy();
    expect(rpcMethods(slot)).toEqual(["getReviewQueue"]);
  });

  it("ignores a malformed update", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));
    await findCard(slot, "Needs review", "acme/api#15");

    await slot.behavior.emitRealtime("review-queue.updated", { kind: "ok" });

    expect(await findCard(slot, "Needs review", "acme/api#15")).toBeTruthy();
  });

  it("asks the server to refresh on Refresh", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));
    await findCard(slot, "Needs review", "acme/api#15");

    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));

    await slot.findByRole("button", { name: "Refresh" });
    expect(rpcMethods(slot)).toEqual(["getReviewQueue", "refreshReviewQueue"]);
  });

  it("makes no calls of its own while open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slot = renderPanel("", () => ok(view([queuePr()])));
    await findCard(slot, "Needs review", "acme/api#15");

    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));

    expect(rpcMethods(slot)).toEqual(["getReviewQueue"]);
  });

  it("puts Refresh and the update time on the Needs review header row", async () => {
    const slot = renderPanel("", () =>
      ok({ ...view([queuePr()]), loadedAt: Date.now() - 3 * 60_000 }),
    );

    const section = await slot.findByRole("region", { name: "Needs review" });
    const headerRow = requireFixtureValue(
      within(section).getByRole("heading", { name: /Needs review/u }).parentElement,
    );
    expect(within(headerRow).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(headerRow.textContent).toContain("Updated 3 minutes ago");
    expect(slot.getAllByRole("button", { name: "Refresh" })).toHaveLength(1);
  });
});

describe("Pull Requests errors", () => {
  const notLoggedIn: ReviewQueueResult = {
    kind: "error",
    lastGood: null,
    message: "gh not logged in",
  };

  it("shows the reason and a retry action without earlier data", async () => {
    let result: ReviewQueueResult = notLoggedIn;
    const slot = renderPanel("", () => result);

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("gh not logged in")).toBeTruthy();
    expect(within(alert).queryByText(/la(?-i:[sS])t updated/iu)).toBeNull();
    expect(slot.queryByRole("region", { name: "Needs review" })).toBeNull();

    result = ok(view([queuePr()]));
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await findCard(slot, "Needs review", "acme/api#15");
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("keeps the last good lists with their load time", async () => {
    const slot = renderPanel("", () => ({ ...notLoggedIn, lastGood: view([queuePr()]) }));

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("gh not logged in")).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      within(alert)
        .getByText(/la(?-i:[sS])t updated/iu)
        .querySelector("time")?.dateTime,
    ).toBe("2026-10-02T09:30:00.000Z");
    expect(await findCard(slot, "Needs review", "acme/api#15")).toBeTruthy();
  });

  it("keeps the lists of an earlier load when a refresh fails", async () => {
    let result: ReviewQueueResult = ok(view([queuePr()]));
    const slot = renderPanel("", () => result);
    await findCard(slot, "Needs review", "acme/api#15");

    result = notLoggedIn;
    fireEvent.click(slot.getByRole("button", { name: "Refresh" }));

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("gh not logged in")).toBeTruthy();
    expect(within(alert).getByText(/la(?-i:[sS])t updated/iu)).toBeTruthy();
    expect(slot.getByText("Add rate limits")).toBeTruthy();
  });

  it("shows the message of a rejected call", async () => {
    const slot = renderPanel("", () => {
      throw new Error("No host available");
    });

    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("No host available")).toBeTruthy();
  });
});

describe("Review composer", () => {
  it("seeds the composer with the project, a new worktree, the prompt, and a draft key", async () => {
    const pr = queuePr();
    const slot = renderPanel("review/acme/api/15", () => ok(view([pr])));

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(composer.dataset.defaultProjectId).toBe("prj_api");
    expect(JSON.parse(requireFixtureValue(composer.dataset.defaultEnvironment))).toEqual({
      hostId: "host-1",
      type: "host",
      workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" },
    });
    expect(composer.dataset.draftKey).toBe("github-insight:review:acme/api#15");
    expect(
      (within(composer).getByTestId("bb-new-thread-composer-input") as HTMLTextAreaElement).value,
    ).toBe(buildReviewPrompt(pr));
  });

  it("seeds the composer with the prompt from the server", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      getReviewPrompt: ({ number, title, url }) => ({ prompt: `Saved #${number} ${title} ${url}` }),
    });

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(
      (within(composer).getByTestId("bb-new-thread-composer-input") as HTMLTextAreaElement).value,
    ).toBe("Saved #15 Add rate limits https://github.com/acme/api/pull/15");
  });

  it("seeds the default prompt when the prompt lookup fails", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      getReviewPrompt: () => {
        throw new Error("no settings");
      },
    });

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(
      (within(composer).getByTestId("bb-new-thread-composer-input") as HTMLTextAreaElement).value,
    ).toBe(buildReviewPrompt(queuePr()));
  });

  it("seeds no environment without a primary host", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      getPrimaryHost: () => ({ hostId: null }),
    });

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(composer.dataset.defaultEnvironment).toBeFalsy();
  });

  it("seeds no environment when the host lookup fails", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      getPrimaryHost: () => {
        throw new Error("no config");
      },
    });

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(composer.dataset.defaultEnvironment).toBeFalsy();
  });

  it("goes back to the lists without starting a thread", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])));

    await slot.findByTestId("bb-new-thread-composer");
    fireEvent.click(slot.getByRole("button", { name: "Back" }));

    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", options: { subPath: "" }, path: "pull-requests" },
    ]);
    expect(rpcMethods(slot)).not.toContain("startReview");
  });

  it("starts the review and opens the new thread", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])));

    fireEvent.click(await slot.findByTestId("bb-new-thread-composer-submit"));

    expect(await submitOutcomes[0]).toBe("cleared");
    const start = slot.inspection.rpcCalls.find((call) => call.method === "startReview");
    expect(start?.input).toMatchObject({
      pr: {
        number: 15,
        repo: "acme/api",
        title: "Add rate limits",
        url: "https://github.com/acme/api/pull/15",
      },
      request: {
        environment: { type: "host", workspace: { type: "managed-worktree" } },
        input: [{ text: buildReviewPrompt(queuePr()), type: "text" }],
        projectId: "prj_api",
      },
    });
    expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_new" }]);
  });

  it("keeps the draft and shows the error when the start fails", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      startReview: () => {
        throw new Error("spawn failed");
      },
    });

    fireEvent.click(await slot.findByTestId("bb-new-thread-composer-submit"));

    expect(await submitOutcomes[0]).toBe("kept");
    const alert = await slot.findByRole("alert");
    expect(within(alert).getByText("spawn failed")).toBeTruthy();
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("keeps the first project when an update changes the project order", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])));
    const byTestId = await slot.findByTestId("bb-new-thread-composer");
    expect(byTestId.dataset.defaultProjectId).toBe("prj_api");

    await slot.behavior.emitRealtime(
      "review-queue.updated",
      ok(view([queuePr({ projectIds: ["prj_api_new", "prj_api"] })])),
    );

    expect(slot.getByTestId("bb-new-thread-composer").dataset.defaultProjectId).toBe("prj_api");
  });

  it("keeps the composer when an update drops the PR", async () => {
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])));
    const composer = await slot.findByTestId("bb-new-thread-composer");

    await slot.behavior.emitRealtime("review-queue.updated", ok(view([])));

    expect(slot.getByTestId("bb-new-thread-composer")).toBe(composer);
    expect(slot.queryByText("This pull request is not in your review requests")).toBeNull();
  });

  it("seeds the composer from the new PR when the route changes", async () => {
    const other = queuePr({ number: 16, title: "Add caching" });
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr(), other])));
    await slot.findByTestId("bb-new-thread-composer");

    const Panel = panel.component;
    slot.lifecycle.rerender(<Panel subPath="review/acme/api/16" />);

    const composer = await slot.findByTestId("bb-new-thread-composer");
    expect(composer.dataset.draftKey).toBe("github-insight:review:acme/api#16");
    expect(
      (within(composer).getByTestId("bb-new-thread-composer-input") as HTMLTextAreaElement).value,
    ).toBe(buildReviewPrompt(other));
  });

  it("finds the PR when the subpath repo differs in case", async () => {
    const slot = renderPanel("review/Acme/API/15", () => ok(view([queuePr()])));

    expect(await slot.findByTestId("bb-new-thread-composer")).toBeTruthy();
  });

  it("says so when the PR is not in the review requests", async () => {
    const slot = renderPanel("review/acme/api/99", () => ok(view([queuePr()])));

    expect(await slot.findByText("This pull request is not in your review requests")).toBeTruthy();
    expect(slot.queryByTestId("bb-new-thread-composer")).toBeNull();
  });
});

describe("Reviewed section", () => {
  it("shows Needs review above Reviewed", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    await findCard(slot, "Needs review", "acme/api#15");
    expect(slot.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual([
      "Needs review",
      "Reviewed",
    ]);
  });

  it("starts collapsed with its count and expands", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ review: "reviewed" }), queuePr({ number: 12, review: "reviewed" })])),
    );

    const reviewed = await slot.findByRole("region", { name: "Reviewed" });
    const toggle = within(reviewed).getByRole("button", { name: /Reviewed/u });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(reviewed).getByTestId("queue-count").textContent).toBe("2");
    expect(within(reviewed).queryByRole("listitem")).toBeNull();

    fireEvent.click(toggle);

    expect(within(reviewed).getByRole("listitem", { name: "acme/api#15" })).toBeTruthy();
  });

  it("labels a PR that got a new commit after the review", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ review: "updated_since_review" })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByText("New commits")).toBeTruthy();
  });

  it("shows no updated label on a PR that was never reviewed", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).queryByText("New commits")).toBeNull();
  });

  it.each([
    ["new_comments", "New comments"],
    ["requested_again", "Review requested again"],
  ] as const)("labels a marked PR with %s activity as %s", async (activity, label) => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ newActivity: [activity], review: "reviewed" })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByText(label)).toBeTruthy();
  });

  it("shows a push, comments, and a new request together", async () => {
    const slot = renderPanel("", () =>
      ok(
        view([
          queuePr({
            newActivity: ["new_comments", "requested_again"],
            review: "updated_since_review",
          }),
        ]),
      ),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByText("New commits")).toBeTruthy();
    expect(within(card).getByText("New comments")).toBeTruthy();
    expect(within(card).getByText("Review requested again")).toBeTruthy();
  });

  it("offers Mark reviewed on a marked PR that came back with new activity", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ newActivity: ["new_comments"], review: "reviewed" })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByRole("button", { name: "Mark reviewed" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Mark as needs review" })).toBeNull();
  });

  it("shows no activity label on a PR without new activity", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).queryByText("New comments")).toBeNull();
    expect(within(card).queryByText("Review requested again")).toBeNull();
  });
});

const expandReviewed = async function expandReviewed(slot: ReturnType<typeof renderPanel>) {
  const reviewed = await slot.findByRole("region", { name: "Reviewed" });
  fireEvent.click(within(reviewed).getByRole("button", { name: /Reviewed/u }));
  return reviewed;
};

describe("Mark actions", () => {
  it("sends the head shown on the card and disables the action until the server answers", async () => {
    let answer: (result: ActionResult) => void = noop;
    const slot = renderPanel("", () => ok(view([queuePr()])), {
      markReviewed: () => {
        const { promise: pendingPromise2, resolve } =
          Promise.withResolvers<Parameters<NonNullable<typeof answer>>[0]>();
        answer = resolve;
        return pendingPromise2;
      },
    });

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Mark reviewed" }));

    await vi.waitFor(() =>
      expect(
        within(card).getByRole("button", { name: "Mark reviewed" }).hasAttribute("disabled"),
      ).toBe(true),
    );
    const call = slot.inspection.rpcCalls.find((candidate) => candidate.method === "markReviewed");
    expect(call?.input).toEqual({ headOid: "head-15", number: 15, repo: "acme/api" });
    await act(() => Promise.try(() => answer({ kind: "ok" })));
    expect(
      within(card).getByRole("button", { name: "Mark reviewed" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("moves the PR to Reviewed when the server publishes the mark", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));
    await findCard(slot, "Needs review", "acme/api#15");

    await slot.behavior.emitRealtime(
      "review-queue.updated",
      ok(view([queuePr({ review: "reviewed" })])),
    );

    const reviewed = await expandReviewed(slot);
    expect(within(reviewed).getByRole("listitem", { name: "acme/api#15" })).toBeTruthy();
    expect(
      within(slot.getByRole("region", { name: "Needs review" })).getByText("Nothing to review"),
    ).toBeTruthy();
  });

  it("keeps the PR and shows the error when the mark fails", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])), {
      markReviewed: () => ({ kind: "error", message: "disk full" }),
    });

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Mark reviewed" }));

    expect(within(await slot.findByRole("alert")).getByText("disk full")).toBeTruthy();
    expect(await findCard(slot, "Needs review", "acme/api#15")).toBeTruthy();
  });

  it("asks the server to mark a reviewed PR as needs review", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ review: "reviewed" })])));

    const reviewed = await expandReviewed(slot);
    const card = within(reviewed).getByRole("listitem", { name: "acme/api#15" });
    fireEvent.click(within(card).getByRole("button", { name: "Mark as needs review" }));

    await vi.waitFor(() =>
      expect(
        slot.inspection.rpcCalls.find((candidate) => candidate.method === "markNeedsReview")?.input,
      ).toEqual({
        number: 15,
        repo: "acme/api",
      }),
    );
  });
});

describe("Thread on the PR row", () => {
  it.each([
    ["running", "Running"],
    ["needs_you", "Needs you"],
    ["idle", "Waiting"],
    ["error", "Failed"],
  ] as const)("shows thread status %s", async (status, text) => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ thread: { ...reviewThread, status } })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByTestId("review-status").textContent).toBe(text);
  });

  it("names the thread button by its action and its status", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread: reviewThread })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const button = within(card).getByRole("button", { name: "Open thread: Running" });
    expect(within(button).getByTestId("review-status")).toBeTruthy();
    expect(within(within(card).getByTestId("queue-meta")).queryByText("Running")).toBeNull();
  });

  it("opens the thread from the row", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread: reviewThread })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: /^Open thread/u }));

    expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_review" }]);
  });

  it.each([
    [
      "a branch thread",
      { id: "thr_branch", isReviewThread: false, returned: null, status: "idle" },
    ],
    ["no thread", null],
  ] as const)("keeps Archive thread in place but disabled for %s", async (_, thread) => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const archive = within(card).getByRole("button", { name: "Archive thread" });
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(archive);
    expect(rpcMethods(slot)).toEqual(["getReviewQueue"]);
  });

  it("explains why Archive thread is disabled", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.pointerMove(within(card).getByRole("button", { name: "Archive thread" }), {
      pointerType: "mouse",
    });

    const byRole2 = await slot.findByRole("tooltip");
    expect(byRole2.textContent).toBe("Only review threads can be archived");
  });

  it("enables Archive thread for a review thread", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread: reviewThread })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(
      within(card).getByRole("button", { name: "Archive thread" }).getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("archives the review thread and offers Start review again without a refresh", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread: reviewThread })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Archive thread" }));

    expect(await within(card).findByRole("button", { name: "Start review" })).toBeTruthy();
    expect(within(card).queryByTestId("review-status")).toBeNull();
    const archive = slot.inspection.rpcCalls.find((call) => call.method === "archiveReview");
    expect(archive?.input).toEqual({ threadId: "thr_review" });
    expect(rpcMethods(slot)).toEqual(["getReviewQueue", "archiveReview"]);
  });

  it("keeps the thread and shows the reason when the archive is refused", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ thread: reviewThread })])), {
      archiveReview: () => ({ kind: "error", message: "This thread is not a review thread" }),
    });

    const card = await findCard(slot, "Needs review", "acme/api#15");
    fireEvent.click(within(card).getByRole("button", { name: "Archive thread" }));

    expect(
      within(await slot.findByRole("alert")).getByText("This thread is not a review thread"),
    ).toBeTruthy();
    expect(within(card).getByRole("button", { name: /^Open thread/u })).toBeTruthy();
  });
});

describe("returned review threads on cards", () => {
  it.each([
    ["idle", "finished", "Ready"],
    ["needs_you", "needs_you", "Needs you"],
    ["error", "failed", "Failed"],
  ] as const)("shows a %s thread that came back as %s", async (status, returned, text) => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ thread: { ...reviewThread, returned, status } })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByTestId("review-status").textContent).toBe(text);
  });

  it("shows an opened idle thread with the plain status", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ thread: { ...reviewThread, status: "idle" } })])),
    );

    const card = await findCard(slot, "Needs review", "acme/api#15");
    expect(within(card).getByTestId("review-status").textContent).toBe("Waiting");
  });
});

const visibleCards = function visibleCards(reviews: HTMLElement) {
  return within(reviews)
    .getAllByRole("listitem")
    .map((card) => card.getAttribute("aria-label"));
};

describe("agent status filter", () => {
  const running = { ...reviewThread, status: "running" } as const;
  const needsYou = { ...reviewThread, status: "needs_you" } as const;
  const idle = { ...reviewThread, status: "idle" } as const;

  const agentQueue = function agentQueue() {
    return ok(
      view([
        queuePr({ number: 1, thread: running }),
        queuePr({ number: 2, thread: running }),
        queuePr({ number: 3, repo: "acme/web", thread: needsYou }),
        queuePr({ number: 4, thread: idle }),
        queuePr({ number: 5, repo: "acme/web" }),
      ]),
    );
  };

  it("counts active agent states in the Needs review header and skips idle threads", async () => {
    const slot = renderPanel("", agentQueue);

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    const filter = within(reviews).getByRole("group", { name: "Filter by agent status" });
    expect(
      within(filter)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Running 2", "Needs you 1"]);
  });

  it("counts returned and errored threads under the same labels their rows show", async () => {
    const slot = renderPanel("", () =>
      ok(
        view([
          queuePr({ number: 1, thread: { ...reviewThread, returned: "finished", status: "idle" } }),
          queuePr({ number: 2, thread: { ...reviewThread, status: "error" } }),
          queuePr({ number: 3, thread: { ...reviewThread, returned: "failed", status: "idle" } }),
        ]),
      ),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    fireEvent.click(within(reviews).getByRole("button", { name: "Failed 2" }));
    expect(
      within(reviews)
        .getAllByTestId("review-status")
        .map((status) => status.textContent),
    ).toEqual(["Failed", "Failed"]);
    expect(within(reviews).getByRole("button", { name: "Ready 1" })).toBeTruthy();
  });

  it("hides the filter and shows Nothing to review when the list empties under a filter", async () => {
    const slot = renderPanel("", agentQueue);

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    fireEvent.click(within(reviews).getByRole("button", { name: "Running 2" }));
    await slot.behavior.emitRealtime("review-queue.updated", ok(view([])));

    await within(reviews).findByText("Nothing to review");
    expect(within(reviews).queryByRole("group", { name: "Filter by agent status" })).toBeNull();
  });

  it("shows no filter when no agent is active", async () => {
    const slot = renderPanel("", () =>
      ok(view([queuePr({ thread: idle }), queuePr({ number: 2 })])),
    );

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    expect(within(reviews).queryByRole("group", { name: "Filter by agent status" })).toBeNull();
  });

  it("shows only the rows in the chosen state and keeps the total count", async () => {
    const slot = renderPanel("", agentQueue);

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    const runningFilter = within(reviews).getByRole("button", { name: "Running 2" });
    fireEvent.click(runningFilter);

    expect(runningFilter.getAttribute("aria-pressed")).toBe("true");
    expect(visibleCards(reviews)).toEqual(["acme/api#1", "acme/api#2"]);
    expect(
      within(reviews)
        .getAllByTestId("queue-group")
        .map((group) => group.textContent),
    ).toEqual(["acme/api"]);
    expect(within(reviews).getByTestId("queue-count").textContent).toBe("5");
  });

  it("shows every row again when the chosen state is pressed a second time", async () => {
    const slot = renderPanel("", agentQueue);

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    const needsYouFilter = within(reviews).getByRole("button", { name: "Needs you 1" });
    fireEvent.click(needsYouFilter);
    expect(visibleCards(reviews)).toEqual(["acme/web#3"]);

    fireEvent.click(needsYouFilter);
    expect(needsYouFilter.getAttribute("aria-pressed")).toBe("false");
    expect(visibleCards(reviews)).toHaveLength(5);
  });

  it("keeps the chosen filter and offers to clear it when its last agent stops", async () => {
    const slot = renderPanel("", agentQueue);

    const reviews = await slot.findByRole("region", { name: "Needs review" });
    fireEvent.click(within(reviews).getByRole("button", { name: "Needs you 1" }));
    await slot.behavior.emitRealtime(
      "review-queue.updated",
      ok(view([queuePr({ number: 1, thread: running }), queuePr({ number: 3, thread: idle })])),
    );

    await within(reviews).findByText("No pull requests match this filter");
    expect(within(reviews).getByRole("button", { name: "Needs you 0" })).toBeTruthy();
    fireEvent.click(within(reviews).getByRole("button", { name: "Show all" }));
    expect(visibleCards(reviews)).toEqual(["acme/api#1", "acme/api#3"]);
  });
});

const seenCalls = function seenCalls(slot: ReturnType<typeof renderPanel>) {
  return slot.inspection.rpcCalls
    .filter((call) => call.method === "markQueueSeen")
    .map((call) => call.input);
};

describe("marking PRs seen", () => {
  it("marks the shown needs-review PRs seen when the panel opens with unseen PRs", async () => {
    const slot = renderPanel("", () =>
      ok({
        ...view([queuePr(), queuePr({ number: 12, review: "reviewed" })]),
        hasUnseen: true,
      }),
    );

    await vi.waitFor(() =>
      expect(seenCalls(slot)).toEqual([{ prs: [{ number: 15, repo: "acme/api" }] }]),
    );
  });

  it("marks a PR seen that arrives while the panel is open", async () => {
    const slot = renderPanel("", () => ok({ ...view([queuePr()]), hasUnseen: true }));
    await vi.waitFor(() => expect(seenCalls(slot)).toHaveLength(1));

    await slot.behavior.emitRealtime(
      "review-queue.updated",
      ok({ ...view([queuePr(), queuePr({ number: 16 })]), hasUnseen: true }),
    );

    await vi.waitFor(() =>
      expect(seenCalls(slot).at(-1)).toEqual({
        prs: [
          { number: 15, repo: "acme/api" },
          { number: 16, repo: "acme/api" },
        ],
      }),
    );
  });

  it("writes nothing when every PR was seen", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    await findCard(slot, "Needs review", "acme/api#15");
    expect(seenCalls(slot)).toEqual([]);
  });
});

const hover = function hover(element: HTMLElement) {
  fireEvent.pointerMove(element, { pointerType: "mouse" });
};

const focusWithKeyboard = function focusWithKeyboard(element: HTMLElement) {
  fireEvent.keyDown(document, { key: "Tab" });
  act(() => element.focus());
};

describe("Row control tooltips", () => {
  it("shows Mark reviewed on hover over the check icon", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    hover(within(card).getByRole("button", { name: "Mark reviewed" }));

    const byRole3 = await slot.findByRole("tooltip");
    expect(byRole3.textContent).toBe("Mark reviewed");
  });

  it("shows Mark as needs review on hover over the undo icon", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ review: "reviewed" })])));

    const reviewed = await slot.findByRole("region", { name: "Reviewed" });
    fireEvent.click(within(reviewed).getByRole("button", { name: /Reviewed/u }));
    const card = within(reviewed).getByRole("listitem", { name: "acme/api#15" });
    hover(within(card).getByRole("button", { name: "Mark as needs review" }));

    const byRole4 = await slot.findByRole("tooltip");
    expect(byRole4.textContent).toBe("Mark as needs review");
  });

  it("shows Show overview on keyboard focus", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    focusWithKeyboard(within(card).getByRole("button", { name: "Show overview" }));

    const byRole5 = await slot.findByRole("tooltip");
    expect(byRole5.textContent).toBe("Show overview");
  });

  it("shows the CI state on hover over the CI icon", async () => {
    const slot = renderPanel("", () => ok(view([queuePr({ ci: "failed" })])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    hover(within(card).getByTestId("queue-ci"));

    const byRole6 = await slot.findByRole("tooltip");
    expect(byRole6.textContent).toBe("CI failed");
  });

  it.each([
    [/^Open thread/u, queuePr({ thread: reviewThread })],
    ["Start review", queuePr()],
  ])("shows no tooltip on %s", async (name, pr) => {
    const slot = renderPanel("", () => ok(view([pr])));

    const card = await findCard(slot, "Needs review", "acme/api#15");
    const button = within(card).getByRole("button", { name });
    hover(button);
    focusWithKeyboard(button);

    await (() => {
      const { promise: pendingPromise3, resolve, reject: fail3 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 400);
      } catch (error) {
        fail3(error);
      }
      return pendingPromise3;
    })();
    expect(slot.queryByRole("tooltip")).toBeNull();
  });
});

const composerInput = async function composerInput(slot: ReturnType<typeof renderPanel>) {
  const composer = await slot.findByTestId("bb-new-thread-composer");
  return within(composer).getByTestId("bb-new-thread-composer-input") as HTMLTextAreaElement;
};

describe("Review prompts", () => {
  const prompts = {
    defaultPrompt: "Default for #{number}",
    projects: [
      { id: "prj_api", name: "api", prompt: "/koen-review #{number}" },
      { id: "prj_web", name: "web", prompt: null },
    ],
  };

  it("opens the prompts page from the queue", async () => {
    const slot = renderPanel("", () => ok(view([queuePr()])));

    fireEvent.click(await slot.findByRole("button", { name: "Review prompts" }));

    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "prompts" },
      path: "pull-requests",
    });
  });

  it("shows which projects have their own prompt", async () => {
    const slot = renderPanel("prompts", () => ok(view([])), { listReviewPrompts: () => prompts });

    const list = await slot.findByRole("list", { name: "Projects" });
    expect(
      within(within(list).getByRole("listitem", { name: "api" })).getByText("Custom"),
    ).toBeTruthy();
    expect(
      within(within(list).getByRole("listitem", { name: "web" })).getByText("Default"),
    ).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Use default prompt for web" })).toBeNull();
  });

  it("puts a project back on the default prompt", async () => {
    const saveReviewPrompt = vi.fn(() => ({
      ...prompts,
      projects: prompts.projects.map((project) => ({ ...project, prompt: null })),
    }));
    const slot = renderPanel("prompts", () => ok(view([])), {
      listReviewPrompts: () => prompts,
      saveReviewPrompt,
    });

    fireEvent.click(await slot.findByRole("button", { name: "Use default prompt for api" }));

    await waitFor(() => expect(slot.getAllByText("Default")).toHaveLength(2));
    expect(saveReviewPrompt).toHaveBeenCalledWith({ projectId: "prj_api", prompt: null });
  });

  it("opens the editor for a project", async () => {
    const slot = renderPanel("prompts", () => ok(view([])), { listReviewPrompts: () => prompts });

    fireEvent.click(await slot.findByRole("button", { name: "Edit prompt for web" }));

    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "prompts/prj_web" },
      path: "pull-requests",
    });
  });

  it.each([
    ["prj_api", "/koen-review #{number}"],
    ["prj_web", "Default for #{number}"],
  ])("seeds the editor for %s with its prompt", async (projectId, expected) => {
    const slot = renderPanel(`prompts/${projectId}`, () => ok(view([])), {
      listReviewPrompts: () => prompts,
    });

    const input = await composerInput(slot);
    expect(input.value).toBe(expected);
    expect(slot.getByTestId("bb-new-thread-composer").dataset.defaultProjectId).toBe(projectId);
  });

  it("saves the composer text for the project and does not start a thread", async () => {
    const saveReviewPrompt = vi.fn(() => prompts);
    const slot = renderPanel("prompts/prj_web", () => ok(view([])), {
      listReviewPrompts: () => prompts,
      saveReviewPrompt,
    });
    fireEvent.change(await composerInput(slot), { target: { value: "/unslop {url}" } });

    fireEvent.click(slot.getByTestId("bb-new-thread-composer-submit"));

    expect(await submitOutcomes[0]).toBe("cleared");
    expect(saveReviewPrompt).toHaveBeenCalledWith({
      projectId: "prj_web",
      prompt: "/unslop {url}",
    });
    expect(slot.inspection.rpcCalls.some((call) => call.method === "startReview")).toBe(false);
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      options: { subPath: "prompts" },
      path: "pull-requests",
    });
  });

  it("keeps the draft and shows the error when the save fails", async () => {
    const slot = renderPanel("prompts/prj_web", () => ok(view([])), {
      listReviewPrompts: () => prompts,
      saveReviewPrompt: () => {
        throw new Error("kv full");
      },
    });

    fireEvent.click(await slot.findByTestId("bb-new-thread-composer-submit"));

    expect(await submitOutcomes[0]).toBe("kept");
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain("kv full");
  });

  it("asks for the project of the PR when Start review seeds the prompt", async () => {
    const getReviewPrompt = vi.fn(() => ({ prompt: "Seeded" }));
    const slot = renderPanel("review/acme/api/15", () => ok(view([queuePr()])), {
      getReviewPrompt,
    });

    const input = await composerInput(slot);
    expect(input.value).toBe("Seeded");
    expect(getReviewPrompt).toHaveBeenCalledWith(expect.objectContaining({ projectId: "prj_api" }));
  });
});
