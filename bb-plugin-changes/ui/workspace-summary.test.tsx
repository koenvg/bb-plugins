// @vitest-environment jsdom
import { fireEvent, cleanup, waitFor } from "@testing-library/react";
import type { ExperimentalThreadContextSegmentProps } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { requireFixtureValue } from "../require-fixture-value.test-support";

const app = await loadPluginApp(() => import("../app"));
const segment = requireFixtureValue(
  app.threadContextSegments.find(({ id }) => id === "workspace-changes"),
);
const useVisible = requireFixtureValue(segment.useVisible);
const Details = requireFixtureValue(segment.details);
const input = {
  environment: { id: "env_workspace" },
  projectId: "proj_1",
  threadId: "thr_workspace",
};
const clean = {
  deletions: 0,
  fileCount: 0,
  files: [],
  insertions: 0,
  lineStatsComplete: true,
  state: "clean",
};
const committed = {
  deletions: 7,
  fileCount: 1,
  files: [{ path: "src/committed.ts" }],
  insertions: 13,
  lineStatsComplete: true,
  mergeBaseBranch: "origin/release",
};

const WorkspaceFixture = () => {
  const [expanded, setExpanded] = useState(false);
  const props: ExperimentalThreadContextSegmentProps = {
    ...input,
    isExpanded: expanded,
    onToggle: () => setExpanded(!expanded),
    segments: [],
  };
  return useVisible(input) ? (
    <>
      <segment.summary {...props} />
      <Details {...props} />
    </>
  ) : null;
};

const renderSummary = (threadContextKind?: "banner" | "card") => {
  let workspace = {
    mergeBase: committed,
    workingTree: { ...clean, files: [] as { path: string }[] },
  };
  const openTab = vi.fn(() => false);
  const status = vi.fn(() => ({ env_workspace: { outcome: "available", workspace } }));
  const slot = renderSlot(
    { component: WorkspaceFixture },
    {},
    { experimental_panel: { openTab }, rpc: { status }, threadContextKind },
  );
  return {
    ...slot,
    openTab,
    setWorkingTree: async (workingTree: typeof workspace.workingTree) => {
      workspace = { ...workspace, workingTree };
      await slot.behavior.experimental_invalidateRpc(["status:env_workspace"], "bb--git");
    },
    status,
  };
};

afterEach(cleanup);

it("uses the workspace key and refreshes the tally and file list when git invalidates it", async () => {
  const slot = renderSummary();
  await slot.findByRole("button", {
    name: "Committed: 1 file, 13 lines added, 7 lines deleted. Open Changes",
  });
  expect(slot.status).toHaveBeenCalledWith({ keys: ["env_workspace"] });
  fireEvent.click(slot.getByRole("button", { name: "Expand changed files" }));
  await slot.findByRole("button", { name: "src/committed.ts" });
  expect(slot.openTab).not.toHaveBeenCalled();

  await slot.setWorkingTree({
    deletions: 2,
    fileCount: 1,
    files: [{ path: "src/working.ts" }],
    insertions: 3,
    lineStatsComplete: true,
    state: "dirty_and_committed_unmerged",
  });
  await slot.findByRole("button", {
    name: "Uncommitted: 1 file, 3 lines added, 2 lines deleted. Open Changes",
  });
  await slot.findByRole("button", { name: "src/working.ts" });
  expect(slot.queryByRole("button", { name: "src/committed.ts" })).toBeNull();
});

it("only attempts to open Changes from the summary and file links, even when the host declines", async () => {
  const slot = renderSummary();
  fireEvent.click(await slot.findByRole("button", { name: /Committed:.*Open Changes/u }));
  expect(slot.queryByRole("button", { name: "src/committed.ts" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Expand changed files" }));
  fireEvent.click(await slot.findByRole("button", { name: "src/committed.ts" }));
  expect(slot.openTab.mock.calls).toEqual([
    [{ tab: { availability: "action", context: { kind: "thread" }, id: "changes" } }],
    [{ tab: { availability: "action", context: { kind: "thread" }, id: "changes" } }],
  ]);
  fireEvent.click(slot.getByRole("button", { name: "Collapse changed files" }));
  await waitFor(() => expect(slot.queryByRole("button", { name: "src/committed.ts" })).toBeNull());
});

it("keeps workspace changes visible above the composer in wide card-mode panes", async () => {
  const slot = renderSummary("card");
  await slot.findByRole("button", {
    name: "Committed: 1 file, 13 lines added, 7 lines deleted. Open Changes",
  });
});
