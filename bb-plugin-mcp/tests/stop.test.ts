import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse, makeQueueEntry } from "@get-bb/plugin-sdk/testing";
import { fixture, loopbackFetch } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const input = { operationKey: "stop-1", threadId: "thr_stop" };
type Threads = typeof f.host.bb.sdk.threads;
const deferred = function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = (() => {
    const { promise: pendingPromise, resolve: yes, reject: no } = Promise.withResolvers<T>();
    try {
      resolve = yes;
      reject = no;
    } catch (error) {
      no(error);
    }
    return pendingPromise;
  })();
  return { promise, reject, resolve };
};
const setup = async function setup(options: Parameters<typeof fixture>[1] = {}) {
  f = await fixture(
    {},
    {
      limits: { responseWaitMs: 100, sdkDeadlineMs: 600, ...options.limits },
      now: options.now,
    },
  );
  f.change({ controlEnabled: true });
  const get = vi.fn<Threads["get"]>(() =>
    Promise.try(() =>
      makeThreadResponse({ id: input.threadId, projectId: "proj_a", status: "active" }),
    ),
  );
  const stop = vi.fn<Threads["stop"]>(() =>
    Promise.try(() => ({
      ok: true as const,
      progress: "in-progress" as const,
      status: "stopping" as const,
    })),
  );
  const queue = vi.fn<Threads["queuedMessages"]["list"]>(() => Promise.try(() => []));
  const interactions = vi.fn<Threads["interactions"]["list"]>(() => Promise.try(() => []));
  f.host.harness.sdk.stub("threads.get", get);
  f.host.harness.sdk.stub("threads.stop", stop);
  f.host.harness.sdk.stub("threads.queuedMessages.list", queue);
  f.host.harness.sdk.stub("threads.interactions.list", interactions);
  return {
    credential: await f.token({ scope: "bb.read bb.control" }),
    get,
    interactions,
    queue,
    stop,
  };
};
const call = async function call(credential?: string, changes: object = {}) {
  const result34 = await f.rpc(
    "tools/call",
    {
      arguments: { ...input, ...changes },
      name: "bb_stop_thread",
    },
    credential,
  );
  const result2 = await result34.json();
  return result2.result;
};
const poll = async function poll(operationId: string, credential?: string) {
  const result35 = await f.rpc(
    "tools/call",
    {
      arguments: { operationId },
      name: "bb_get_operation",
    },
    credential,
  );
  const result3 = await result35.json();
  return result3.result;
};
const unavailable = function unavailable(reply: { structuredContent?: unknown }) {
  expect(reply).toMatchObject({
    content: [{ text: "OPERATION_UNAVAILABLE", type: "text" }],
    isError: true,
  });
  expect(reply.structuredContent).toBeUndefined();
};

it("requests an ordinary active-thread stop once without claiming completed work", async () => {
  const { stop, credential } = await setup({ limits: { responseWaitMs: 4000 } });
  const reply = await call(credential);
  expect(reply.structuredContent).toMatchObject({
    observation: { pendingInteraction: false, queuedMessageCount: 0, status: "active" },
    state: "accepted",
    stopRequested: true,
    threadId: input.threadId,
  });
  expect(reply.structuredContent.meaning).toMatch(/not.*complete/u);
  const result4 = await call(credential);
  expect(result4.structuredContent).toEqual(reply.structuredContent);
  const result5 = await poll(reply.structuredContent.operationId);
  expect(result5.structuredContent).toEqual(reply.structuredContent);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop.mock.calls[0][0]).toEqual({ threadId: input.threadId });
  expect(new Set(f.host.harness.inspection.sdk.calls.map((c) => c.path))).toEqual(
    new Set([
      "threads.get",
      "threads.stop",
      "threads.queuedMessages.list",
      "threads.interactions.list",
    ]),
  );
});

it.each(["idle", "error", "stopping", "starting", "pending"] as const)(
  "reports the observed %s state rather than inventing stop completion",
  async (status) => {
    const { get, stop, credential } = await setup();
    get.mockResolvedValue(makeThreadResponse({ id: input.threadId, projectId: "proj_a", status }));
    const reply = await call(credential);
    await expect
      .poll(async () => {
        const result6 = await poll(reply.structuredContent.operationId);
        return result6.structuredContent.observation?.status;
      })
      .toBe(status);
    expect(stop).toHaveBeenCalledTimes(1);
  },
);

