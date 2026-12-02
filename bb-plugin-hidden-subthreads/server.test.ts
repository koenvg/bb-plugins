import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { HIDDEN_SUBTHREADS_TAG, type HiddenSubthreadsSnapshot } from "./contract";
import plugin from "./server";
import { makeServerThread } from "./test-fixtures";

describe("hidden-subthreads server", () => {
  it("lists hidden subthreads rolled up by visible parent through includeHidden SDK queries", async () => {
    const parent = makeServerThread({ id: "thr_parent01", status: "idle", visibility: "visible" });
    const hiddenChild = makeServerThread({
      id: "thr_child001",
      parentThreadId: parent.id,
      providerId: "codex",
      status: "active",
      title: "Hidden review",
      visibility: "hidden",
    });
    const visibleChild = makeServerThread({
      id: "thr_vis00001",
      parentThreadId: parent.id,
      status: "active",
      title: "Visible child",
      visibility: "visible",
    });

    const listMock = vi.fn(async () => [parent, hiddenChild, visibleChild]);
    const invalidateMock = vi.fn();
    let listHandler: (() => Promise<HiddenSubthreadsSnapshot>) | undefined;
    const listeners = new Map<string, (payload: unknown) => void>();

    const bb = {
      events: {
        on(event: string, handler: (payload: unknown) => void) {
          listeners.set(event, handler);
        },
      },
      rpc: {
        experimental_invalidate: invalidateMock,
        register(
          _contract: unknown,
          handlers: { listHiddenSubthreads: () => Promise<HiddenSubthreadsSnapshot> },
        ) {
          listHandler = handlers.listHiddenSubthreads;
        },
      },
      sdk: {
        threads: {
          list: listMock,
        },
      },
    } as unknown as BbPluginApi;

    plugin(bb);

    if (!listHandler) {
      throw new Error("Expected listHiddenSubthreads RPC handler");
    }

    const result = await listHandler();
    expect(listMock).toHaveBeenCalledWith({ archived: false, includeHidden: true });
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

    listeners.get("thread.active")?.({ thread: visibleChild });
    expect(invalidateMock).not.toHaveBeenCalled();

    listeners.get("thread.active")?.({ thread: hiddenChild });
    expect(invalidateMock).toHaveBeenCalledWith([HIDDEN_SUBTHREADS_TAG]);

    invalidateMock.mockClear();
    listeners.get("thread.archived")?.({ thread: parent });
    listeners.get("message.dispatched")?.({ entry: { id: "q1" } });
    expect(invalidateMock).toHaveBeenCalledTimes(2);
    expect(invalidateMock).toHaveBeenNthCalledWith(1, [HIDDEN_SUBTHREADS_TAG]);
    expect(invalidateMock).toHaveBeenNthCalledWith(2, [HIDDEN_SUBTHREADS_TAG]);
  });
});
