import { describe, expect, it } from "vitest";
import {
  classifyHiddenChild,
  extractParentSidebarRowStatuses,
  fromServerThread,
  resolveHiddenSubthreadsByParent,
} from "./model";
import { makeServerThread, makeThreadRecord } from "./test-fixtures";

describe("classifyHiddenChild", () => {
  it("classifies in-flight and error statuses for active hidden threads", () => {
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "active" }))).toBe(
      "active",
    );
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "starting" }))).toBe(
      "starting",
    );
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "stopping" }))).toBe(
      "stopping",
    );
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "pending" }))).toBe(
      "pending",
    );
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "error" }))).toBe(
      "error",
    );
    expect(
      classifyHiddenChild(
        makeThreadRecord({ isHidden: true, runtimeStatus: "provisioning", status: "idle" }),
      ),
    ).toBe("starting");
  });

  it("ignores visible, idle, and archived hidden threads", () => {
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: false, status: "active" }))).toBeNull();
    expect(classifyHiddenChild(makeThreadRecord({ isHidden: true, status: "idle" }))).toBeNull();
    expect(
      classifyHiddenChild(makeThreadRecord({ isArchived: true, isHidden: true, status: "active" })),
    ).toBeNull();
    expect(
      classifyHiddenChild(
        makeThreadRecord({
          isArchived: true,
          isHidden: true,
          runtimeStatus: "provisioning",
          status: "idle",
        }),
      ),
    ).toBeNull();
  });
});

describe("fromServerThread", () => {
  it("maps visibility, archive state, and runtime displayStatus from server thread DTOs", () => {
    const mapped = fromServerThread(
      makeServerThread({
        archivedAt: null,
        id: "thr_srv001",
        parentThreadId: "thr_parent01",
        projectId: "proj_9",
        runtime: { displayStatus: "provisioning" },
        status: "idle",
        title: null,
        titleFallback: "Fallback prompt",
        visibility: "hidden",
      }),
    );

    expect(mapped).toEqual({
      createdAt: 100,
      id: "thr_srv001",
      isArchived: false,
      isHidden: true,
      parentThreadId: "thr_parent01",
      projectId: "proj_9",
      providerId: "claude-code",
      runtimeStatus: "provisioning",
      status: "idle",
      title: null,
      titleFallback: "Fallback prompt",
    });
  });
});

describe("resolveHiddenSubthreadsByParent", () => {
  it("resolves nearest visible non-archived ancestor across nested hidden grandchildren and ignores cycles", () => {
    const visibleRoot = makeThreadRecord({ id: "thr_root0001", isHidden: false, status: "idle" });
    const hiddenMid = makeThreadRecord({
      id: "thr_mid00001",
      isHidden: true,
      parentThreadId: visibleRoot.id,
      status: "idle",
    });
    const archivedVisible = makeThreadRecord({
      id: "thr_arch0001",
      isArchived: true,
      isHidden: false,
      parentThreadId: visibleRoot.id,
      status: "idle",
    });
    const grandchildUnderHidden = makeThreadRecord({
      createdAt: 10,
      id: "thr_gc000001",
      isHidden: true,
      parentThreadId: hiddenMid.id,
      status: "active",
      title: "Grandchild via hidden",
    });
    const grandchildUnderArchived = makeThreadRecord({
      createdAt: 20,
      id: "thr_gc000002",
      isHidden: true,
      parentThreadId: archivedVisible.id,
      status: "starting",
      title: null,
      titleFallback: "Grandchild via archived",
    });
    const cycleA = makeThreadRecord({
      id: "thr_cycle00a",
      isHidden: true,
      parentThreadId: "thr_cycle00b",
      status: "active",
    });
    const cycleB = makeThreadRecord({
      id: "thr_cycle00b",
      isHidden: true,
      parentThreadId: "thr_cycle00a",
      status: "active",
    });
    const orphan = makeThreadRecord({
      id: "thr_orphan01",
      isHidden: true,
      parentThreadId: "thr_missing1",
      status: "active",
    });

    const byParent = resolveHiddenSubthreadsByParent([
      visibleRoot,
      hiddenMid,
      archivedVisible,
      grandchildUnderHidden,
      grandchildUnderArchived,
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
          displayTitle: "Grandchild via archived",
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
    const parent = makeThreadRecord({ id: "thr_parent01" });
    const byParent = resolveHiddenSubthreadsByParent([
      parent,
      makeThreadRecord({
        createdAt: 50,
        id: "thr_err00001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "error",
        title: "Lint pass",
      }),
      makeThreadRecord({
        createdAt: 40,
        id: "thr_pend0001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "pending",
        title: "Worker",
      }),
      makeThreadRecord({
        createdAt: 30,
        id: "thr_stop0001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "stopping",
        title: "Worker",
      }),
      makeThreadRecord({
        createdAt: 20,
        id: "thr_prov0001",
        isHidden: true,
        parentThreadId: parent.id,
        runtimeStatus: "provisioning",
        status: "idle",
        title: "Booting",
      }),
      makeThreadRecord({
        createdAt: 10,
        id: "thr_act0000b",
        isHidden: true,
        parentThreadId: parent.id,
        status: "active",
        title: "Active B",
      }),
      makeThreadRecord({
        createdAt: 10,
        id: "thr_act0000a",
        isHidden: true,
        parentThreadId: parent.id,
        status: "active",
        title: "Active A",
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

  it("formats cardTitle, sidebarRowStatus, and extractParentSidebarRowStatuses across single, mixed, and error-only rollups", () => {
    const parentSingle = makeThreadRecord({ id: "thr_single01" });
    const parentMixed = makeThreadRecord({ id: "thr_mixed001" });
    const parentErrorOne = makeThreadRecord({ id: "thr_errone01" });
    const parentErrorTwo = makeThreadRecord({ id: "thr_errtwo01" });

    const byParent = resolveHiddenSubthreadsByParent([
      parentSingle,
      makeThreadRecord({
        id: "thr_c1000001",
        isHidden: true,
        parentThreadId: parentSingle.id,
        status: "active",
        title: "Review diff",
      }),
      parentMixed,
      makeThreadRecord({
        id: "thr_c2000001",
        isHidden: true,
        parentThreadId: parentMixed.id,
        status: "active",
        title: "Run build",
      }),
      makeThreadRecord({
        id: "thr_c2000002",
        isHidden: true,
        parentThreadId: parentMixed.id,
        status: "error",
        title: "Run lint",
      }),
      parentErrorOne,
      makeThreadRecord({
        id: "thr_c3000001",
        isHidden: true,
        parentThreadId: parentErrorOne.id,
        status: "error",
        title: "Broken step",
      }),
      parentErrorTwo,
      makeThreadRecord({
        id: "thr_c4000001",
        isHidden: true,
        parentThreadId: parentErrorTwo.id,
        status: "error",
        title: null,
        titleFallback: null,
      }),
      makeThreadRecord({
        id: "thr_c4000002",
        isHidden: true,
        parentThreadId: parentErrorTwo.id,
        status: "error",
        title: "Broken B",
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

    expect([...extractParentSidebarRowStatuses(byParent).entries()]).toEqual([
      [parentSingle.id, { icon: "Bot", label: "1 hidden subthread running", tone: "running" }],
      [parentMixed.id, { icon: "Bot", label: "1 hidden subthread running", tone: "running" }],
    ]);
  });
});
