import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { mockPrStatusRpc } from "../test-fixtures.js";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "./index.js";
import { tasksRpcContract } from "../shared/contract.js";

import { primaryBucket } from "../views/list/pr-presentation.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Array.fromAsync(disposers.splice(0), (dispose) => dispose());
  vi.useRealTimers();
});
const URL = "https://github.com/acme/bb/pull/42";
const summary = function summary(overrides: Record<string, unknown> = {}) {
  return {
    blockers: ["checks_failed", "checks_running", "review_required", "changes_requested"],
    checks: {
      cancelled: 0,
      failed: 2,
      failedNames: ["unit", "lint"],
      passed: 3,
      running: 1,
      skipped: 1,
    },
    error: null,
    mergeQueue: null,
    pr: { number: 42, state: "open", url: URL },
    reviewers: {
      approved: 1,
      changesRequested: 1,
      pending: 1,
      pendingNames: ["koen"],
    },
    updatedAt: "2026-10-02T11:45:00Z",
    version: 1,
    ...overrides,
  };
};
const setup = function setup(
  providedMetadata?: Record<string, unknown>,
  options: {
    plugins?: () => Promise<unknown>;
    getMetadata?: (id: string) => Promise<unknown>;
    host?: (id: string) => Promise<unknown>;
    onCallRpc?: () => Promise<void>;
  } = {},
) {
  const metadata = providedMetadata ?? { thr_a: summary() };
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T12:00:00Z"));
  const plugins = vi.fn(
    options.plugins ??
      (() =>
        Promise.resolve({
          plugins: [{ enabled: true, id: "github-insight", status: "running" }],
        })),
  );
  const getMetadata = vi.fn((input: { threadId: string }) =>
    Promise.try(
      ({ threadId }: { threadId: string }) =>
        options.getMetadata ? options.getMetadata(threadId) : { prSummary: metadata[threadId] },
      input,
    ),
  );
  const host = vi.fn((input: { environmentId: string }) =>
    Promise.try(
      ({ environmentId }: { environmentId: string }) =>
        options.host
          ? options.host(environmentId.slice(4))
          : {
              outcome: "available",
              pullRequest: {
                number: 42,
                state: "open",
                title: "Work",
                updatedAt: "2026-10-02T11:00:00Z",
                url: URL,
              },
            },
      input,
    ),
  );
  const prStatusRpc = mockPrStatusRpc(host);
  const callRpc: typeof prStatusRpc = options.onCallRpc
    ? async (args) => {
        await options.onCallRpc?.();
        return prStatusRpc(args);
      }
    : prStatusRpc;
  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      plugins: { callRpc, list: plugins },
      threads: {
        get: (input: { threadId: string }) =>
          Promise.try(
            ({ threadId }: { threadId: string }) =>
              makeThreadResponse({
                archivedAt: 1,
                environmentId: `env_${threadId}`,
                id: threadId,
              }),
            input,
          ),
        getPluginMetadata: getMetadata,
      },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  const store = createStore(bb);
  const project = store.tasks.createProject({
    color: "blue",
    name: "Rich",
    prefix: "RCH",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    status: "in_review",
    title: "Work",
  });
  for (const threadId of Object.keys(metadata)) {
    store.tasks.upsertTaskThread({
      liveStatus: "completed",
      presetName: "Worker",
      taskId: task.id,
      threadId,
      title: threadId,
    });
  }
  registerTasksApi(bb, store);
  const read = async (refresh?: { id: string; step: "start" | "continue" | "finish" }) =>
    tasksRpcContract.listTaskWorkStatus.output.parse(
      await harness.behavior.callRpc("listTaskWorkStatus", {
        taskIds: [task.id],
        ...(refresh ? { refresh } : {}),
      }),
    ).byTaskId[task.id] ?? missingValue("Expected a non-null value");
  return { getMetadata, harness, host, plugins, read, store, task };
};
const clearSummary = function clearSummary(overrides: Record<string, unknown> = {}) {
  return summary({
    blockers: [],
    checks: {
      cancelled: 0,
      failed: 0,
      failedNames: [],
      passed: 3,
      running: 0,
      skipped: 0,
    },
    mergeQueue: null,
    reviewers: {
      approved: 1,
      changesRequested: 0,
      pending: 0,
      pendingNames: [],
    },
    ...overrides,
  });
};