it("preserves history, remaining queued input and pending permissions through MCP", async () => {
  const { queue, interactions, credential } = await setup();
  const queued = makeQueueEntry({
    content: [{ mentions: [], text: "Private queued instruction", type: "text" }],
    threadId: input.threadId,
    waitingOn: { kind: "interaction" },
  });
  queue.mockResolvedValue([queued]);
  const approval: Awaited<ReturnType<Threads["interactions"]["list"]>>[number] = {
    createdAt: 1,
    expiresAt: null,
    id: "approval",
    origin: undefined,
    payload: {
      availableDecisions: ["allow_once", "deny"],
      kind: "approval" as const,
      reason: "Private permission",
      subject: {
        itemId: "secret",
        kind: "permission_grant" as const,
        permissions: { fileSystem: { read: ["/private/secret"], write: [] }, network: null },
        toolName: "secret tool",
      },
    },
    providerId: "fixture",
    providerRequestId: "secret",
    providerThreadId: "secret",
    resolution: null,
    resolvedAt: null,
    status: "pending" as const,
    statusReason: null,
    threadId: input.threadId,
    turnId: "private",
  };
  interactions.mockResolvedValue([approval]);
  f.host.harness.sdk.stub("threads.output", () =>
    Promise.try(() => ({ output: "Existing history" })),
  );
  const read = async () => {
    const result36 = await f.rpc("tools/call", {
      arguments: { projectId: "proj_a", threadId: input.threadId },
      name: "bb_get_thread",
    });
    const result7 = await result36.json();
    return result7.result.structuredContent;
  };
  const before = await read();
  const reply = await call(credential);
  await expect
    .poll(async () => {
      const result8 = await poll(reply.structuredContent.operationId);
      return result8.structuredContent.observation;
    })
    .toEqual({
      pendingInteraction: true,
      queuedMessageCount: 1,
      status: "active",
    });
  expect(await read()).toEqual(before);
  expect(before.assistantOutput.text).toBe("Existing history");
  expect(before.pendingInteraction).toBe(true);
  expect(queued.content[0]).toMatchObject({ text: "Private queued instruction" });
  expect(approval.status).toBe("pending");
  expect(JSON.stringify(reply)).not.toMatch(/Private|secret|\/private/u);
  expect(
    f.host.harness.inspection.sdk.calls.every((c) =>
      [
        "threads.get",
        "threads.output",
        "threads.interactions.list",
        "threads.queuedMessages.list",
        "threads.stop",
      ].includes(c.path),
    ),
  ).toBe(true);
});

