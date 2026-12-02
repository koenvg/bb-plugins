import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const head = "1111111111111111111111111111111111111111";
const base = "2222222222222222222222222222222222222222";
const file = {
  additions: 0,
  binary: true,
  deletions: 0,
  loadMode: "auto",
  path: "new.mp4",
  previousPath: "old.mp4",
  status: "renamed",
};
const ready = { content: "AAAAAGZ0eXBpc29t", kind: "ready", mime: "video/mp4", sizeBytes: 12 };
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});
const setup = async function setup() {
  const read = vi.fn(() => Promise.resolve(ready));
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: read,
    pluginId: "changes",
    sdk: {
      environments: {
        get: () => Promise.resolve({ hostId: "remote-host", path: "/remote/worktree" } as never),
      },
      threads: {
        get: (input) =>
          Promise.try(() => makeThreadResponse({ environmentId: "env-1", id: input.threadId })),
      },
    },
  });
  await plugin(bb);
  disposers.push(() => harness.dispose());
  return { harness, read };
};
describe("Changes video public RPC", () => {
  it.each([
    ["all", "before", { firstParent: false, kind: "commit", sha: base }, "old.mp4"],
    ["all", "after", { kind: "working-tree" }, "new.mp4"],
    ["uncommitted", "before", { firstParent: false, kind: "commit", sha: head }, "old.mp4"],
    ["uncommitted", "after", { kind: "working-tree" }, "new.mp4"],
    ["branch_committed", "before", { firstParent: false, kind: "commit", sha: base }, "old.mp4"],
    ["branch_committed", "after", { firstParent: false, kind: "commit", sha: head }, "new.mp4"],
    ["commit", "before", { firstParent: true, kind: "commit", sha: base }, "old.mp4"],
    ["commit", "after", { firstParent: false, kind: "commit", sha: base }, "new.mp4"],
  ])("pins %s %s on the actual host", async (kind, side, revision, path) => {
    const { harness } = await setup();
    expect(
      await harness.behavior.callRpc("getVideo", {
        basis: {
          environmentId: "env-1",
          headSha: head,
          mergeBaseRef: base,
          target: kind === "commit" ? { kind, sha: base } : { kind },
        },
        file,
        side,
        threadId: "thread",
      }),
    ).toEqual(ready);
    expect(
      harness.experimental_hostRpcCalls.map(({ method, input, hostId }) => ({
        hostId,
        input,
        method,
      })),
    ).toEqual([
      {
        hostId: "remote-host",
        input: { path, revision, root: "/remote/worktree" },
        method: "readVideo",
      },
    ]);
    expect(harness.inspection.sdk.callsTo("environments.diffFile")).toHaveLength(0);
  });
  it.each([
    ["added", "before"],
    ["untracked", "before"],
    ["deleted", "after"],
  ])("does not read absent %s %s", async (status, side) => {
    const { harness, read } = await setup();
    expect(
      await harness.behavior.callRpc("getVideo", {
        basis: {
          environmentId: "env-1",
          headSha: head,
          mergeBaseRef: base,
          target: { kind: "all" },
        },
        file: { ...file, status },
        side,
        threadId: "thread",
      }),
    ).toEqual({ kind: "absent" });
    expect(read).not.toHaveBeenCalled();
  });
  it.each([
    { environmentId: "other", path: "new.mp4", scenario: "stale environment" },
    { environmentId: "env-1", path: "../secret.mp4", scenario: "unsafe path" },
  ])("rejects $scenario before host access", async ({ environmentId, path }) => {
    const { harness, read } = await setup();
    expect(
      await harness.behavior.callRpc("getVideo", {
        basis: { environmentId, headSha: head, mergeBaseRef: base, target: { kind: "all" } },
        file: { ...file, path },
        side: "after",
        threadId: "thread",
      }),
    ).toMatchObject({ kind: "error" });
    expect(read).not.toHaveBeenCalled();
  });
});