it("reports Ready through public RPC and presentation only with explicit complete fresh producer evidence", async () => {
  const { read } = setup({ thr_a: clearSummary() });
  const result = await read();
  const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
  expect(pr).toMatchObject({
    details: "available",
    rich: { readiness: "ready" },
  });
  expect(primaryBucket(pr).label).toBe("Ready to merge");
});

it("reads a summary without a waiting count from an older producer", async () => {
  const { read } = setup({ thr_a: clearSummary() });
  const result = await read();
  expect(
    (result.pullRequests.items[0] ?? missingValue("Expected task or pull request")).details,
  ).toBe("available");
});

it("shows a check waiting for the user instead of Ready", async () => {
  const { read } = setup({
    thr_a: clearSummary({
      blockers: ["checks_waiting"],
      checks: {
        cancelled: 0,
        failed: 0,
        failedNames: [],
        passed: 3,
        running: 0,
        skipped: 0,
        waiting: 1,
      },
    }),
  });
  const result = await read();
  const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
  expect(pr.details).toBe("available");
  expect(pr.rich?.conditions).toContain("checks_waiting");
  expect(primaryBucket(pr).label).toBe("Checks waiting for you");
});

it("withholds Ready from fresh metadata when the current environment PR association is unreadable", async () => {
  const { read, store, task, harness } = setup(
    { thr_a: clearSummary() },
    {
      host: () =>
        Promise.try(() => {
          throw new Error("offline");
        }),
    },
  );
  const before = store.tasks.listTaskThreads(task.id);
  const result = await read();
  expect(result.pullRequests).toMatchObject({
    availability: "partial",
    items: [
      {
        details: "incomplete",
        detailsReason: "association_unavailable",
        rich: { checks: { passed: 3 }, readiness: "unknown" },
        state: "open",
        threadIds: ["thr_a"],
        url: URL,
      },
    ],
    unavailableThreadIds: ["thr_a"],
  });
  expect(
    primaryBucket(
      result.pullRequests.items[0] ?? missingValue("Expected result.pullRequests.items[0]"),
    ).label,
  ).not.toContain("Ready");
  expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
  expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
  expect(harness.realtimeSignals).toEqual([]);
});

it("retains a known conflict when current association uncertainty suppresses Ready", async () => {
  const { read } = setup(
    { thr_a: clearSummary({ blockers: ["conflicts"] }) },
    {
      host: () =>
        Promise.try(() => {
          throw new Error("offline");
        }),
    },
  );
  const result = await read();
  const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
  expect(pr).toMatchObject({
    details: "incomplete",
    detailsReason: "association_unavailable",
    rich: { conditions: ["conflicts"], readiness: "blocked" },
  });
  expect(primaryBucket(pr).label).toBe("Conflicts");
});

it.each(["merged", "closed"] as const)(
  "preserves historical %s lifecycle/counts when the current association is unavailable",
  async (state) => {
    const { read } = setup(
      { thr_a: clearSummary({ pr: { number: 42, state, url: URL } }) },
      {
        host: () =>
          Promise.try(() => {
            throw new Error("offline");
          }),
      },
    );
    const result = await read();
    const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
    expect(pr).toMatchObject({
      details: "available",
      rich: { checks: { passed: 3 } },
      state,
      threadIds: ["thr_a"],
    });
    expect(primaryBucket(pr).label).toBe(state === "merged" ? "Merged" : "Closed");
  },
);