it("exposes only the planned tools and marks stop as a write", async () => {
  await setup();
  const client = await f.client();
  try {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(8);
    expect(new Set(tools.map((tool) => tool.name))).toEqual(
      new Set([
        "bb_get_operation",
        "bb_get_thread",
        "bb_list_projects",
        "bb_list_providers",
        "bb_list_threads",
        "bb_send_message",
        "bb_start_thread",
        "bb_stop_thread",
      ]),
    );
    const stop =
      tools.find((t) => t.name === "bb_stop_thread") ?? missingValue("Expected a non-null value");
    expect(stop.annotations).toMatchObject({
      destructiveHint: true,
      idempotentHint: true,
      readOnlyHint: false,
    });
    expect(stop.description).toMatch(/does not delete queued input or approve/u);
  } finally {
    await client.close();
  }
  expect(f.host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
});

it.each([
  { threadId: "" },
  { threadId: "x".repeat(201) },
  { operationKey: "" },
  { operationKey: "bad key" },
  { operationKey: "x".repeat(129) },
  { projectId: "proj_a" },
  { deleteQueue: true },
  { permissionMode: "full" },
  { decision: "allow_once" },
  { mode: "force" },
  { signal: {} },
  { message: "override" },
])("rejects invalid or extra fields before a BB call: %j", async (changes) => {
  const { get, stop, credential } = await setup();
  const result9 = await call(credential, changes);
  expect(result9.isError).toBe(true);
  expect(get).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

it.each(["bb.read", "bb.control", ""])("denies missing scope: %s", async (scope) => {
  const { get, stop } = await setup();
  const reply = await f.rpc(
    "tools/call",
    { arguments: input, name: "bb_stop_thread" },
    await f.token({ scope }),
  );
  if (scope === "bb.read") {
    const result37 = await reply.json();
    unavailable(result37.result);
  } else {
    expect(reply.status).toBe(403);
  }
  expect(get).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

it.each(["missing", "outside", "projectless", "deleted", "wrong-id"])(
  "direct IDs cannot bypass thread access: %s",
  async (kind) => {
    const { get, stop, credential } = await setup();
    if (kind === "missing") {
      get.mockRejectedValue(new Error("Private missing detail"));
    } else {
      const projectId = kind === "projectless" ? "" : "proj_a";
      get.mockResolvedValue(
        makeThreadResponse({
          deletedAt: kind === "deleted" ? 1 : null,
          id: kind === "wrong-id" ? "thr_other" : input.threadId,
          projectId: kind === "outside" ? "proj_personal" : projectId,
        }),
      );
    }
    const reply = await call(credential);
    unavailable(reply);
    expect(JSON.stringify(reply)).not.toMatch(/Private|proj_personal|thr_other/u);
    expect(stop).not.toHaveBeenCalled();
  },
);

it.each(["mode", "control", "owner", "remote", "move", "expiry"])(
  "rechecks policy and membership immediately before stop: %s",
  async (kind) => {
    const { get, stop, credential } = await setup();
    let reads = 0;
    get.mockImplementation(() =>
      Promise.try(() => {
        if ((reads += 1) === 2) {
          if (kind === "mode") {
            f.change({ authMode: "cloudflare-access" });
          }
          if (kind === "control") {
            f.change({ controlEnabled: false });
          }
          if (kind === "owner") {
            f.change({ owner: "other" });
          }
          if (kind === "remote") {
            f.change({ remoteEnabled: false });
          }
          if (kind === "expiry") {
            vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
          }
        }
        return makeThreadResponse({
          id: input.threadId,
          projectId: reads >= 2 && kind === "move" ? "proj_elsewhere" : "proj_a",
        });
      }),
    );
    try {
      unavailable(await call(credential));
    } finally {
      vi.restoreAllMocks();
    }
    expect(stop).not.toHaveBeenCalled();
  },
);

it.each(["personal", "control", "owner", "remote", "move", "deleted"])(
  "cached stops and operation status still require current access: %s",
  async (kind) => {
    const { get, stop, credential } = await setup();
    const reply = await call(credential);
    const { operationId } = reply.structuredContent;
    if (kind === "personal") {
      get.mockResolvedValue(makeThreadResponse({ id: input.threadId, projectId: "proj_personal" }));
    }
    if (kind === "control") {
      f.change({ controlEnabled: false });
    }
    if (kind === "owner") {
      f.change({ owner: "other" });
    }
    if (kind === "remote") {
      f.change({ remoteEnabled: false });
    }
    if (kind === "move" || kind === "deleted") {
      get.mockResolvedValue(
        makeThreadResponse({
          deletedAt: kind === "deleted" ? 1 : null,
          id: input.threadId,
          projectId: kind === "move" ? "proj_elsewhere" : "proj_a",
        }),
      );
    }
    if (kind === "owner" || kind === "remote") {
      const result10 = await f.rpc(
        "tools/call",
        { arguments: input, name: "bb_stop_thread" },
        credential,
      );
      expect(result10.status).toBe(kind === "remote" ? 503 : 401);
      const result11 = await f.rpc(
        "tools/call",
        { arguments: { operationId }, name: "bb_get_operation" },
        credential,
      );
      expect(result11.status).toBe(kind === "remote" ? 503 : 401);
    } else {
      unavailable(await call(credential));
      const view = await poll(operationId);
      if (kind === "control") {
        expect(view.structuredContent.state).toBe("accepted");
      } else {
        unavailable(view);
      }
    }
    expect(stop).toHaveBeenCalledTimes(1);
  },
);

it("concurrent retries share one stop identity; changed target conflicts", async () => {
  const { get, stop, credential } = await setup();
  const work = deferred<{ ok: true; progress: "in-progress"; status: "stopping" }>();
  stop.mockImplementation(() => work.promise);
  const replies = await Promise.all(Array.from({ length: 6 }, () => call(credential)));
  const { operationId } = replies[0].structuredContent;
  expect(
    replies.every(
      (r) =>
        r.structuredContent.operationId === operationId && r.structuredContent.state === "pending",
    ),
  ).toBe(true);
  const result12 = await call(credential, { threadId: "  thr_stop  " });
  expect(result12.structuredContent.operationId).toBe(operationId);
  get.mockImplementation(({ threadId }) =>
    Promise.try(() => makeThreadResponse({ id: threadId, projectId: "proj_a" })),
  );
  const result13 = await call(credential, { threadId: "thr_other" });
  expect(result13.content[0].text).toBe("OPERATION_CONFLICT");
  work.resolve({ ok: true, progress: "in-progress", status: "stopping" });
  await expect
    .poll(async () => {
      const result14 = await poll(operationId);
      return result14.structuredContent.state;
    })
    .toBe("accepted");
  expect(stop).toHaveBeenCalledTimes(1);
});

it("start, send and stop have separate tool/key identities", async () => {
  const { get, stop, credential } = await setup();
  get.mockImplementation(({ threadId }) =>
    Promise.try(() => makeThreadResponse({ id: threadId, projectId: "proj_a" })),
  );
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", () =>
    Promise.try(() => ({
      model: "fixture",
      permissionMode: "auto",
      providerId: "fixture",
      reasoningLevel: "medium",
      serviceTier: "default",
    })),
  );
  f.host.harness.sdk.stub("threads.spawn", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
  );
  f.host.harness.sdk.stub("threads.send", () =>
    Promise.try(() => ({ delivery: "sent", ok: true })),
  );
  const ids: string[] = [];
  await Array.fromAsync(
    [
      ["bb_start_thread", { projectId: "proj_a", prompt: "Fixture" }],
      ["bb_send_message", { message: "Fixture", threadId: input.threadId }],
      ["bb_stop_thread", { threadId: input.threadId }],
    ] as const,
    async ([name, args]) => {
      const result38 = await f.rpc(
        "tools/call",
        {
          arguments: { ...args, operationKey: input.operationKey },
          name,
        },
        credential,
      );
      const result15 = await result38.json();
      const result = result15.result.structuredContent;
      ids.push(result.operationId);
      if (name !== "bb_stop_thread") {
        expect(result).not.toHaveProperty("stopRequested");
      }
    },
  );
  expect(new Set(ids).size).toBe(3);
  expect(stop).toHaveBeenCalledTimes(1);
});

it("BB errors remain unknown, bounded and protected from another stop", async () => {
  const { stop, credential } = await setup();
  stop.mockRejectedValue(new Error("Private BB rejection or connection loss"));
  const reply = await call(credential);
  expect(reply.structuredContent).toMatchObject({
    code: "BB_OUTCOME_UNKNOWN",
    observation: null,
    state: "unknown",
    stopRequested: null,
  });
  expect(JSON.stringify(reply)).not.toMatch(/Private/u);
  const result16 = await call(credential);
  expect(result16.structuredContent).toEqual(reply.structuredContent);
  const result17 = await poll(reply.structuredContent.operationId);
  expect(result17.structuredContent).toEqual(reply.structuredContent);
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each(["queue", "interaction", "membership"])(
  "keeps stop acknowledgement when %s observations fail",
  async (kind) => {
    const { get, queue, interactions, credential } = await setup();
    if (kind === "queue") {
      queue.mockRejectedValue(new Error("Private queue"));
    }
    if (kind === "interaction") {
      interactions.mockRejectedValue(new Error("Private approval"));
    }
    if (kind === "membership") {
      get
        .mockResolvedValueOnce(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }))
        .mockResolvedValueOnce(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }))
        .mockRejectedValueOnce(new Error("Private read failure"));
    }
    const reply = await call(credential);
    expect(reply.structuredContent).toMatchObject({
      observation: null,
      state: "accepted",
      stopRequested: true,
    });
    expect(JSON.stringify(reply)).not.toMatch(/Private/u);
  },
);

it("keeps acknowledgement while slow observations time out without a second stop", async () => {
  const { queue, stop, credential } = await setup({ limits: { sdkDeadlineMs: 100 } });
  const work = deferred<Awaited<ReturnType<Threads["queuedMessages"]["list"]>>>();
  queue.mockImplementation(() => work.promise);
  const reply = await call(credential);
  expect(reply.structuredContent).toMatchObject({
    observation: null,
    state: "accepted",
    stopRequested: true,
  });
  await (() => {
    const { promise: pendingPromise2, resolve, reject: fail2 } = Promise.withResolvers();
    try {
      setTimeout(resolve, 150);
    } catch (error) {
      fail2(error);
    }
    return pendingPromise2;
  })();
  const result18 = await poll(reply.structuredContent.operationId);
  expect(result18.structuredContent.observation).toBeNull();
  const result19 = await call(credential);
  expect(result19.structuredContent.state).toBe("accepted");
  work.resolve([]);
  expect(stop).toHaveBeenCalledTimes(1);
});

it("deadline remains inspectable and a late stop reply can establish acceptance", async () => {
  const { stop, credential } = await setup({ limits: { sdkDeadlineMs: 100 } });
  const work = deferred<{ ok: true; progress: "in-progress"; status: "stopping" }>();
  stop.mockImplementation(() => work.promise);
  const reply = await call(credential);
  expect(reply.structuredContent).toMatchObject({
    observation: null,
    state: "pending",
    stopRequested: null,
  });
  const { operationId } = reply.structuredContent;
  await expect
    .poll(async () => {
      const result20 = await poll(operationId);
      return result20.structuredContent.state;
    })
    .toBe("unknown");
  const result21 = await call(credential);
  expect(result21.structuredContent.state).toBe("unknown");
  work.resolve({ ok: true, progress: "in-progress", status: "stopping" });
  await expect
    .poll(async () => {
      const result22 = await poll(operationId);
      return result22.structuredContent.state;
    })
    .toBe("accepted");
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "reload/crash protects unresolved stop without replay: %s",
  async (crash) => {
    const { stop, credential } = await setup();
    const work = deferred<{ ok: true; progress: "in-progress"; status: "stopping" }>();
    stop.mockImplementation(() => work.promise);
    const reply = await call(credential);
    await f.restart(crash);
    f.host.harness.sdk.stub("threads.get", () =>
      Promise.try(() => makeThreadResponse({ id: input.threadId, projectId: "proj_a" })),
    );
    const result23 = await call(credential);
    expect(result23.structuredContent.state).toBe("unknown");
    work.resolve({ ok: true, progress: "in-progress", status: "stopping" });
    await (() => {
      const { promise: pendingPromise3, resolve, reject: fail3 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 30);
      } catch (error) {
        fail3(error);
      }
      return pendingPromise3;
    })();
    const result24 = await poll(reply.structuredContent.operationId);
    expect(result24.structuredContent.state).toBe("unknown");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(f.host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  },
);

it.each([false, true])(
  "disconnect does not repeat a stop or dispatch after pre-stop loss: %s",
  async (dispatched) => {
    const { get, stop, credential } = await setup({ limits: { responseWaitMs: 2000 } });
    const work = deferred<{ ok: true; progress: "in-progress"; status: "stopping" }>();
    const ready = deferred<ReturnType<typeof makeThreadResponse>>();
    if (dispatched) {
      stop.mockImplementation(() => work.promise);
    } else {
      get
        .mockResolvedValueOnce(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }))
        .mockImplementationOnce(() => ready.promise);
    }
    const controller = new AbortController();
    const request = loopbackFetch(`${f.local}/mcp`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: input, name: "bb_stop_thread" },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        host: "mcp.example.org",
      },
      method: "POST",
      signal: controller.signal,
    }).catch(() => null);
    await expect
      .poll(() => (dispatched ? stop.mock.calls.length : get.mock.calls.length))
      .toBe(dispatched ? 1 : 2);
    controller.abort();
    await request;
    await (() => {
      const { promise: pendingPromise4, resolve, reject: fail4 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 20);
      } catch (error) {
        fail4(error);
      }
      return pendingPromise4;
    })();
    const reply = await call(credential);
    expect(reply.structuredContent.state).toBe(dispatched ? "unknown" : "failed");
    if (dispatched) {
      work.resolve({ ok: true, progress: "in-progress", status: "stopping" });
      await expect
        .poll(async () => {
          const result25 = await poll(reply.structuredContent.operationId);
          return result25.structuredContent.state;
        })
        .toBe("accepted");
      expect(stop).toHaveBeenCalledTimes(1);
    } else {
      ready.resolve(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }));
      await (() => {
        const { promise: pendingPromise5, resolve, reject: fail5 } = Promise.withResolvers();
        try {
          setTimeout(resolve, 20);
        } catch (error) {
          fail5(error);
        }
        return pendingPromise5;
      })();
      expect(stop).not.toHaveBeenCalled();
    }
  },
);

