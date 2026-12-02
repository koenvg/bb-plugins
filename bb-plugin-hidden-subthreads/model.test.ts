import { describe, expect, it } from "vitest";
import {
  classifyHiddenChild,
  resolveHiddenSubthreadsByParent,
  resolveParentSidebarRowStatuses,
} from "./model";
import { makeThread } from "./test-fixtures";

describe("classifyHiddenChild", () => {
  it("classifies in-flight and error statuses for active hidden threads", () => {
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "active" }))).toBe("active");
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "starting" }))).toBe(
      "starting",
    );
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "stopping" }))).toBe(
      "stopping",
    );
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "pending" }))).toBe("pending");
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "error" }))).toBe("error");
    expect(
      classifyHiddenChild(
        makeThread({ isHidden: true, runtimeStatus: "provisioning", status: "idle" }),
      ),
    ).toBe("starting");
  });

  it("ignores visible, idle, and archived hidden threads", () => {
    expect(classifyHiddenChild(makeThread({ isHidden: false, status: "active" }))).toBeNull();
    expect(classifyHiddenChild(makeThread({ isHidden: true, status: "idle" }))).toBeNull();
    expect(
      classifyHiddenChild(makeThread({ isArchived: true, isHidden: true, status: "active" })),
    ).toBeNull();
    expect(
      classifyHiddenChild(
        makeThread({
          isArchived: true,
          isHidden: true,
          runtimeStatus: "provisioning",
          status: "idle",
        }),
      ),
    ).toBeNull();
  });
});

describe("resolveHiddenSubthreadsByParent", () => {
  it("resolves nearest visible non-archived ancestor across nested hidden grandchildren and ignores cycles", () => {
    const visibleRoot = makeThread({ id: "thr_root0001", isHidden: false, status: "idle" });
    const hiddenMid = makeThread({
      id: "thr_mid00001",
      isHidden: true,
      parentThreadId: visibleRoot.id,
      status: "idle",
    });
    const archivedVisible = makeThread({
      id: "thr_arch0001",
      isArchived: true,
      isHidden: false,
      parentThreadId: visibleRoot.id,
      status: "idle",
    });
    const grandchildUnderHidden = makeThread({
      createdAt: 10,
      displayTitle: "Grandchild via hidden",
      id: "thr_gc000001",
      isHidden: true,
      parentThreadId: hiddenMid.id,
      status: "active",
    });
    const grandchildUnderArchived = makeThread({
      createdAt: 20,
      displayTitle: "Grandchild via archived",
      id: "thr_gc000002",
      isHidden: true,
      parentThreadId: archivedVisible.id,
      status: "starting",
    });
    const cycleA = makeThread({
      id: "thr_cycle00a",
      isHidden: true,
      parentThreadId: "thr_cycle00b",
      status: "active",
    });
    const cycleB = makeThread({
      id: "thr_cycle00b",
      isHidden: true,
      parentThreadId: "thr_cycle00a",
      status: "active",
    });
    const orphan = makeThread({
      id: "thr_orphan01",
      isHidden: true,
      parentThreadId: "thr_missing1",
      status: "active",
    });

    const rollups = resolveHiddenSubthreadsByParent([
      visibleRoot,
      hiddenMid,
      archivedVisible,
      grandchildUnderHidden,
      grandchildUnderArchived,
      cycleA,
      cycleB,
      orphan,
    ]);

    expect([...rollups.keys()]).toEqual(["thr_root0001"]);
    expect(rollups.get("thr_root0001")).toEqual({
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
    const parent = makeThread({ id: "thr_parent01" });
    const rollups = resolveHiddenSubthreadsByParent([
      parent,
      makeThread({
        createdAt: 50,
        displayTitle: "Lint pass",
        id: "thr_err00001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "error",
      }),
      makeThread({
        createdAt: 40,
        displayTitle: "Worker",
        id: "thr_pend0001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "pending",
      }),
      makeThread({
        createdAt: 30,
        displayTitle: "Worker",
        id: "thr_stop0001",
        isHidden: true,
        parentThreadId: parent.id,
        status: "stopping",
      }),
      makeThread({
        createdAt: 20,
        displayTitle: "Booting",
        id: "thr_prov0001",
        isHidden: true,
        parentThreadId: parent.id,
        runtimeStatus: "provisioning",
        status: "idle",
      }),
      makeThread({
        createdAt: 10,
        displayTitle: "Active B",
        id: "thr_act0000b",
        isHidden: true,
        parentThreadId: parent.id,
        status: "active",
      }),
      makeThread({
        createdAt: 10,
        displayTitle: "Active A",
        id: "thr_act0000a",
        isHidden: true,
        parentThreadId: parent.id,
        status: "active",
      }),
    ]);

    const rollup = rollups.get(parent.id);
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

  it("formats cardTitle and sidebarRowStatus across single running, mixed, and error-only rollups", () => {
    const parentSingle = makeThread({ id: "thr_single01" });
    const parentMixed = makeThread({ id: "thr_mixed001" });
    const parentErrorOne = makeThread({ id: "thr_errone01" });
    const parentErrorTwo = makeThread({ id: "thr_errtwo01" });

    const threads = [
      parentSingle,
      makeThread({
        displayTitle: "Review diff",
        id: "thr_c1000001",
        isHidden: true,
        parentThreadId: parentSingle.id,
        status: "active",
      }),
      parentMixed,
      makeThread({
        displayTitle: "Run build",
        id: "thr_c2000001",
        isHidden: true,
        parentThreadId: parentMixed.id,
        status: "active",
      }),
      makeThread({
        displayTitle: "Run lint",
        id: "thr_c2000002",
        isHidden: true,
        parentThreadId: parentMixed.id,
        status: "error",
      }),
      parentErrorOne,
      makeThread({
        displayTitle: "Broken step",
        id: "thr_c3000001",
        isHidden: true,
        parentThreadId: parentErrorOne.id,
        status: "error",
      }),
      parentErrorTwo,
      makeThread({
        displayTitle: "Broken A",
        id: "thr_c4000001",
        isHidden: true,
        parentThreadId: parentErrorTwo.id,
        status: "error",
      }),
      makeThread({
        displayTitle: "Broken B",
        id: "thr_c4000002",
        isHidden: true,
        parentThreadId: parentErrorTwo.id,
        status: "error",
      }),
    ];

    const rollups = resolveHiddenSubthreadsByParent(threads);

    expect(rollups.get(parentSingle.id)?.cardTitle).toBe(
      "1 hidden subthread running · Review diff",
    );
    expect(rollups.get(parentSingle.id)?.sidebarRowStatus).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    expect(rollups.get(parentMixed.id)?.cardTitle).toBe("1 hidden subthread running · 1 failed");
    expect(rollups.get(parentMixed.id)?.sidebarRowStatus).toEqual({
      icon: "Bot",
      label: "1 hidden subthread running",
      tone: "running",
    });

    expect(rollups.get(parentErrorOne.id)?.cardTitle).toBe("1 hidden subthread failed");
    expect(rollups.get(parentErrorOne.id)?.sidebarRowStatus).toBeNull();

    expect(rollups.get(parentErrorTwo.id)?.cardTitle).toBe("2 hidden subthreads failed");
    expect(rollups.get(parentErrorTwo.id)?.sidebarRowStatus).toBeNull();

    expect([...resolveParentSidebarRowStatuses(threads).entries()]).toEqual([
      [parentSingle.id, { icon: "Bot", label: "1 hidden subthread running", tone: "running" }],
      [parentMixed.id, { icon: "Bot", label: "1 hidden subthread running", tone: "running" }],
    ]);
  });
});
