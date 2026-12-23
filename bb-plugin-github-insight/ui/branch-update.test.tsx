// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import type { ActionResult, InsightResult, LocalCommitsAhead, rpcContract } from "../contract";
import type { PrInsight } from "../core/overview";
import { forgetInsights } from "./pr-availability";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { prSummarySlot } from "../test/pr-summary.test-support";

type Methods = Pick<
  typeof rpcContract,
  "getInsight" | "refresh" | "runPrAction" | "localCommitsAhead" | "getTimeline"
>;
const app = await loadPluginApp(() => import("../app"));
const tab = requireFixtureValue(app.threadPanelActions.find((action) => action.id === "pr"));
const banner = prSummarySlot(app);

const HEAD = "head-a";
const behind: PrInsight = {
  autoMergeAction: { kind: "none" },
  blockers: [{ code: "behind", text: "Branch out of date" }],
  canUpdateBranch: true,
  checks: [],
  mergeAction: { kind: "none" },
  mergeQueue: null,
  pr: {
    additions: 1,
    author: "koenvg",
    baseRefName: "main",
    changedFiles: 1,
    deletions: 0,
    headOid: HEAD,
    headOwner: null,
    headRefName: "feature",
    isCrossRepository: false,
    number: 42,
    state: "open",
    title: "Behind branch",
    url: "https://github.com/o/r/pull/42",
  },
  reviewers: [],
};

const ok = function ok(insight: PrInsight): InsightResult {
  return { error: null, insight, kind: "ok", refreshedAt: Date.now() };
};

const renderTab = function renderTab({
  insight = behind,
  runPrAction = (): Promise<ActionResult> => Promise.try(() => ({ kind: "ok" })),
  localCommits = { count: 0, kind: "count" } as LocalCommitsAhead,
}: {
  insight?: PrInsight;
  runPrAction?: (input: {
    action: string;
    expectedHeadOid: string;
  }) => ActionResult | Promise<ActionResult>;
  localCommits?: LocalCommitsAhead;
} = {}) {
  const run = vi.fn(runPrAction);
  const localCommitsAhead = vi.fn(() => Promise.try(() => localCommits));
  const slot = renderSlot<ExperimentalThreadActionTabProps, Methods>(
    tab,
    { environment: null, params: null, threadId: "thr_update" },
    {
      rpc: {
        getInsight: () => Promise.try(() => ok(insight)),
        getTimeline: () => ({ kind: "no_pr" as const }),
        localCommitsAhead,
        refresh: () => Promise.try(() => ok(insight)),
        runPrAction: run,
      },
    },
  );
  return { localCommitsAhead, run, view: within(slot.container) };
};

const openMenu = async function openMenu(view: ReturnType<typeof within>) {
  fireEvent.click(await view.findByRole("button", { name: "More update options" }));
};

afterEach(() => {
  cleanup();
  forgetInsights();
});

