import { describe, expect, it } from "vitest";
import { classifyHiddenChild, resolveHiddenSubthreadsByParent } from "./model";
import type { RollupThread } from "./model";

const makeRollupThread = (overrides: Partial<RollupThread> = {}): RollupThread => {
  const status = overrides.status ?? "idle";
  return {
    createdAt: 100,
    id: "thr_thread0001",
    parentThreadId: null,
    projectId: "proj_1",
    providerId: "claude-code",
    runtime: { displayStatus: status, failure: null },
    status,
    title: "Thread title",
    titleFallback: null,
    visibility: "visible",
    ...overrides,
  };
};

describe("classifyHiddenChild", () => {
  it("classifies in-flight and error statuses for hidden threads", () => {
    expect(classifyHiddenChild(makeRollupThread({ status: "active", visibility: "hidden" }))).toBe(
      "active",
    );
    expect(
      classifyHiddenChild(makeRollupThread({ status: "starting", visibility: "hidden" })),
    ).toBe("starting");
    expect(
      classifyHiddenChild(makeRollupThread({ status: "stopping", visibility: "hidden" })),
    ).toBe("stopping");
    expect(classifyHiddenChild(makeRollupThread({ status: "pending", visibility: "hidden" }))).toBe(
      "pending",
    );
    expect(classifyHiddenChild(makeRollupThread({ status: "error", visibility: "hidden" }))).toBe(
      "error",
    );
    expect(
      classifyHiddenChild(
        makeRollupThread({
          runtime: { displayStatus: "provisioning", failure: null },
          status: "idle",
          visibility: "hidden",
        }),
      ),
    ).toBe("starting");
  });

  it("ignores visible and idle hidden threads", () => {
    expect(
      classifyHiddenChild(makeRollupThread({ status: "active", visibility: "visible" })),
    ).toBeNull();
    expect(
      classifyHiddenChild(makeRollupThread({ status: "idle", visibility: "hidden" })),
    ).toBeNull();
  });
});