it.each([
  [{ mergeQueue: undefined }, "missing_prerequisites"],
  [{ mergeable: "UNKNOWN" }, "unsupported_conditions"],
  [{ mergeStateStatus: "UNKNOWN" }, "unsupported_conditions"],
  [{ reviewDecision: "FUTURE_DECISION" }, "unsupported_conditions"],
  [{ unresolvedThreads: -1 }, "unsupported_conditions"],
  [
    {
      checks: {
        cancelled: 0,
        failed: 0,
        failedNames: ["unit"],
        passed: 3,
        running: 0,
        skipped: 0,
      },
    },
    "contradictory_evidence",
  ],
  [
    {
      reviewers: {
        approved: 1,
        changesRequested: 0,
        pending: 0,
        pendingNames: ["koen"],
      },
    },
    "contradictory_evidence",
  ],
])(
  "suppresses Ready and exposes incomplete producer prerequisites %#",
  async (overrides, reason) => {
    const { read } = setup({ thr_a: clearSummary(overrides) });
    const result = await read();
    const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
    expect(pr).toMatchObject({ details: "incomplete", detailsReason: reason });
    expect(primaryBucket(pr).label).not.toContain("Ready");
  },
);

it.each([
  [
    {
      blockers: [
        "conflicts",
        "behind",
        "unresolved_threads",
        "blocked",
        "checks_running",
        "review_required",
      ],
    },
    "Conflicts",
  ],
  [{ mergeStateStatus: "CLEAN", mergeable: "CONFLICTING" }, "Conflicts"],
  [{ reviewDecision: "CHANGES_REQUESTED" }, "Changes requested"],
  [{ mergeStateStatus: "BLOCKED" }, "Other merge blockers"],
  [{ unresolvedThreads: 2 }, "Unresolved comments"],
  [{ mergeStateStatus: "BEHIND" }, "Behind"],
])(
  "cross-checks producer decisions and codes while preserving every blocker %#",
  async (overrides, label) => {
    const { read } = setup({ thr_a: clearSummary(overrides) });
    const result = await read();
    const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
    expect(primaryBucket(pr).label).toBe(label);
    expect(pr.rich?.readiness).not.toBe("ready");
    if (label === "Conflicts" && "blockers" in overrides) {
      expect(pr.rich?.conditions).toEqual(
        expect.arrayContaining([
          "conflicts",
          "behind",
          "unresolved_threads",
          "blocked",
          "checks_running",
          "review_required",
        ]),
      );
    }
  },
);

it("reports PR observations in display order", async () => {
  const { read } = setup({
    thr_a: clearSummary({
      mergeStateStatus: "CLEAN",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      unresolvedThreads: 2,
    }),
  });
  const status = await read();
  expect(status.pullRequests.items[0]?.rich?.mergeObservations).toEqual([
    'mergeable: "MERGEABLE"',
    'mergeStateStatus: "CLEAN"',
    'reviewDecision: "APPROVED"',
    "unresolvedThreads: 2",
  ]);
});

it.each([
  ["queued", "Queued"],
  ["awaiting_checks", "Queued, awaiting checks"],
  ["merging", "Queued, merging"],
  ["failed", "Queue failed"],
])("retains additive %s queue activity despite an empty blockers array", async (state, label) => {
  const { read } = setup({
    thr_a: clearSummary({ mergeQueue: { position: 2, state } }),
  });
  const result = await read();
  const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
  expect(pr).toMatchObject({
    details: "available",
    rich: { queue: { position: 2, state } },
  });
  expect(primaryBucket(pr)).toMatchObject({
    label,
    problem: state === "failed",
  });
  expect(pr.rich?.readiness).toBe("blocked");
});

