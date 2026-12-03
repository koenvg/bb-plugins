// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { InsightResult, rpcContract } from "../contract";
import type { PrInsight } from "../core/overview";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import { forgetInsights } from "./pr-availability";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";
import { prSummarySlot } from "../test/pr-summary.test-support";

type ReadMethods = Pick<typeof rpcContract, "getInsight" | "refresh">;

const app = await loadPluginApp(() => import("../app"));
const banner = prSummarySlot(app);
const tab = requireFixtureValue(app.threadPanelActions.find((t) => t.id === "pr"));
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
    headOid: "a",
    headOwner: null,
    headRefName: "feature",
    isCrossRepository: false,
    number: 1,
    state: "draft",
    title: "Thread A",
    url: "https://github.com/o/r/pull/1",
  },
  reviewers: [],
};
const refreshedAt = Date.parse("2026-10-05T09:00:00Z");
const ok = (insight = base, error: string | null = null): InsightResult => ({
  error,
  insight,
  kind: "ok",
  refreshedAt,
});
const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};
const fixture = function fixture(initial: InsightResult = ok()) {
  let current = initial;
  const read = vi.fn((_input: { threadId: string }): Promise<InsightResult> =>
    Promise.try(() => current),
  );
  const refresh = vi.fn((): Promise<InsightResult> => Promise.try(() => current));
  const options = {
    composer: { scope: { kind: "thread" as const, threadId: "a" } },
    rpc: { getInsight: read, getTimeline: () => ({ kind: "no_pr" as const }), refresh },
  };
  const chat = renderSlot<object, ReadMethods>(banner, {}, options);
  const panel = renderSlot<ExperimentalThreadActionTabProps, ReadMethods>(
    tab,
    { environment: null, params: null, threadId: "a" },
    options,
  );
  const views = [within(chat.container), within(panel.container)];
  const reload = async () => {
    await chat.behavior.emitRealtime("insight.updated", { threadIds: ["a"] });
    await panel.behavior.emitRealtime("insight.updated", { threadIds: ["a"] });
  };
  return {
    chat,
    panel,
    read,
    refresh,
    reload,
    set: (result: InsightResult) => {
      current = result;
    },
    views,
  };
};
afterEach(() => {
  cleanup();
  forgetInsights();
});