describe("Update branch", () => {
  it("shows for a branch that is behind", async () => {
    const { view } = renderTab();

    expect(await view.findByRole("button", { name: "Update branch" })).toBeTruthy();
  });

  it("does not show for a branch that cannot update", async () => {
    const { view } = renderTab({ insight: { ...behind, canUpdateBranch: false } });
    await view.findByText("#42");

    expect(view.queryByRole("button", { name: "Update branch" })).toBeNull();
  });

  it("updates with a merge at once, without a dialog", async () => {
    const { view, run } = renderTab();

    fireEvent.click(await view.findByRole("button", { name: "Update branch" }));

    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0][0]).toMatchObject({ action: "update-merge", expectedHeadOid: HEAD });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("checks local commits when the menu opens", async () => {
    const { view, localCommitsAhead } = renderTab();

    await openMenu(view);

    await waitFor(() => expect(localCommitsAhead).toHaveBeenCalledTimes(1));
  });

  it("rebases after the user confirms", async () => {
    const { view, run } = renderTab();
    await openMenu(view);

    fireEvent.click(await view.findByRole("button", { name: "Update with rebase…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("#42");
    expect(dialog.textContent).toContain("local branch will no longer match");
    fireEvent.click(within(dialog).getByRole("button", { name: "Update with rebase" }));

    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0][0]).toMatchObject({ action: "update-rebase", expectedHeadOid: HEAD });
  });

  it("does not rebase when the user cancels", async () => {
    const { view, run } = renderTab();
    await openMenu(view);

    fireEvent.click(await view.findByRole("button", { name: "Update with rebase…" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
    );

    await act(async () => {});
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("blocks the rebase while the worktree has unpushed commits", async () => {
    const { view } = renderTab({ localCommits: { count: 2, kind: "count" } });
    await openMenu(view);

    expect(await view.findByText("2 unpushed commits. Push first.")).toBeTruthy();
    expect(
      (view.getByRole("button", { name: "Update with rebase…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (view.getByRole("button", { name: "Update branch" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows the newest local commit check when an older one answers late", async () => {
    const answers: ((result: LocalCommitsAhead) => void)[] = [];
    const { view, localCommitsAhead } = renderTab();
    localCommitsAhead.mockImplementation(() => {
      const {
        promise: pendingPromise,
        resolve,
        reject: fail,
      } = Promise.withResolvers<LocalCommitsAhead>();
      try {
        answers.push(resolve);
      } catch (error) {
        fail(error);
      }
      return pendingPromise;
    });
    const toggle = await view.findByRole("button", { name: "More update options" });

    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await act(() => Promise.try(() => answers[1]({ count: 0, kind: "count" })));
    await act(() => Promise.try(() => answers[0]({ count: 3, kind: "count" })));

    expect(view.queryByText("3 unpushed commits. Push first.")).toBeNull();
    expect(
      (view.getByRole("button", { name: "Update with rebase…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("blocks the rebase when the check cannot run", async () => {
    const { view } = renderTab({ localCommits: { kind: "unknown" } });
    await openMenu(view);

    expect(await view.findByText("Cannot check local commits")).toBeTruthy();
    expect(
      (view.getByRole("button", { name: "Update with rebase…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows Updating… and sends one update for a double click", async () => {
    let finish!: (result: ActionResult) => void;
    const { view, run } = renderTab({
      runPrAction: () => {
        const { promise: pendingPromise2, resolve } =
          Promise.withResolvers<Parameters<NonNullable<typeof finish>>[0]>();
        finish = resolve;
        return pendingPromise2;
      },
    });
    const button = await view.findByRole("button", { name: "Update branch" });

    fireEvent.click(button);
    fireEvent.click(button);

    const busy = await view.findByRole("button", { name: "Updating…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    await act(() => Promise.try(() => finish({ kind: "ok" })));
  });

  it("shows the GitHub error and enables the button again", async () => {
    const { view } = renderTab({
      runPrAction: () => ({ kind: "error", message: "Head branch was modified" }),
    });

    fireEvent.click(await view.findByRole("button", { name: "Update branch" }));

    const byRole = await view.findByRole("alert");
    expect(byRole.textContent).toContain("Head branch was modified");
    expect(
      (view.getByRole("button", { name: "Update branch" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("reminds the user to pull after an update, until dismissed", async () => {
    const { view } = renderTab();

    fireEvent.click(await view.findByRole("button", { name: "Update branch" }));

    expect(await view.findByText("Branch updated on GitHub. Pull before you push.")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    expect(view.queryByText("Branch updated on GitHub. Pull before you push.")).toBeNull();
  });

  it("is not offered in the composer banner", async () => {
    const slot = renderSlot<object, Methods>(
      banner,
      {},
      {
        composer: {
          scope: {
            environmentId: null,
            kind: "thread",
            projectId: "proj_1",
            threadId: "thr_update",
          },
        },
        rpc: {
          getInsight: () => Promise.try(() => ok(behind)),
          getTimeline: () => ({ kind: "no_pr" }),
          localCommitsAhead: () => Promise.try(() => ({ kind: "unknown" })),
          refresh: () => Promise.try(() => ok(behind)),
          runPrAction: () => Promise.try(() => ({ kind: "ok" })),
        },
      },
    );

    await within(slot.container).findByText("Branch out of date");
    expect(within(slot.container).queryByRole("button", { name: /update/iu })).toBeNull();
  });
});
