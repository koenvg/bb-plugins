import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "./index.js";
import { createWorkStatusReader } from "./work-status.js";
import { tasksRpcContract } from "../shared/contract.js";
import { mockPrStatusRpc } from "../test-fixtures.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
  vi.useRealTimers();
});
const pr = (
  state: "open" | "draft" | "merged" | "closed" = "open",
  url = "https://github.com/acme/bb/pull/42",
  updatedAt = "2026-10-02T00:00:00Z",
) => ({
  outcome: "available" as const,
  pullRequest: { number: 42, state, title: "Work", updatedAt, url },
});
const refresh = (i: number, step: "start" | "continue" | "finish") => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  step,
});
const setup = function setup(
  get: (input: { threadId: string }) => Promise<ReturnType<typeof makeThreadResponse>>,
  pullRequest: (input: { environmentId: string }) => Promise<unknown>,
) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: { plugins: { callRpc: mockPrStatusRpc(pullRequest) }, threads: { get } },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "PRs",
    prefix: "PRS",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Work",
  });
  registerTasksApi(bb, store);
  const attach = (id: string) =>
    store.tasks.upsertTaskThread({
      liveStatus: "completed",
      presetName: "Worker",
      taskId: task.id,
      threadId: id,
      title: id,
    });
  const read = async () =>
    tasksRpcContract.listTaskWorkStatus.output.parse(
      await harness.behavior.callRpc("listTaskWorkStatus", {
        taskIds: [task.id],
      }),
    ).byTaskId[task.id] ?? missingValue("Expected a non-null value");
  return { attach, bb, harness, read, store, task };
};

