// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComponentProps } from "react";
import type { ActionResult, rpcContract } from "../contract";
import type { RunnableMergeAction } from "../core/merge-action";
import { forgetInsights } from "./pr-availability";

installTestPluginRuntime();
const { MergeActionButton } = await import("./merge-action-button");

afterEach(() => {
  cleanup();
  forgetInsights();
});

const pr = {
  additions: 1,
  author: "koenvg",
  baseRefName: "main",
  changedFiles: 1,
  deletions: 0,
  headOid: "abc123",
  headOwner: null,
  headRefName: "feature",
  isCrossRepository: false,
  number: 7,
  state: "open",
  title: "Add palette commands",
  url: "https://github.com/o/r/pull/7",
} as const;

type Props = ComponentProps<typeof MergeActionButton>;

const renderButton = function renderButton(
  action: RunnableMergeAction,
  props: Partial<Props> = {},
  runPrAction: () => ActionResult | Promise<ActionResult> = () => ({ kind: "ok" }),
) {
  return renderSlot<Props, typeof rpcContract>(
    { component: MergeActionButton },
    { action, pr, threadId: "thr_1", ...props },
    { rpc: { runPrAction } as never },
  );
};

const mergeCalls = function mergeCalls(slot: ReturnType<typeof renderButton>) {
  return slot.inspection.rpcCalls.filter((call) => call.method === "runPrAction");
};

describe("MergeActionButton", () => {
  it("opens confirmation on a click without sending a write", async () => {
    const slot = renderButton({ kind: "merge", method: "SQUASH" });
    fireEvent.click(await slot.findByRole("button", { name: "Squash and merge" }));
    const dialog = await slot.findByRole("alertdialog");
    expect(within(dialog).getByText("Merge pull request #7?")).toBeTruthy();
    expect(within(dialog).queryByText("No checks have run on this commit.")).toBeNull();
    expect(mergeCalls(slot)).toEqual([]);
  });

  it("warns in merge confirmation when no checks ran", async () => {
    const slot = renderButton({ kind: "merge", method: "SQUASH" }, { noChecks: true });
    fireEvent.click(await slot.findByRole("button", { name: "Squash and merge" }));
    const dialog = await slot.findByRole("alertdialog");
    expect(within(dialog).getByText("No checks have run on this commit.")).toBeTruthy();
    expect(mergeCalls(slot)).toEqual([]);
  });

  it("sends one enqueue on a click without a dialog", async () => {
    const slot = renderButton({ kind: "enqueue" });
    fireEvent.click(await slot.findByRole("button", { name: "Enqueue" }));
    await act(async () => {});
    expect(slot.queryByRole("alertdialog")).toBeNull();
    expect(mergeCalls(slot)).toEqual([
      expect.objectContaining({
        input: { action: "enqueue", expectedHeadOid: pr.headOid, threadId: "thr_1" },
      }),
    ]);
  });

  it("does nothing without a click", async () => {
    const slot = renderButton({ kind: "enqueue" });
    await slot.findByRole("button", { name: "Enqueue" });
    expect(mergeCalls(slot)).toEqual([]);
  });
});
