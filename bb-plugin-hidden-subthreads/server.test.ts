import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { HIDDEN_SUBTHREADS_TAG, rpcContract } from "./contract";
import type { HiddenSubthreadsSnapshot } from "./contract";
import type { ServerThread } from "./model";
import plugin from "./server";

const asServerThread = (overrides: Parameters<typeof makeThreadResponse>[0] = {}): ServerThread => {
  const base = makeThreadResponse(overrides);
  return {
    ...base,
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    environmentBranchName: null,
    environmentHostId: null,
    environmentHostLifecycle: null,
    environmentIsWorktree: null,
    environmentName: null,
    environmentPath: null,
    environmentProviderId: null,
    environmentStatus: null,
    environmentWorkspaceDisplayKind: "managed-worktree",
    hasPendingInteraction: false,
    pinSortKey: null,
    queuedWork: "none",
    statusChangedAt: base.updatedAt,
  };
};

describe("hidden-subthreads server", () => {
  it("paginates includeHidden thread queries, validates the RPC contract, and filters archived rows", async () => {
    const parent = asServerThread({
      id: "thr_parent01",
      projectId: "proj_1",
      status: "idle",
      visibility: "visible",
    });
    const filler = Array.from({ length: 99 }, (_, index) =>
      asServerThread({
        id: `thr_fill_${String(index).padStart(3, "0")}`,
        projectId: "proj_1",
        status: "idle",
        visibility: "visible",
      }),
    );
    const hiddenChildPageTwo = asServerThread({
      id: "thr_child001",
      parentThreadId: parent.id,
      projectId: "proj_1",
      providerId: "codex",
      status: "active",
      title: "Hidden review",
      visibility: "hidden",
    });
    const archivedHidden = asServerThread({
      archivedAt: 999,
      id: "thr_arch0001",
      parentThreadId: parent.id,
      projectId: "proj_1",
      status: "active",
      title: "Archived hidden",
      visibility: "hidden",
    });
    const allRows = [parent, ...filler, hiddenChildPageTwo, archivedHidden];

    const listCalls: {
      archived?: boolean;
      includeHidden?: boolean;
      limit?: number;
      offset?: number;
    }[] = [];

    const { bb, harness } = createFakePluginHost({
      pluginId: "hidden-subthreads",
      sdk: {
        threads: {
          list: (args) => {
            listCalls.push(args);
            const offset = args.offset ?? 0;
            const limit = args.limit ?? allRows.length;
            return Promise.resolve(allRows.slice(offset, offset + limit));
          },
        },
      },
    });
    plugin(bb);

    const result = (await harness.callRpc("listHiddenSubthreads", {})) as HiddenSubthreadsSnapshot;

    expect(listCalls).toEqual([
      { archived: false, includeHidden: true, limit: 100, offset: 0 },
      { archived: false, includeHidden: true, limit: 100, offset: 100 },
    ]);
    expect(result).toEqual({
      byParent: {
        thr_parent01: {
          cardTitle: "1 hidden subthread running · Hidden review",
          entries: [
            {
              displayTitle: "Hidden review",
              href: "/projects/proj_1/threads/thr_child001",
              id: "thr_child001",
              providerId: "codex",
              status: "active",
            },
          ],
          sidebarRowStatus: {
            icon: "Bot",
            label: "1 hidden subthread running",
            tone: "running",
          },
        },
      },
    });
    expect(rpcContract.listHiddenSubthreads.tags()).toEqual([HIDDEN_SUBTHREADS_TAG]);
    await expect(harness.callRpc("listHiddenSubthreads", { unexpected: true })).rejects.toThrow();
  });

  it("invalidates RPC tag for hidden thread lifecycle events and unconditional ancestor or queue events", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "hidden-subthreads",
      sdk: {
        threads: {
          list: () => Promise.resolve([]),
        },
      },
    });
    plugin(bb);

    const visibleThread = makeThreadResponse({ id: "thr_vis01", visibility: "visible" });
    const hiddenThread = makeThreadResponse({ id: "thr_hid01", visibility: "hidden" });
    const queueEntry = makeQueueEntry({ threadId: hiddenThread.id });

    await harness.emitThreadEvent("thread.created", { thread: visibleThread });
    await harness.emitThreadEvent("thread.active", { thread: visibleThread });
    await harness.emitThreadEvent("thread.idle", {
      lastAssistantText: null,
      thread: visibleThread,
    });
    await harness.emitThreadEvent("thread.failed", { error: "boom", thread: visibleThread });
    expect(harness.experimental_rpcInvalidations).toEqual([]);

    await harness.emitThreadEvent("thread.created", { thread: hiddenThread });
    await harness.emitThreadEvent("thread.active", { thread: hiddenThread });
    await harness.emitThreadEvent("thread.idle", {
      lastAssistantText: null,
      thread: hiddenThread,
    });
    await harness.emitThreadEvent("thread.failed", { error: "boom", thread: hiddenThread });
    await harness.emitThreadEvent("thread.archived", { thread: visibleThread });
    await harness.emitThreadEvent("thread.unarchived", { thread: visibleThread });
    await harness.emitThreadEvent("thread.deleted", { thread: visibleThread });
    await harness.emitThreadEvent("experimental_thread.parentChanged", {
      previousParentThreadId: null,
      thread: visibleThread,
    });
    await harness.emitThreadEvent("message.queued", { entry: queueEntry });
    await harness.emitThreadEvent("message.dispatched", { entry: queueEntry });
    await harness.emitThreadEvent("message.cancelled", { entry: queueEntry });

    expect(harness.experimental_rpcInvalidations).toEqual(
      Array.from({ length: 11 }, () => [HIDDEN_SUBTHREADS_TAG]),
    );
  });
});