it.each([
  [{ newRule: "blocked", position: 2, state: "queued" }, "Queued"],
  [{ position: "invalid", state: "failed" }, "Queue failed"],
  [{ position: 2, state: "FUTURE" }, "Open"],
  [{}, "Open"],
  [false, "Open"],
])(
  "preserves recognized queue cues and uninterpretable secondary evidence %#",
  async (queue, label) => {
    const { read } = setup({ thr_a: clearSummary({ mergeQueue: queue }) });
    const result = await read();
    const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
    expect(pr).toMatchObject({
      details: "incomplete",
      detailsReason: "unsupported_queue",
    });
    expect(pr.rich?.queue?.reported).toBe(JSON.stringify(queue));
    expect(primaryBucket(pr).label).toBe(label);
    expect(pr.rich?.readiness).not.toBe("ready");
  },
);

it.each([
  [
    [
      "conflicts",
      "checks_failed",
      "changes_requested",
      "blocked",
      "checks_running",
      "review_required",
      "unresolved_threads",
      "behind",
    ],
    "Conflicts",
  ],
  [
    [
      "checks_failed",
      "changes_requested",
      "blocked",
      "checks_running",
      "review_required",
      "unresolved_threads",
      "behind",
    ],
    "Checks failing",
  ],
  [
    [
      "changes_requested",
      "blocked",
      "checks_running",
      "review_required",
      "unresolved_threads",
      "behind",
    ],
    "Changes requested",
  ],
  [
    ["blocked", "checks_running", "review_required", "unresolved_threads", "behind"],
    "Other merge blockers",
  ],
  [["checks_running", "review_required", "unresolved_threads", "behind"], "Checks running"],
  [["review_required", "unresolved_threads", "behind"], "Awaiting review"],
  [["unresolved_threads", "behind"], "Unresolved comments"],
  [["behind"], "Behind"],
  [[], "Ready to merge"],
])(
  "selects exactly one deterministic primary while retaining simultaneous conditions %#",
  async (blockers, label) => {
    const { read } = setup({ thr_a: clearSummary({ blockers }) });
    const result = await read();
    expect(result.pullRequests.items).toHaveLength(1);
    expect(
      primaryBucket(
        result.pullRequests.items[0] ?? missingValue("Expected result.pullRequests.items[0]"),
      ).label,
    ).toBe(label);
    expect(result.pullRequests.items[0]?.rich?.conditions).toEqual(
      expect.arrayContaining(blockers),
    );
  },
);

it.each([
  ["draft", "Draft, conflicts"],
  ["merged", "Merged"],
  ["closed", "Closed"],
] as const)("preserves %s lifecycle and never labels it Ready", async (state, label) => {
  const { read } = setup({
    thr_a: clearSummary({
      blockers: ["conflicts", "checks_failed"],
      pr: { number: 42, state, url: URL },
    }),
  });
  const result = await read();
  const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
  expect(primaryBucket(pr).label).toBe(label);
});

it.each([false, true])(
  "does not let equal-time contradictory readiness evidence or an unreadable association certify readiness, partialRead=%s",
  async (partialRead) => {
    const { read } = setup(
      {
        thr_a: clearSummary(),
        thr_b: partialRead ? null : clearSummary({ blockers: ["checks_failed"] }),
      },
      partialRead
        ? {
            getMetadata: (id) =>
              Promise.try(() => {
                if (id === "thr_b") {
                  throw new Error("offline");
                }
                return { prSummary: clearSummary() };
              }),
          }
        : {},
    );
    const result = await read();
    const pr = result.pullRequests.items[0] ?? missingValue("Expected task or pull request");
    expect(pr.threadIds).toEqual(expect.arrayContaining(["thr_a", "thr_b"]));
    expect(pr.details).not.toBe("available");
    expect(primaryBucket(pr).label).not.toContain("Ready");
  },
);