describe("basic list PR lifecycle without optional plugins", () => {
  it("deduplicates canonical URLs, keeps all shared threads and equal numbers in different repositories, and preserves all four states", async () => {
    const pullRequest = vi.fn((input: { environmentId: string }) =>
      Promise.try(({ environmentId }: { environmentId: string }) => {
        switch (environmentId) {
          case "env_a": {
            return pr("open", "https://GITHUB.com/Acme/BB/pull/42/?from=bb#discussion");
          }
          case "env_b": {
            return pr("open");
          }
          case "env_draft": {
            return pr("draft", "https://github.com/acme/other/pull/42");
          }
          case "env_merged": {
            return pr("merged", "https://github.com/acme/merged/pull/42");
          }
          default: {
            return pr("closed", "https://github.com/acme/closed/pull/42");
          }
        }
      }, input),
    );
    const { read, attach, store, task, harness } = setup(
      (input) =>
        Promise.try(
          ({ threadId }) =>
            makeThreadResponse({
              archivedAt: 1,
              environmentId: `env_${threadId.slice(4)}`,
              id: threadId,
              status: "error",
            }),
          input,
        ),
      pullRequest,
    );
    for (const id of ["thr_a", "thr_b", "thr_draft", "thr_merged", "thr_closed"]) {
      attach(id);
    }
    const before = store.tasks.listTaskThreads(task.id);
    const result = await read();
    expect(result.pullRequests.availability).toBe("available");
    expect(result.pullRequests.items).toHaveLength(4);
    expect(result.pullRequests.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details: "unavailable",
          state: "open",
          threadIds: expect.arrayContaining(["thr_a", "thr_b"]),
          url: "https://github.com/acme/bb/pull/42",
        }),
        expect.objectContaining({
          state: "draft",
          url: "https://github.com/acme/other/pull/42",
        }),
        expect.objectContaining({ state: "merged" }),
        expect.objectContaining({ state: "closed" }),
      ]),
    );
    expect(pullRequest).toHaveBeenCalledTimes(5);
    expect(result.threads.every((t) => t.execution === "failed" && t.archive === "archived")).toBe(
      true,
    );
    expect(
      (store.tasks.getTask(task.id) ?? missingValue("Expected store.tasks.getTask(task.id)"))
        .status,
    ).toBe("in_review");
    expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
    expect(
      harness.inspection.sdk.calls.every((call) =>
        ["threads.get", "plugins.callRpc", "plugins.list"].includes(call.path),
      ),
    ).toBe(true);
    expect(harness.realtimeSignals).toEqual([]);
  });

  it("keeps merged work alongside partial, explicit unavailable, unreadable and removed attachments, and confirms absence only from completed reads", async () => {
    const pullRequest = vi.fn((input: { environmentId: string }) =>
      Promise.try(({ environmentId }: { environmentId: string }) => {
        if (environmentId === "env_absent") {
          return { outcome: "absent" };
        }
        if (environmentId === "env_error") {
          throw new Error("offline");
        }
        if (environmentId === "env_unavailable") {
          return { message: "offline", outcome: "unavailable" };
        }
        return pr("merged");
      }, input),
    );
    const { read, attach } = setup(
      (input) =>
        Promise.try(({ threadId }) => {
          if (threadId === "thr_unreadable") {
            throw new Error("offline");
          }
          return makeThreadResponse({
            deletedAt: threadId === "thr_removed" ? 1 : null,
            environmentId: threadId === "thr_no_env" ? null : `env_${threadId.slice(4)}`,
            id: threadId,
          });
        }, input),
      pullRequest,
    );
    for (const id of [
      "thr_merged",
      "thr_absent",
      "thr_error",
      "thr_unavailable",
      "thr_unreadable",
      "thr_removed",
      "thr_no_env",
    ]) {
      attach(id);
    }
    const result = await read();
    expect(result.pullRequests).toMatchObject({
      availability: "partial",
      items: [expect.objectContaining({ state: "merged" })],
      unavailableThreadIds: expect.arrayContaining([
        "thr_error",
        "thr_unavailable",
        "thr_unreadable",
        "thr_removed",
      ]),
    });
    expect(result.pullRequests.unavailableThreadIds).toHaveLength(4);
    expect(pullRequest).toHaveBeenCalledTimes(4);
    const absent = setup(
      (input) =>
        Promise.try(
          ({ threadId }) => makeThreadResponse({ environmentId: "env_absent", id: threadId }),
          input,
        ),
      pullRequest,
    );
    absent.attach("thr_absent");
    const result2 = await absent.read();
    expect(result2.pullRequests).toEqual({
      availability: "available",
      items: [],
      unavailableThreadIds: [],
    });
  });

  it.each([
    "https://evil.test/acme/bb/pull/42",
    ["javascript", "alert(42)"].join(":"),
    "https://github.com/acme/bb/pull/43",
    "https://github.com/acme/bb/issues/42",
  ])("treats invalid identity %s as unavailable, not confirmed absence", async (url) => {
    const { read, attach } = setup(
      (input) =>
        Promise.try(
          ({ threadId }) => makeThreadResponse({ environmentId: "env_pr", id: threadId }),
          input,
        ),
      () => Promise.try(() => pr("open", url)),
    );
    attach("thr_a");
    const result = await read();
    expect(result.pullRequests).toEqual({
      availability: "unavailable",
      items: [],
      unavailableThreadIds: ["thr_a"],
    });
  });

  it("uses a newer lifecycle and exposes unresolved same-identity conflicts without losing links or threads", async () => {
    const { read, attach } = setup(
      (input) =>
        Promise.try(
          ({ threadId }) =>
            makeThreadResponse({
              environmentId: `env_${threadId.slice(4)}`,
              id: threadId,
            }),
          input,
        ),
      (input) =>
        Promise.try(
          ({ environmentId }) =>
            environmentId === "env_a"
              ? pr("merged", undefined, "2026-10-01T00:00:00Z")
              : pr("open"),
          input,
        ),
    );
    attach("thr_a");
    attach("thr_b");
    const result = await read();
    expect(result.pullRequests.items[0]).toMatchObject({
      state: "open",
      threadIds: expect.arrayContaining(["thr_a", "thr_b"]),
    });
    const conflicting = setup(
      (input) =>
        Promise.try(
          ({ threadId }) =>
            makeThreadResponse({
              environmentId: `env_${threadId.slice(4)}`,
              id: threadId,
            }),
          input,
        ),
      (input) =>
        Promise.try(
          ({ environmentId }) => (environmentId === "env_a" ? pr("merged") : pr("open")),
          input,
        ),
    );
    conflicting.attach("thr_a");
    conflicting.attach("thr_b");
    const result2 = await conflicting.read();
    expect(result2.pullRequests.items[0]).toMatchObject({
      state: "unknown",
      threadIds: expect.arrayContaining(["thr_a", "thr_b"]),
      url: "https://github.com/acme/bb/pull/42",
    });
  });

  it.each([
    ["thr_old", "thr_unordered", "thr_new"],
    ["thr_old", "thr_new", "thr_unordered"],
    ["thr_unordered", "thr_old", "thr_new"],
    ["thr_unordered", "thr_new", "thr_old"],
    ["thr_new", "thr_old", "thr_unordered"],
    ["thr_new", "thr_unordered", "thr_old"],
  ])(
    "retains undated Open evidence regardless of attachment order %s, %s, %s",
    async (...order) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-03T00:00:00Z"));
      const { read, attach, store, task } = setup(
        (input) =>
          Promise.try(
            ({ threadId }) =>
              makeThreadResponse({
                environmentId: `env_${threadId.slice(4)}`,
                id: threadId,
              }),
            input,
          ),
        (input) =>
          Promise.try(({ environmentId }) => {
            if (environmentId === "env_old") {
              return pr("open", undefined, "2026-10-01T00:00:00Z");
            }
            if (environmentId === "env_unordered") {
              return pr("open", undefined, "invalid timestamp");
            }
            return pr("merged", undefined, "2026-10-02T00:00:00Z");
          }, input),
      );
      for (const id of [...order].toReversed()) {
        attach(id);
        vi.advanceTimersByTime(1000);
      }
      expect(store.tasks.listTaskThreads(task.id).map((thread) => thread.threadId)).toEqual(order);
      const result = await read();
      expect(result.pullRequests).toMatchObject({
        availability: "available",
        items: [
          {
            details: "unavailable",
            state: "unknown",
            threadIds: expect.arrayContaining(order),
            url: "https://github.com/acme/bb/pull/42",
          },
        ],
        unavailableThreadIds: [],
      });
      const result2 = await read();
      expect(
        (result2.pullRequests.items[0] ?? missingValue("Expected task or pull request")).threadIds,
      ).toHaveLength(3);
      expect(
        (store.tasks.getTask(task.id) ?? missingValue("Expected task or pull request")).status,
      ).toBe("in_review");
    },
  );

  it("shares environment and thread concurrency globally across refresh sessions", async () => {
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const pause = async () => {
      peak = Math.max(peak, (active += 1));
      await (() => {
        const { promise, resolve, reject } = Promise.withResolvers<undefined>();
        try {
          releases.push(() => {
            resolve(undefined);
          });
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
      active -= 1;
    };
    const get = vi.fn(async ({ threadId }: { threadId: string }) => {
      await pause();
      return makeThreadResponse({
        environmentId: `env_${threadId}`,
        id: threadId,
      });
    });
    const pullRequest = vi.fn(() => Promise.try(() => pr()));
    const { bb, store, task, attach } = setup(get, pullRequest);
    let rpcCalls = 0;
    const baseCallRpc = bb.sdk.plugins.callRpc;
    const plugins: Pick<typeof bb.sdk.plugins, "callRpc" | "list"> = {
      async callRpc(args) {
        rpcCalls += 1;
        await pause();
        return baseCallRpc(args);
      },
      list: bb.sdk.plugins.list,
    };
    for (let i = 0; i < 12; i += 1) {
      attach(`thr_${i}`);
    }
    const reader = createWorkStatusReader({
      now: () => new Date(),
      plugins,
      store: store.tasks,
      threads: bb.sdk.threads,
    });
    const first = reader([task.id], refresh(1, "start"));
    {
      const runStep = async () => {
        for (const resolve of releases.splice(0)) {
          resolve();
        }
        await (() => {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          try {
            setTimeout(resolve, 0);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
      };
      for await (const _ of (async function* waitForRpcCall() {
        for (;;) {
          if (rpcCalls >= 1) {
            return;
          }
          yield runStep();
        }
      })()) {
        continue;
      }
    }
    const second = reader([task.id], refresh(2, "start"));
    let done = false;
    const both = Promise.all([first, second]).then(() => {
      done = true;
      return null;
    });
    {
      const runStep = async () => {
        for (const resolve of releases.splice(0)) {
          resolve();
        }
        await (() => {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          try {
            setTimeout(resolve, 0);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
      };
      for await (const _ of (async function* waitForCompletion() {
        for (;;) {
          if (done) {
            return;
          }
          yield runStep();
        }
      })()) {
        continue;
      }
    }
    await both;
    expect(peak).toBe(8);
    expect(rpcCalls).toBe(2);
    expect(get).toHaveBeenCalledTimes(24);
    expect(pullRequest).toHaveBeenCalledTimes(24);
    reader.dispose();
  });

  it("keeps the combined 4096 observation budget and explicit overflow, releases environments on finish and expiry, and recovers next refresh", async () => {
    vi.useFakeTimers();
    const get = vi.fn((input: { threadId: string }) =>
      Promise.try(
        ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ environmentId: `env_${threadId}`, id: threadId }),
        input,
      ),
    );
    const pullRequest = vi.fn(() => Promise.try(() => pr()));
    const { bb, store, task, attach } = setup(get, pullRequest);
    attach("thr_template");
    const template =
      store.tasks.listTaskThreads(task.id)[0] ?? missingValue("Expected a non-null value");
    let attached = Array.from({ length: 2050 }, (_, i) => ({
      ...template,
      threadId: `thr_${i}`,
    }));
    const reader = createWorkStatusReader({
      now: () => new Date(),
      plugins: bb.sdk.plugins,
      store: {
        getTask: () => task,
        listTaskPullRequestLinksForTasks: () => new Map(),
        listTaskThreads: () => attached,
      },
      threads: bb.sdk.threads,
    });
    const first = await reader([task.id], refresh(1, "start"));
    expect(get).toHaveBeenCalledTimes(2050);
    expect(pullRequest).toHaveBeenCalledTimes(2046);
    expect(
      (first.byTaskId[task.id] ?? missingValue("Expected first.byTaskId[task.id]")).pullRequests
        .unavailableThreadIds,
    ).toHaveLength(4);
    await reader([task.id], refresh(1, "continue"));
    expect(pullRequest).toHaveBeenCalledTimes(2046);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await reader([task.id], refresh(1, "continue"));
    expect(
      (result.byTaskId[task.id] ?? missingValue("Expected task or pull request")).pullRequests
        .availability,
    ).toBe("unavailable");
    expect(pullRequest).toHaveBeenCalledTimes(2046);
    attached = attached.slice(-4);
    const result2 = await reader([task.id], refresh(2, "start"));
    expect(
      (result2.byTaskId[task.id] ?? missingValue("Expected task or pull request")).pullRequests
        .availability,
    ).toBe("available");
    expect(pullRequest).toHaveBeenCalledTimes(2050);
    await reader([], refresh(2, "finish"));
    const result3 = await reader([task.id], refresh(2, "continue"));
    expect(
      (result3.byTaskId[task.id] ?? missingValue("Expected task or pull request")).pullRequests
        .availability,
    ).toBe("unavailable");
    reader.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