it("lost accepted replies survive restart without another stop", async () => {
  const { stop, credential } = await setup({ limits: { responseWaitMs: 4000 } });
  const reply = await call(credential);
  await f.restart();
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: input.threadId, projectId: "proj_a" })),
  );
  const result26 = await call(credential);
  expect(result26.structuredContent).toEqual(reply.structuredContent);
  const result27 = await poll(reply.structuredContent.operationId);
  expect(result27.structuredContent).toEqual(reply.structuredContent);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(f.host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
});

it("unresolved stops do not expire and ledger capacity safely refuses new keys", async () => {
  let now = 1000;
  const { stop, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
  stop.mockRejectedValue(new Error("Uncertain outcome"));
  const reply = await call(credential);
  now += 365 * 24 * 60 * 60 * 1000;
  const result28 = await call(credential);
  expect(result28.structuredContent.operationId).toBe(reply.structuredContent.operationId);
  const result29 = await call(credential, { operationKey: "new-key" });
  expect(result29.content[0].text).toBe("LEDGER_FULL");
  expect(stop).toHaveBeenCalledTimes(1);
});

it("completed stop keys remain protected for at least 24 hours", async () => {
  let now = 1000;
  const { stop, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
  const reply = await call(credential);
  now += 24 * 60 * 60 * 1000;
  const result30 = await call(credential);
  expect(result30.structuredContent.operationId).toBe(reply.structuredContent.operationId);
  const result31 = await call(credential, { operationKey: "new-key" });
  expect(result31.content[0].text).toBe("LEDGER_FULL");
  expect(stop).toHaveBeenCalledTimes(1);
});

it("preserves the shared absolute response deadline with slow membership reads", async () => {
  const { get, stop, credential } = await setup({
    limits: { responseWaitMs: 4000, sdkDeadlineMs: 30_000 },
  });
  const work = deferred<{ ok: true; progress: "in-progress"; status: "stopping" }>();
  stop.mockImplementation(() => work.promise);
  let reads = 0;
  get.mockImplementation(async () => {
    let delay;
    if ((reads += 1) === 1) {
      delay = 2400 as const;
    } else if (reads === 3) {
      delay = 500 as const;
    } else {
      delay = 0 as const;
    }
    await (() => {
      const { promise: pendingPromise6, resolve, reject: fail6 } = Promise.withResolvers();
      try {
        setTimeout(resolve, delay);
      } catch (error) {
        fail6(error);
      }
      return pendingPromise6;
    })();
    return makeThreadResponse({ id: input.threadId, projectId: "proj_a" });
  });
  const started = Date.now();
  const reply = await call(credential);
  expect(reply.structuredContent.state).toBe("pending");
  expect(Date.now() - started).toBeLessThan(4200);
  work.resolve({ ok: true, progress: "in-progress", status: "stopping" });
  await expect
    .poll(async () => {
      const result32 = await poll(reply.structuredContent.operationId);
      return result32.structuredContent.state;
    })
    .toBe("accepted");
}, 10_000);

it("observation deadlines keep unresponsive SDK read slots occupied until settlement", async () => {
  const { queue, interactions, stop, credential } = await setup({ limits: { sdkDeadlineMs: 50 } });
  const queues = Array.from({ length: 4 }, () =>
    deferred<Awaited<ReturnType<Threads["queuedMessages"]["list"]>>>(),
  );
  const approvals = Array.from({ length: 4 }, () =>
    deferred<Awaited<ReturnType<Threads["interactions"]["list"]>>>(),
  );
  for (const q of queues) {
    queue.mockImplementationOnce(() => q.promise);
  }
  for (const a of approvals) {
    interactions.mockImplementationOnce(() => a.promise);
  }
  await Array.fromAsync(
    Array.from({ length: 4 }, (_, index) => index),
    async (i) => {
      await call(credential, { operationKey: `busy-${i}` });
      await (() => {
        const { promise: pendingPromise7, resolve, reject: fail7 } = Promise.withResolvers();
        try {
          setTimeout(resolve, 60);
        } catch (error) {
          fail7(error);
        }
        return pendingPromise7;
      })();
    },
  );
  unavailable(await call(credential, { operationKey: "blocked" }));
  expect(stop).toHaveBeenCalledTimes(4);
  for (const q of queues) {
    q.resolve([]);
  }
  for (const a of approvals) {
    a.resolve([]);
  }
  await (() => {
    const { promise: pendingPromise8, resolve, reject: fail8 } = Promise.withResolvers();
    try {
      setTimeout(resolve, 20);
    } catch (error) {
      fail8(error);
    }
    return pendingPromise8;
  })();
  const result33 = await call(credential, { operationKey: "after-settlement" });
  expect(result33.structuredContent.state).toBe("accepted");
});