it.each([
  [
    "reordered known fields",
    '{"state":"queued","position":2}',
    '{"position":2,"state":"queued"}',
    { details: "available", rich: { queue: { position: 2, state: "queued" } } },
  ],
  [
    "different queue positions",
    '{"state":"queued","position":2}',
    '{"position":3,"state":"queued"}',
    { details: "unavailable", detailsReason: "conflict" },
  ],
  [
    "reordered nested fields",
    '{"state":"queued","position":2,"future":{"a":1,"b":2}}',
    '{"state":"queued","position":2,"future":{"b":2,"a":1}}',
    { details: "incomplete", detailsReason: "unsupported_queue", rich: { readiness: "unknown" } },
  ],
  [
    "equivalent JSON zero values",
    '{"state":"queued","position":2,"future":{"a":1,"b":0}}',
    '{"state":"queued","position":2,"future":{"a":1,"b":-0}}',
    {
      details: "incomplete",
      detailsReason: "unsupported_queue",
      rich: { queue: { reported: '{"state":"queued","position":2,"future":{"a":1,"b":0}}' } },
    },
  ],
  [
    "different unknown array order",
    '{"state":"queued","position":2,"future":[1,2]}',
    '{"state":"queued","position":2,"future":[2,1]}',
    { details: "unavailable", detailsReason: "conflict" },
  ],
])("compares equal-time queue observations with %s", async (_label, a, b, expected) => {
  const { read } = setup({
    thr_a: clearSummary({ mergeQueue: JSON.parse(a) as unknown }),
    thr_b: clearSummary({ mergeQueue: JSON.parse(b) as unknown }),
  });
  const result = await read();
  expect(result.pullRequests.items[0]).toMatchObject(expected);
});

it("reads producer-shaped rich details for attached archived threads without mutating workflow, associations or external state", async () => {
  const { read, task, store, harness, getMetadata, plugins } = setup();
  const before = store.tasks.listTaskThreads(task.id);
  const result = await read();
  expect(result.pullRequests.items[0]).toMatchObject({
    details: "available",
    rich: {
      checks: { failed: 2, passed: 3, running: 1 },
      conditions: expect.arrayContaining([
        "checks_failed",
        "checks_running",
        "changes_requested",
        "review_required",
      ]),
      refreshedAt: "2026-10-02T11:45:00Z",
      reviewers: { changesRequested: 1, pending: 1 },
    },
    state: "open",
  });
  expect(result.threads[0]).toMatchObject({
    archive: "archived",
    execution: "idle",
  });
  expect(getMetadata).toHaveBeenCalledWith({
    pluginId: "github-insight",
    threadId: "thr_a",
  });
  expect(plugins).toHaveBeenCalledTimes(1);
  expect(store.tasks.getTask(task.id)?.status).toBe("in_review");
  expect(store.tasks.listTaskThreads(task.id)).toEqual(before);
  expect(harness.realtimeSignals).toEqual([]);
});

it.each(["open", "draft", "merged", "closed"] as const)(
  "ages archived %s details using metadata observation time, never host updatedAt",
  async (state) => {
    const { read } = setup(
      {
        thr_a: summary({
          pr: { number: 42, state, url: URL },
          updatedAt: "2020-01-01T00:00:00Z",
        }),
      },
      {
        host: () =>
          Promise.try(() => ({
            outcome: "available",
            pullRequest: {
              number: 42,
              state,
              title: "Work",
              updatedAt: "2026-10-02T11:00:00Z",
              url: URL,
            },
          })),
      },
    );
    const result = await read();
    expect(result.pullRequests.items[0]).toMatchObject({
      details: state === "open" || state === "draft" ? "stale" : "available",
      rich: { refreshedAt: "2020-01-01T00:00:00Z" },
      state,
    });
  },
);