describe("PR insight availability in both views", () => {
  it("shows when the shown data was read", async () => {
    vi.useFakeTimers({ now: refreshedAt + 3 * 3_600_000, toFake: ["Date"] });
    const panel = renderSlot(
      tab,
      { environment: null, params: null, threadId: "a" },
      { rpc: { getInsight: () => Promise.try(() => ok()) } },
    );

    await within(panel.container).findByText("Thread A");

    expect(panel.container.textContent).toContain("Updated 3 hours ago");
    vi.useRealTimers();
  });

  it("shows that it is updating while a background load runs", async () => {
    const first = renderSlot(
      tab,
      { environment: null, params: null, threadId: "a" },
      { rpc: { getInsight: () => Promise.try(() => ok()) } },
    );
    await within(first.container).findByText("Thread A");
    expect(within(first.container).queryByRole("status", { name: "Updating" })).toBeNull();
    cleanup();

    const again = renderSlot(
      tab,
      { environment: null, params: null, threadId: "a" },
      { rpc: { getInsight: () => Promise.withResolvers<InsightResult>().promise } },
    );

    expect(await within(again.container).findByRole("status", { name: "Updating" })).toBeTruthy();
  });

  it("shows the last PR at once when the user returns to a thread", async () => {
    const options = {
      composer: { scope: { kind: "thread" as const, threadId: "a" } },
      rpc: { getInsight: () => Promise.try(() => ok()) },
    };
    const first = renderSlot(tab, { environment: null, params: null, threadId: "a" }, options);
    await within(first.container).findByText("Thread A");
    cleanup();

    const again = renderSlot(
      tab,
      { environment: null, params: null, threadId: "a" },
      { ...options, rpc: { getInsight: () => Promise.withResolvers<InsightResult>().promise } },
    );

    expect(within(again.container).getByText("Thread A")).toBeTruthy();
    expect(within(again.container).queryByText("Loading pull request…")).toBeNull();
  });

  it("shows first-load progress and hides the banner only after confirmed no-PR", async () => {
    const pending = deferred<InsightResult>();
    const options = {
      composer: { scope: { kind: "thread" as const, threadId: "loading" } },
      rpc: { getInsight: () => pending.promise },
    };
    const chat = renderSlot(banner, {}, options);
    const panel = renderSlot(
      tab,
      { environment: null, params: null, threadId: "loading" },
      options,
    );
    for (const slot of [chat, panel]) {
      expect(within(slot.container).getByRole("status").textContent).toBe("Loading pull request…");
    }
    await act(() => Promise.try(() => pending.resolve({ kind: "no_pr" })));
    expect(chat.container.textContent).toBe("");
    expect(within(panel.container).getByText("No pull request for this thread")).toBeTruthy();
  });

  it("shows a first-read failure and recovers through Retry without opening the panel", async () => {
    const f = fixture({ kind: "error", message: "gh not logged in" });
    await Array.fromAsync(f.views, async (view) => {
      const byRole = await view.findByRole("alert");
      expect(byRole.textContent).toContain("gh not logged in");
      expect(view.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(view.queryByText("Draft")).toBeNull();
    });
    f.set(ok());
    for (const view of f.views) {
      fireEvent.click(view.getByRole("button", { name: "Retry" }));
    }
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("Draft");
    });
    expect(f.chat.inspection.navigateCalls).toEqual([]);
    expect(f.panel.inspection.navigateCalls).toEqual([]);
  });

  it.each(["draft", "open"] as const)(
    "retains a good %s after transport failures and clears the error after recovery",
    async (state) => {
      const data = ok({ ...base, pr: { ...base.pr, state } });
      const f = fixture(data);
      const label = state === "draft" ? "Draft" : "Open";
      await Array.fromAsync(f.views, async (view) => {
        await view.findByText(label);
      });
      f.read.mockRejectedValue(new Error("transport failed"));
      await f.reload();
      for (const view of f.views) {
        expect(view.getByText(label)).toBeTruthy();
        expect(view.getByRole("alert").textContent).toContain("transport failed");
      }
      for (const slot of [f.chat, f.panel]) {
        expect(slot.container.querySelector("time")?.getAttribute("datetime")).toBe(
          new Date(refreshedAt).toISOString(),
        );
      }
      f.refresh.mockResolvedValue(data);
      for (const view of f.views) {
        fireEvent.click(view.getByRole("button", { name: "Retry" }));
      }
      await act(async () => {});
      for (const view of f.views) {
        expect(view.getByText(label)).toBeTruthy();
        expect(view.queryByRole("alert")).toBeNull();
      }
    },
  );

  it("keeps a server-cached draft with refresh error and last good time", async () => {
    const f = fixture(ok(base, "rate limited"));
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("Draft");
      expect(view.getByRole("alert").textContent).toContain("rate limited");
    });
    for (const slot of [f.chat, f.panel]) {
      expect(slot.container.querySelector("time")?.getAttribute("datetime")).toBe(
        new Date(refreshedAt).toISOString(),
      );
    }
  });

  it("keeps status and details during refresh with progress in each view", async () => {
    const data = ok(
      { ...base, blockers: [{ code: "checks_failed", text: "1 check failed" }] },
      "previous failure",
    );
    const f = fixture(data);
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("Draft");
    });
    const pending = deferred<InsightResult>();
    f.refresh.mockImplementation(() => pending.promise);
    for (const view of f.views) {
      fireEvent.click(view.getByRole("button", { name: "Retry" }));
    }
    for (const view of f.views) {
      expect(view.getByText("Draft")).toBeTruthy();
      expect(view.getByText("1 check failed")).toBeTruthy();
      expect(view.getByRole("button", { name: "Retry" })).toHaveProperty("disabled", true);
    }
    expect(within(f.chat.container).getByText("Refreshing…")).toBeTruthy();
    expect(within(f.panel.container).getByRole("button", { name: "Refreshing…" })).toBeTruthy();
    await act(() => Promise.try(() => pending.resolve(ok(base))));
  });

  it("forgets retained data after a confirmed no-PR result", async () => {
    const f = fixture();
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("Draft");
    });
    f.set({ kind: "no_pr" });
    await f.reload();
    expect(f.chat.container.textContent).toBe("");
    f.read.mockRejectedValue(new Error("new failure"));
    await f.reload();
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("new failure");
      expect(view.queryByText("Draft")).toBeNull();
    });
  });

  it("converges across lifecycle and queue transitions without new polling or fetch paths", async () => {
    const f = fixture();
    await Array.fromAsync(f.views, async (view) => {
      await view.findByText("Draft");
    });
    const updates: [PrInsight, string][] = [
      [{ ...base, pr: { ...base.pr, state: "open" } }, "Open"],
      [
        {
          ...base,
          mergeQueue: { position: 2, state: "queued" },
          pr: { ...base.pr, state: "open" },
        },
        "In merge queue (#2)",
      ],
      [
        {
          ...base,
          mergeQueue: { position: 2, state: "awaiting_checks" },
          pr: { ...base.pr, state: "open" },
        },
        "Merge queue checks running (#2)",
      ],
      [
        {
          ...base,
          mergeQueue: { position: 2, state: "merging" },
          pr: { ...base.pr, state: "open" },
        },
        "Merging",
      ],
      [
        {
          ...base,
          mergeQueue: { position: 2, state: "failed" },
          pr: { ...base.pr, state: "open" },
        },
        "Merge queue failed",
      ],
      [{ ...base, pr: { ...base.pr, state: "closed" } }, "Closed"],
      [{ ...base, pr: { ...base.pr, state: "merged" } }, "Pull request merged"],
    ];
    await Array.fromAsync(updates, async ([insight, text]) => {
      f.set(ok(insight));
      await f.reload();
      for (const view of f.views) {
        expect(view.getByText(text)).toBeTruthy();
        expect(view.queryByText("Draft")).toBeNull();
      }
    });
    expect(f.read).toHaveBeenCalledTimes(2 + updates.length * 2);
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("keeps the composer PR banner visible in wide card-mode panes", async () => {
    const slot = renderSlot<object, ReadMethods>(
      banner,
      {},
      {
        composer: { scope: { kind: "thread", threadId: "a" } },
        rpc: { getInsight: () => Promise.try(() => ok()), refresh: () => Promise.try(() => ok()) },
        threadContextKind: "card",
      },
    );

    await within(slot.container).findByText("Draft");
  });

  it("does not show retained A data or its late read after navigating to B", async () => {
    const f = fixture();
    await within(f.chat.container).findByText("Draft");
    const pending = deferred<InsightResult>();
    f.read.mockImplementation(({ threadId }) =>
      threadId === "a" ? pending.promise : Promise.reject(new Error("B read failed")),
    );
    await f.chat.behavior.emitRealtime("insight.updated", { threadIds: ["a"] });
    await f.chat.behavior.setComposerScope({ kind: "thread", threadId: "b" });
    const view = within(f.chat.container);
    await view.findByText("B read failed");
    await act(() => Promise.try(() => pending.resolve(ok())));
    expect(view.queryByText("Draft")).toBeNull();
    expect(view.getByText("B read failed")).toBeTruthy();
    expect(f.chat.container.querySelector("time")).toBeNull();
  });
});
