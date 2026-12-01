// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ReviewQueueResult, rpcContract } from "../contract";
import { ok, panelRpc, queuePr, reviewThread, view } from "../test/review-queue-fixtures";
import type { QueueHandler } from "../test/review-queue-fixtures";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const app = await loadPluginApp(() => import("../app"));
const panel = requireFixtureValue(
  app.navPanels.find((registration) => registration.id === "pull-requests"),
);
const Badge = () => {
  const badge = panel.experimental_useBadge?.();
  return <output data-testid="badge">{JSON.stringify(badge)}</output>;
};
afterEach(cleanup);

const renderBadge = function renderBadge(getReviewQueue: QueueHandler) {
  return renderSlot<object, typeof rpcContract>(
    { component: Badge },
    {},
    { rpc: panelRpc(getReviewQueue) },
  );
};

describe("Pull Requests sidebar badge", () => {
  const returnedThread = { ...reviewThread, returned: "finished", status: "idle" } as const;

  it("shows nothing while loading and when nothing waits", async () => {
    let result: ReviewQueueResult = { kind: "loading" };
    const slot = renderBadge(() => result);
    await vi.waitFor(() => expect(slot.inspection.rpcCalls).toHaveLength(1));
    expect(slot.getByTestId("badge").textContent).toBe("null");
    result = ok(view([]));
    await slot.behavior.emitRealtime("review-queue.updated", result);
    expect(slot.getByTestId("badge").textContent).toBe("null");
  });

  it("shows the neutral needs-review count", async () => {
    const slot = renderBadge(() =>
      ok(view([queuePr(), queuePr({ number: 16 }), queuePr({ review: "reviewed" })])),
    );
    await vi.waitFor(() =>
      expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual({
        label: "2 pull requests need review",
        text: "2",
        tone: "neutral",
      }),
    );
  });

  it("marks the count when a PR is unseen", async () => {
    const slot = renderBadge(() => ok({ ...view([queuePr()]), hasUnseen: true }));
    await vi.waitFor(() =>
      expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual({
        label: "1 pull requests need review. New pull requests",
        text: "1",
        tone: "warning",
      }),
    );
  });

  it("requests a warning dot when a review agent came back without a count", async () => {
    const slot = renderBadge(() =>
      ok({ ...view([queuePr({ review: "reviewed", thread: returnedThread })]), hasReturned: true }),
    );
    await vi.waitFor(() =>
      expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual({
        label: "Review agent came back",
        tone: "warning",
      }),
    );
  });

  it("follows queue updates and keeps the last good state on errors", async () => {
    const slot = renderBadge(() => ok(view([queuePr()])));
    await vi.waitFor(() =>
      expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual({
        label: "1 pull requests need review",
        text: "1",
        tone: "neutral",
      }),
    );
    const next = ok({ ...view([queuePr(), queuePr({ number: 16 })]), hasUnseen: true });
    await slot.behavior.emitRealtime("review-queue.updated", next);
    const expected = {
      label: "2 pull requests need review. New pull requests",
      text: "2",
      tone: "warning",
    };
    expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual(expected);
    await slot.behavior.emitRealtime("review-queue.updated", {
      kind: "error",
      lastGood: next,
      message: "gh not logged in",
    });
    expect(JSON.parse(slot.getByTestId("badge").textContent)).toEqual(expected);
  });
});