it.each([
  [summary({ version: 2 }), "unavailable", "unsupported_version"],
  [summary({ updatedAt: "yesterday" }), "unavailable", "invalid_metadata"],
  [summary({ updatedAt: "2026-10-03T12:00:00Z" }), "unavailable", "invalid_metadata"],
  [summary({ checks: { failed: -1 } }), "unavailable", "invalid_metadata"],
  [summary({ error: "GitHub offline" }), "unavailable", "refresh_error"],
  [summary({ blockers: ["future_rule", "checks_failed"] }), "incomplete", "unsupported_conditions"],
  [
    summary({ mergeQueue: { extra: "unknown", state: "WAITING" } }),
    "incomplete",
    "unsupported_queue",
  ],
  [summary({ mergeQueue: {} }), "incomplete", "unsupported_queue"],
])(
  "keeps host lifecycle but never treats invalid or additive producer evidence as complete %#",
  async (packet, details, reason) => {
    const { read } = setup({ thr_a: packet });
    const result = await read();
    expect(result.pullRequests.items[0]).toMatchObject({
      details,
      detailsReason: reason,
      state: "open",
      url: URL,
    });
  },
);

it("uses newest same-PR evidence, retains all associations, and falls back to old valid terminal metadata when host is unreadable", async () => {
  const fresh = summary({
    blockers: [],
    checks: {
      cancelled: 0,
      failed: 0,
      failedNames: [],
      passed: 9,
      running: 0,
      skipped: 0,
    },
    updatedAt: "2026-10-02T11:55:00Z",
  });
  const { read } = setup({ thr_new: fresh, thr_old: summary() });
  const result = await read();
  expect(result.pullRequests.items).toEqual([
    expect.objectContaining({
      details: "available",
      rich: expect.objectContaining({
        checks: expect.objectContaining({ failed: 0, passed: 9 }),
        refreshedAt: "2026-10-02T11:55:00Z",
      }),
      threadIds: expect.arrayContaining(["thr_old", "thr_new"]),
    }),
  ]);
  const terminal = setup(
    {
      thr_a: summary({
        pr: { number: 42, state: "merged", url: URL },
        updatedAt: "2020-01-01T00:00:00Z",
      }),
    },
    {
      host: () =>
        Promise.try(() => {
          throw new Error("offline");
        }),
    },
  );
  const result2 = await terminal.read();
  expect(result2.pullRequests).toMatchObject({
    availability: "partial",
    items: [
      expect.objectContaining({
        details: "available",
        state: "merged",
        url: URL,
      }),
    ],
    unavailableThreadIds: ["thr_a"],
  });
});

it.each([
  ["thr_old", "thr_bad", "thr_new"],
  ["thr_old", "thr_new", "thr_bad"],
  ["thr_bad", "thr_old", "thr_new"],
  ["thr_bad", "thr_new", "thr_old"],
  ["thr_new", "thr_old", "thr_bad"],
  ["thr_new", "thr_bad", "thr_old"],
])(
  "does not lose unorderable malformed rich evidence in attachment order %s %s %s",
  async (...order) => {
    const packets = {
      thr_bad: summary({ updatedAt: "invalid" }),
      thr_new: summary({ updatedAt: "2026-10-02T11:55:00Z" }),
      thr_old: summary({ updatedAt: "2026-10-02T11:00:00Z" }),
    };
    const { read } = setup(
      Object.fromEntries(order.map((id) => [id, packets[id as keyof typeof packets]])),
    );
    const result = await read();
    expect(result.pullRequests.items[0]).toMatchObject({
      details: "unavailable",
      detailsReason: "conflict",
      state: "open",
      threadIds: expect.arrayContaining(order),
    });
  },
);

it.each([
  [summary({ checks: { failed: -1 }, updatedAt: "2026-10-02T11:59:00Z" }), "unavailable"],
  [summary({ checks: { failed: -1 }, updatedAt: "2026-10-02T10:00:00Z" }), "available"],
  [
    summary({
      checks: {
        cancelled: 0,
        failed: 9,
        failedNames: [],
        passed: 3,
        running: 1,
        skipped: 1,
      },
    }),
    "unavailable",
  ],
])(
  "only decisive newer evidence supersedes malformed/conflicting details %#",
  async (other, details) => {
    const { read } = setup({ thr_a: summary(), thr_b: other });
    const result = await read();
    expect(result.pullRequests.items[0]?.details).toBe(details);
  },
);