describe("resolveHiddenSubthreadsByParent", () => {
  it("resolves nearest visible ancestor across nested hidden grandchildren and ignores cycles and orphans", () => {
    const visibleRoot = makeRollupThread({
      id: "thr_root0001",
      status: "idle",
      visibility: "visible",
    });
    const hiddenMid = makeRollupThread({
      id: "thr_mid00001",
      parentThreadId: visibleRoot.id,
      status: "idle",
      visibility: "hidden",
    });
    const grandchildUnderHidden = makeRollupThread({
      createdAt: 10,
      id: "thr_gc000001",
      parentThreadId: hiddenMid.id,
      status: "active",
      title: "Grandchild via hidden",
      visibility: "hidden",
    });
    const directChildWithFallback = makeRollupThread({
      createdAt: 20,
      id: "thr_gc000002",
      parentThreadId: visibleRoot.id,
      status: "starting",
      title: null,
      titleFallback: "Child from fallback",
      visibility: "hidden",
    });
    const cycleA = makeRollupThread({
      id: "thr_cycle00a",
      parentThreadId: "thr_cycle00b",
      status: "active",
      visibility: "hidden",
    });
    const cycleB = makeRollupThread({
      id: "thr_cycle00b",
      parentThreadId: "thr_cycle00a",
      status: "active",
      visibility: "hidden",
    });
    const orphan = makeRollupThread({
      id: "thr_orphan01",
      parentThreadId: "thr_missing1",
      status: "active",
      visibility: "hidden",
    });

    const byParent = resolveHiddenSubthreadsByParent([
      visibleRoot,
      hiddenMid,
      grandchildUnderHidden,
      directChildWithFallback,
      cycleA,
      cycleB,
      orphan,
    ]);

    expect(Object.keys(byParent)).toEqual(["thr_root0001"]);
    expect(byParent.thr_root0001).toEqual({
      cardTitle: "2 hidden subthreads running",
      entries: [
        {
          displayTitle: "Grandchild via hidden",
          href: "/projects/proj_1/threads/thr_gc000001",
          id: "thr_gc000001",
          providerId: "claude-code",
          status: "active",
        },
        {
          displayTitle: "Child from fallback",
          href: "/projects/proj_1/threads/thr_gc000002",
          id: "thr_gc000002",
          providerId: "claude-code",
          status: "starting",
        },
      ],
      sidebarRowStatus: {
        icon: "Bot",
        label: "2 hidden subthreads running",
        tone: "running",
      },
    });
  });

  it("sorts entries deterministically by status rank, createdAt, then id", () => {
    const parent = makeRollupThread({ id: "thr_parent01" });
    const byParent = resolveHiddenSubthreadsByParent([
      parent,
      makeRollupThread({
        createdAt: 50,
        id: "thr_err00001",
        parentThreadId: parent.id,
        status: "error",
        title: "Lint pass",
        visibility: "hidden",
      }),
      makeRollupThread({
        createdAt: 40,
        id: "thr_pend0001",
        parentThreadId: parent.id,
        status: "pending",
        title: "Worker",
        visibility: "hidden",
      }),
      makeRollupThread({
        createdAt: 30,
        id: "thr_stop0001",
        parentThreadId: parent.id,
        status: "stopping",
        title: "Worker",
        visibility: "hidden",
      }),
      makeRollupThread({
        createdAt: 20,
        id: "thr_prov0001",
        parentThreadId: parent.id,
        runtime: { displayStatus: "provisioning", failure: null },
        status: "idle",
        title: "Booting",
        visibility: "hidden",
      }),
      makeRollupThread({
        createdAt: 10,
        id: "thr_act0000b",
        parentThreadId: parent.id,
        status: "active",
        title: "Active B",
        visibility: "hidden",
      }),
      makeRollupThread({
        createdAt: 10,
        id: "thr_act0000a",
        parentThreadId: parent.id,
        status: "active",
        title: "Active A",
        visibility: "hidden",
      }),
    ]);

    const rollup = byParent[parent.id];
    expect(rollup?.entries.map((entry) => ({ id: entry.id, status: entry.status }))).toEqual([
      { id: "thr_act0000a", status: "active" },
      { id: "thr_act0000b", status: "active" },
      { id: "thr_prov0001", status: "starting" },
      { id: "thr_stop0001", status: "stopping" },
      { id: "thr_pend0001", status: "pending" },
      { id: "thr_err00001", status: "error" },
    ]);
    expect(rollup?.cardTitle).toBe("5 hidden subthreads running · 1 failed");
    expect(rollup?.sidebarRowStatus).toEqual({
      icon: "Bot",
      label: "5 hidden subthreads running",
      tone: "running",
    });
  });

  it("formats cardTitle and sidebarRowStatus across single, mixed, and error-only rollups", () => {
    const parentSingle = makeRollupThread({ id: "thr_single01" });
    const parentMixed = makeRollupThread({ id: "thr_mixed001" });
    const parentErrorOne = makeRollupThread({ id: "thr_errone01" });
    const parentErrorTwo = makeRollupThread({ id: "thr_errtwo01" });

    const byParent = resolveHiddenSubthreadsByParent([
      parentSingle,
      makeRollupThread({
        id: "thr_c1000001",
        parentThreadId: parentSingle.id,
        status: "active",
        title: "Review diff",
        visibility: "hidden",
      }),
      parentMixed,
      makeRollupThread({
        id: "thr_c2000001",
        parentThreadId: parentMixed.id,
        status: "active",
        title: "Run build",
        visibility: "hidden",
      }),
      makeRollupThread({
        id: "thr_c2000002",
        parentThreadId: parentMixed.id,
        status: "error",
        title: "Run lint",
        visibility: "hidden",
      }),
      parentErrorOne,
      makeRollupThread({
        id: "thr_c3000001",
        parentThreadId: parentErrorOne.id,
        status: "error",
        title: "Broken step",
        visibility: "hidden",
      }),
      parentErrorTwo,
      makeRollupThread({
        id: "thr_c4000001",
        parentThreadId: parentErrorTwo.id,
        status: "error",
        title: null,
        titleFallback: null,
        visibility: "hidden",
      }),
      makeRollupThread({
        id: "thr_c4000002",
        parentThreadId: parentErrorTwo.id,
        status: "error",
        title: "Broken B",
        visibility: "hidden",
      }),
    ]);

    expect(byParent[parentSingle.id]?.cardTitle).toBe("1 hidden subthread running · Review diff");
    expect(byParent[parentSingle.id]?.sidebarRowStatus).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    expect(byParent[parentMixed.id]?.cardTitle).toBe("1 hidden subthread running · 1 failed");
    expect(byParent[parentMixed.id]?.sidebarRowStatus).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    expect(byParent[parentErrorOne.id]?.cardTitle).toBe("1 hidden subthread failed");
    expect(byParent[parentErrorOne.id]?.sidebarRowStatus).toBeNull();

    expect(byParent[parentErrorTwo.id]?.cardTitle).toBe("2 hidden subthreads failed");
    expect(byParent[parentErrorTwo.id]?.entries[0]?.displayTitle).toBe("thr_c4000001");
    expect(byParent[parentErrorTwo.id]?.sidebarRowStatus).toBeNull();
  });
});
