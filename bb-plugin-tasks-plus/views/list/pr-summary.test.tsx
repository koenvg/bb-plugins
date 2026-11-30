// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import { TaskRow } from "./row.js";
import type { TaskWorkStatus } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";

let compact = false;
beforeEach(() => {
  compact = false;
  window.matchMedia = (query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: compact && query === COMPACT_VIEWPORT_QUERY,
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  });
});
afterEach(cleanup);
const thread = (id: string) => ({
  archive: "archived" as const,
  execution: "failed" as const,
  presetName: "Worker",
  threadId: id,
  title: `Worker ${id}`,
});
const pr = (
  state: "open" | "draft" | "merged" | "closed" | "unknown",
  repo = "bb",
  threadIds = ["thr_a"],
) => ({
  details: "unavailable" as const,
  number: 42,
  state,
  threadIds,
  title: `Work on ${repo}`,
  updatedAt: "2026-10-02T00:00:00Z",
  url: `https://github.com/acme/${repo}/pull/42`,
});
const meta = function meta(
  items: TaskWorkStatus["pullRequests"]["items"],
  unavailableThreadIds: string[] = [],
): TaskWorkStatus {
  return {
    availability: "available",
    observedAt: "2026-10-02T00:00:00Z",
    pullRequests: {
      availability: unavailableThreadIds.length ? "partial" : "available",
      items,
      unavailableThreadIds,
    },
    threads: [thread("thr_a"), thread("thr_b")],
  };
};
const row = function row(status: TaskWorkStatus | undefined) {
  const onOpen = vi.fn();
  const slot = renderSlot(
    { component: TaskRow },
    {
      meta: status,
      onEdit: vi.fn(),
      onOpen,
      onOpenMenuChange: vi.fn(),
      openMenu: null,
      pending: false,
      project: undefined,
      projectLabels: [],
      showProject: false,
      task: makeTask({ key: "ABC-1", status: "in_review", title: "Work" }),
    },
  );
  return { onOpen, slot };
};

it("shows a direct accessible GitHub link for one shared PR and all associated threads in details without opening the task", async () => {
  const { slot, onOpen } = row(meta([pr("open", "bb", ["thr_a", "thr_b"])]));
  const link = slot.getByRole("link", {
    name: "Open GitHub PR acme/bb #42, Open",
  });
  expect(link.getAttribute("href")).toBe("https://github.com/acme/bb/pull/42");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.textContent).toContain("PR #42 · Open");
  expect(slot.queryByText(/Ready/u)).toBeNull();
  const trigger = slot.getByRole("button", { name: /PR details for ABC-1/u });
  fireEvent.click(trigger);
  const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
  expect(dialog.textContent).toContain("Details unavailable");
  expect(dialog.textContent).toContain("Work on bb");
  expect(slot.getByRole("link", { name: /Open thread Worker thr_a/u })).toBeTruthy();
  fireEvent.click(slot.getByRole("link", { name: /Open thread Worker thr_b/u }));
  expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_b" }]);
  expect(onOpen).not.toHaveBeenCalled();
});

it("bounds multiple lifecycle buckets but keeps open, draft and incomplete work visible ahead of merged outcomes", async () => {
  const { slot, onOpen } = row(
    meta(
      [pr("merged", "merged"), pr("closed", "closed"), pr("open"), pr("draft", "other")],
      ["thr_b"],
    ),
  );
  const trigger = slot.getByRole("button", { name: /PRs for ABC-1: 4 PRs/u });
  expect(trigger.textContent).toContain("1 Open");
  expect(trigger.textContent).toContain("1 Draft");
  expect(trigger.textContent).toContain("+2 more");
  expect(trigger.textContent).toContain("Details incomplete");
  fireEvent.click(trigger);
  const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
  for (const repo of ["bb", "other", "merged", "closed"]) {
    expect(
      slot.getByRole("link", {
        name: new RegExp(`Open GitHub PR acme/${repo} #42`, "u"),
      }),
    ).toBeTruthy();
  }
  for (const label of ["Open", "Draft", "Merged", "Closed"]) {
    expect(dialog.textContent).toContain(label);
  }
  expect(dialog.textContent).toContain("PR lookup unavailable");
  expect(dialog.textContent).toContain("thr_b");
  expect(onOpen).not.toHaveBeenCalled();
});

it("keeps lookup counts in the PR menu and accessible name, not the row suffix", async () => {
  const { slot } = row(meta([pr("merged")], ["thr_a", "thr_b"]));
  const trigger = slot.getByRole("button", {
    name: /PR details for ABC-1:.*2 lookups unavailable/u,
  });
  expect(trigger.textContent).toContain("Details incomplete");
  expect(trigger.textContent).not.toContain("2 lookups unavailable");
  expect(slot.getByRole("link", { name: /Open GitHub PR.*Merged/u })).toBeTruthy();
  fireEvent.click(trigger);
  const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
  expect(dialog.textContent).toContain("2 lookups unavailable");
  expect(dialog.textContent).toContain("Details unavailable");
});