it("uses newer lifecycle evidence but never applies details across an incompatible lifecycle or different current PR", async () => {
  const { read } = setup(undefined, {
    host: () =>
      Promise.try(() => ({
        outcome: "available",
        pullRequest: {
          number: 42,
          state: "merged",
          title: "Merged",
          updatedAt: "2026-10-02T11:59:00Z",
          url: URL,
        },
      })),
  });
  const result = await read();
  expect(result.pullRequests.items[0]).toMatchObject({
    details: "unavailable",
    detailsReason: "lifecycle_mismatch",
    state: "merged",
  });
  const newerMetadata = setup({
    thr_a: summary({ pr: { number: 42, state: "draft", url: URL } }),
  });
  const result2 = await newerMetadata.read();
  expect(result2.pullRequests.items[0]).toMatchObject({
    details: "available",
    state: "draft",
  });
  const different = setup(undefined, {
    host: () =>
      Promise.resolve({
        outcome: "available",
        pullRequest: {
          number: 42,
          state: "open",
          title: "Other",
          updatedAt: "2026-10-02T11:59:00Z",
          url: "https://github.com/acme/other/pull/42",
        },
      }),
  });
  const result3 = await different.read();
  expect(result3.pullRequests.items).toEqual([
    expect.objectContaining({
      details: "unavailable",
      detailsReason: "identity_mismatch",
      url: "https://github.com/acme/other/pull/42",
    }),
  ]);
  const absent = setup(undefined, {
    host: () => Promise.resolve({ outcome: "absent" }),
  });
  const result4 = await absent.read();
  expect(result4.pullRequests).toEqual({
    availability: "available",
    items: [],
    unavailableThreadIds: [],
  });
});

it("keeps unresolved equal-time lifecycle conflicts unavailable", async () => {
  const { read } = setup({
    thr_a: summary(),
    thr_b: summary({ pr: { number: 42, state: "merged", url: URL } }),
  });
  const result = await read();
  expect(result.pullRequests.items[0]).toMatchObject({
    details: "unavailable",
    detailsReason: "conflict",
    state: "unknown",
  });
});

it.each([
  [() => Promise.resolve({ plugins: [] }), "integration_absent"],
  [
    () =>
      Promise.resolve({
        plugins: [{ enabled: false, id: "github-insight", status: "running" }],
      }),
    "integration_disabled",
  ],
  [
    () =>
      Promise.try(() => {
        throw new Error("permission");
      }),
    "integration_error",
  ],
  [
    () =>
      Promise.resolve({
        plugins: [{ enabled: true, id: "github-insight", status: "error" }],
      }),
    "integration_error",
  ],
] as const)(
  "isolates optional integration availability failures %# and checks only once per refresh",
  async (plugins, reason) => {
    const { read, getMetadata, plugins: detection } = setup(undefined, { plugins });
    const id = "00000000-0000-4000-8000-000000000001";
    await Array.fromAsync(["start", "continue", "finish"] as const, async (step) => {
      const { pullRequests } = await read({ id, step });
      expect(pullRequests.items[0]).toMatchObject({
        details: "unavailable",
        detailsReason: reason,
        state: "open",
      });
    });
    expect(detection).toHaveBeenCalledTimes(1);
    expect(getMetadata).not.toHaveBeenCalled();
    await read({ id: "00000000-0000-4000-8000-000000000002", step: "start" });
    expect(detection).toHaveBeenCalledTimes(2);
  },
);

it("isolates metadata read failures, preserves known counts and re-reads failed/absent metadata next independent refresh", async () => {
  let failed = true;
  const { read, getMetadata, plugins } = setup(
    { thr_a: summary(), thr_b: summary(), thr_none: undefined },
    {
      getMetadata: (id) =>
        Promise.try(() => {
          if (id === "thr_b" && failed) {
            throw new Error("offline");
          }
          return { prSummary: id === "thr_none" ? undefined : summary() };
        }),
    },
  );
  const id = "00000000-0000-4000-8000-000000000001";
  await Array.fromAsync(["start", "continue", "finish"] as const, async (step) => {
    const { pullRequests } = await read({ id, step });
    expect(pullRequests.items[0]).toMatchObject({
      details: "incomplete",
      detailsReason: "metadata_error",
      rich: { checks: { failed: 2 } },
      threadIds: expect.arrayContaining(["thr_a", "thr_b", "thr_none"]),
    });
  });
  expect(getMetadata).toHaveBeenCalledTimes(3);
  expect(plugins).toHaveBeenCalledTimes(1);
  failed = false;
  const result = await read();
  expect(result.pullRequests.items[0]).toMatchObject({
    details: "available",
  });
  expect(getMetadata).toHaveBeenCalledTimes(6);
  expect(plugins).toHaveBeenCalledTimes(2);
});

it("bounds combined thread/environment/metadata retention at 4096 with explicit rich overflow, fixed expiry, early release and next-refresh recovery", async () => {
  const packets = Object.fromEntries(
    Array.from({ length: 1400 }, (_, i) => [`thr_${i}`, summary()]),
  );
  const { read, getMetadata, plugins } = setup(packets);
  const id = "00000000-0000-4000-8000-000000000001";
  const first = await read({ id, step: "start" });
  // 1400 threads + 1400 environments + 1296 summaries.
  expect(getMetadata).toHaveBeenCalledTimes(1296);
  expect(first.pullRequests.items[0]).toMatchObject({
    details: "incomplete",
    detailsReason: "budget_exceeded",
    threadIds: expect.arrayContaining(["thr_0", "thr_1399"]),
  });
  expect(first.pullRequests.items[0]?.threadIds).toHaveLength(1400);
  await read({ id, step: "continue" });
  expect(getMetadata).toHaveBeenCalledTimes(1296);
  expect(plugins).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  const result = await read({ id, step: "continue" });
  expect(result.availability).toBe("unavailable");
  expect(getMetadata).toHaveBeenCalledTimes(1296);
  const result2 = await read();
  expect(result2.pullRequests.items[0]?.details).toBe("available");
  expect(getMetadata).toHaveBeenCalledTimes(2696);
  const other = "00000000-0000-4000-8000-000000000002";
  await read({ id: other, step: "start" });
  await read({ id: other, step: "finish" });
  const result3 = await read({ id: other, step: "continue" });
  expect(result3.availability).toBe("unavailable");
  expect(vi.getTimerCount()).toBe(0);
});

it("shares the global eight-read SDK concurrency limit with optional detection and metadata across simultaneous refreshes", async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const releases: (() => void)[] = [];
  const pause = async () => {
    calls += 1;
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
  const { read } = setup(
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`thr_${i}`, summary()])),
    {
      getMetadata: async () => {
        await pause();
        return { prSummary: summary() };
      },
      onCallRpc: pause,
      plugins: async () => {
        await pause();
        return {
          plugins: [{ enabled: true, id: "github-insight", status: "running" }],
        };
      },
    },
  );
  let done = false;
  const both = Promise.all([
    read({ id: "00000000-0000-4000-8000-000000000001", step: "start" }),
    read({ id: "00000000-0000-4000-8000-000000000002", step: "start" }),
  ]).then(() => {
    done = true;
    return null;
  });
  {
    const runStep = async () => {
      for (const resolve of releases.splice(0)) {
        resolve();
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    for await (const _ of (async function* flushReleases() {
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
  expect(calls).toBe(28);
  expect(peak).toBe(8);
});