it.each([false, true])(
  "supports pointer/touch drill-down, Escape and focus return in compact=%s",
  async (isCompact) => {
    compact = isCompact;
    const { slot, onOpen } = row(meta([pr("open"), pr("draft", "other")]));
    const trigger = slot.getByRole("button", { name: /PRs for ABC-1:/u });
    const keys: string[] = [];
    const listener = (e: KeyboardEvent) => keys.push(e.key);
    window.addEventListener("keydown", listener);
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(trigger, { key: " " });
    window.removeEventListener("keydown", listener);
    expect(keys).toEqual([]);
    fireEvent.click(trigger);
    const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
    const byRole = await slot.findByRole("link", { name: /Open GitHub PR acme\/other #42/u });
    byRole.focus();
    expect(document.activeElement?.getAttribute("href")).toContain("/other/pull/42");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(slot.getByRole("button", { name: "Open ABC-1: Work" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  },
);

it("distinguishes initial PR loading, authoritative absence, lookup unavailable, partial merged and unknown lifecycle", () =>
  Promise.try(() => {
    const initial = row(undefined);
    expect(initial.slot.getByText("PRs loading").getAttribute("aria-busy")).toBe("true");
    initial.slot.lifecycle.unmount();
    const absent = row(meta([]));
    expect(absent.slot.queryByText(/PR/u)).toBeNull();
    absent.slot.lifecycle.unmount();
    const unavailable = row({
      ...meta([]),
      pullRequests: {
        availability: "unavailable",
        items: [],
        unavailableThreadIds: ["thr_a", "thr_b"],
      },
    });
    expect(
      unavailable.slot.getByRole("button", {
        name: /PRs for ABC-1: PRs unavailable/u,
      }),
    ).toBeTruthy();
    unavailable.slot.lifecycle.unmount();
    const partial = row(meta([pr("merged")], ["thr_b"]));
    expect(partial.slot.getByRole("link", { name: /Open GitHub PR.*Merged/u })).toBeTruthy();
    expect(
      partial.slot.getByRole("button", { name: /PR details.*lookup unavailable/u }).textContent,
    ).toContain("Details incomplete");
    partial.slot.lifecycle.unmount();
    const unknown = row(meta([pr("unknown"), pr("merged", "other")]));
    expect(unknown.slot.getByRole("button", { name: /PRs for ABC-1/u }).textContent).toContain(
      "1 Lifecycle unavailable",
    );
  }));

const richPr = function richPr(
  state: "open" | "draft" | "merged" | "closed" = "open",
  repo = "bb",
  details: "available" | "incomplete" | "stale" | "unavailable" = "available",
) {
  return {
    ...pr(state, repo, ["thr_a", "thr_b"]),
    details,
    rich: {
      checks: {
        cancelled: 1,
        failed: 2,
        failedNames: ["unit", "lint"],
        passed: 3,
        running: 1,
        skipped: 1,
      },
      conditions: [
        "checks_failed",
        "checks_running",
        "review_required",
        "changes_requested",
        "conflicts",
        "future_rule",
      ],
      refreshedAt: new Date().toISOString(),
      reviewers: {
        approved: 1,
        changesRequested: 1,
        pending: 1,
        pendingNames: ["koen"],
      },
    },
  };
};

it.each([false, true])(
  "shows fresh simultaneous checks/review conditions, counts, observation time and associations in compact=%s without task navigation",
  async (isCompact) => {
    compact = isCompact;
    const { slot, onOpen } = row(meta([richPr()]));
    expect(slot.getByRole("link", { name: /Open GitHub PR.*Open/u }).textContent).toContain(
      "Conflicts",
    );
    fireEvent.click(slot.getByRole("button", { name: /PR details for ABC-1/u }));
    const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
    await waitFor(() => {
      for (const text of [
        "Checks failing",
        "Checks running",
        "Awaiting review",
        "Changes requested",
        "2 failed",
        "1 running",
        "1 pending",
        "1 approved",
        "unit",
        "koen",
        "Observed",
        "conflicts",
        "future_rule",
        "thr_a",
        "thr_b",
      ]) {
        expect(dialog.textContent).toContain(text);
      }
    });
    expect(slot.queryByText(/Ready to merge/u)).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  },
);

it("counts one primary bucket per distinct PR, keeps Draft and failures beside merged outcomes, and exposes rich incompleteness separately", async () => {
  const awaiting = richPr("open", "review");
  awaiting.rich.checks.failed = 0;
  awaiting.rich.reviewers.changesRequested = 0;
  awaiting.rich.checks.running = 0;
  awaiting.rich.conditions = ["review_required"];
  const { slot } = row(
    meta(
      [
        richPr("draft"),
        awaiting,
        richPr("merged", "merged"),
        { ...pr("open", "missing"), details: "unavailable" },
      ],
      ["thr_missing"],
    ),
  );
  const trigger = slot.getByRole("button", { name: /PRs for ABC-1: 4 PRs/u });
  expect(trigger.textContent).toContain("1 Draft, conflicts");
  expect(trigger.textContent).toContain("1 Awaiting review");
  expect(trigger.textContent).toContain("+2 more");
  expect(trigger.getAttribute("aria-label")).toContain("1 details unavailable");
  expect(trigger.getAttribute("aria-label")).toContain("1 lookup unavailable");
  expect(trigger.textContent).toContain("Details incomplete");
  fireEvent.click(trigger);
  const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
  expect(dialog.textContent).toContain("Merged");
  expect(dialog.textContent).toContain("Draft");
});

it.each(["stale", "unavailable"] as const)(
  "never turns retained %s counts into current actionable claims",
  async (details) => {
    const { slot } = row(meta([richPr("open", "bb", details)]));
    const link = slot.getByRole("link", { name: /Open GitHub PR.*Open/u });
    expect(link.textContent).not.toContain("Checks failing");
    const trigger = slot.getByRole("button", { name: /PR details for ABC-1/u });
    expect(trigger.textContent).toContain(
      details === "stale" ? "Details stale" : "Details unavailable",
    );
    fireEvent.click(trigger);
    const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
    expect(dialog.textContent).toContain("Last reported");
    expect(dialog.textContent).toContain("not current");
  },
);

it.each([false, true])(
  "keeps the highest problem textual with Ready/Merged/unknown overflow and queue secondary evidence in compact=%s",
  async (isCompact) => {
    compact = isCompact;
    const ready = richPr("open", "ready");
    ready.rich.conditions = [];
    Object.assign(ready.rich, { readiness: "ready" });
    Object.assign(ready.rich.checks, {
      cancelled: 0,
      failed: 0,
      failedNames: [],
      running: 0,
    });
    Object.assign(ready.rich.reviewers, {
      changesRequested: 0,
      pending: 0,
      pendingNames: [],
    });
    const blocked = richPr("open", "conflict");
    blocked.rich.conditions = [
      "conflicts",
      "checks_failed",
      "changes_requested",
      "blocked",
      "queue_failed",
      "checks_running",
      "review_required",
      "unresolved_threads",
      "behind",
    ];
    Object.assign(blocked.rich, {
      mergeObservations: ["unresolvedThreads: 2"],
      queue: {
        position: 2,
        reported: '{"position":2,"state":"failed","rule":"unknown"}',
        state: "failed",
      },
    });
    const { slot, onOpen } = row(
      meta([ready, richPr("merged", "merged"), blocked, pr("unknown", "unknown")], ["thr_missing"]),
    );
    const trigger = slot.getByRole("button", { name: /PRs for ABC-1: 4 PRs/u });
    expect(trigger.textContent).toContain("1 Conflicts");
    expect(trigger.textContent).toContain("1 Ready to merge");
    expect(trigger.textContent).toContain("+2 more");
    expect(trigger.getAttribute("aria-label")).toContain("1 details unavailable");
    expect(trigger.textContent).toContain("Details incomplete");
    expect(trigger.getAttribute("aria-label")).toContain("1 Merged");
    fireEvent.click(trigger);
    const dialog = await slot.findByRole("dialog", { name: "PRs for ABC-1" });
    await waitFor(() => {
      for (const text of [
        "Conflicts",
        "Other merge blockers",
        "Queue failed",
        "Unresolved comments",
        "Behind",
        "unresolvedThreads: 2",
        '"rule":"unknown"',
      ]) {
        expect(dialog.textContent).toContain(text);
      }
    });
    expect(onOpen).not.toHaveBeenCalled();
  },
);

it.each(["failed", "running", "cancelled", "review", "queue", "missing_counts"])(
  "does not trust a retained readiness hint over contradictory %s normalized evidence",
  (contradiction) => {
    const candidate = richPr();
    candidate.rich.conditions = [];
    Object.assign(candidate.rich, { readiness: "ready" });
    Object.assign(candidate.rich.checks, {
      cancelled: 0,
      failed: 0,
      failedNames: [],
      running: 0,
    });
    Object.assign(candidate.rich.reviewers, {
      changesRequested: 0,
      pending: 0,
      pendingNames: [],
    });
    if (["failed", "running", "cancelled"].includes(contradiction)) {
      Object.assign(candidate.rich.checks, { [contradiction]: 1 });
    }
    if (contradiction === "review") {
      candidate.rich.reviewers.pending = 1;
    }
    if (contradiction === "queue") {
      Object.assign(candidate.rich, {
        queue: { position: 1, reported: "queued", state: "queued" },
      });
    }
    if (contradiction === "missing_counts") {
      Object.assign(candidate.rich.checks, { failed: undefined });
    }
    const { slot } = row(meta([candidate]));
    expect(slot.getByRole("link", { name: /Open GitHub PR/u }).textContent).not.toContain(
      "Ready to merge",
    );
  },
);
