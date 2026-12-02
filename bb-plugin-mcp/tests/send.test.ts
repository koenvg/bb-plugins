import { fail as missingValue } from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse, makeQueueEntry } from "@get-bb/plugin-sdk/testing";
import { fixture, loopbackFetch } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const input = { message: "Synthetic follow-up", operationKey: "send-1", threadId: "thr_followup" };

type SendResult = Awaited<ReturnType<typeof f.host.bb.sdk.threads.send>>;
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
    { limits: { responseWaitMs: 80, sdkDeadlineMs: 600, ...options.limits }, now: options.now },
  );
  f.change({ controlEnabled: true });
  const get = vi.fn<typeof f.host.bb.sdk.threads.get>(() =>
    Promise.try(() => makeThreadResponse({ id: input.threadId, projectId: "proj_a" })),
  );
  const send = vi.fn<typeof f.host.bb.sdk.threads.send>(() =>
    Promise.try(() => ({
      delivery: "sent",
      messageSequence: null,
      ok: true,
    })),
  );
  f.host.harness.sdk.stub("threads.get", get);
  f.host.harness.sdk.stub("threads.send", send);
  return { credential: await f.token({ scope: "bb.read bb.control" }), get, send };
};
const restart = async function restart(crash = false) {
  await f.restart(crash);
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: input.threadId, projectId: "proj_a" })),
  );
};
const call = async function call(credential?: string, changes: object = {}) {
  const result39 = await f.rpc(
    "tools/call",
    { arguments: { ...input, ...changes }, name: "bb_send_message" },
    credential,
  );
  const result2 = await result39.json();
  return result2.result;
};
const poll = async function poll(operationId: string, credential?: string) {
  const result40 = await f.rpc(
    "tools/call",
    { arguments: { operationId }, name: "bb_get_operation" },
    credential,
  );
  const result3 = await result40.json();
  return result3.result;
};
const unavailable = function unavailable(reply: { structuredContent?: unknown }) {
  expect(reply).toMatchObject({
    content: [{ text: "OPERATION_UNAVAILABLE", type: "text" }],
    isError: true,
  });
  expect(reply.structuredContent).toBeUndefined();
};
it("sends an idle instruction once and inspects acceptance without claiming completed work", async () => {
  f = await fixture();
  f.change({ controlEnabled: true });
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() =>
      makeThreadResponse({ id: input.threadId, projectId: "proj_a", status: "idle" }),
    ),
  );
  const send = vi.fn<typeof f.host.bb.sdk.threads.send>(() =>
    Promise.try(() => ({
      delivery: "sent",
      messageSequence: null,
      ok: true,
    })),
  );
  f.host.harness.sdk.stub("threads.send", send);
  const credential = await f.token({ scope: "bb.read bb.control" });
  const sendFixtureMessage = async () => {
    const result41 = await f.rpc(
      "tools/call",
      { arguments: input, name: "bb_send_message" },
      credential,
    );
    const result4 = await result41.json();
    return result4.result;
  };
  const reply = await sendFixtureMessage();
  expect(reply.structuredContent).toMatchObject({
    delivery: "sent",
    state: "accepted",
    threadId: input.threadId,
    waitingOn: null,
  });
  expect(reply.structuredContent.meaning).toMatch(/not complete/u);
  const result5 = await sendFixtureMessage();
  expect(result5.structuredContent).toEqual(reply.structuredContent);
  const { operationId } = reply.structuredContent;
  const result6 = await f.rpc("tools/call", {
    arguments: { operationId },
    name: "bb_get_operation",
  });
  const operationBody = await result6.json();
  expect(operationBody.result.structuredContent).toEqual(reply.structuredContent);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toEqual({
    input: [{ mentions: [], text: input.message, type: "text" }],
    mode: "auto",
    threadId: input.threadId,
  });
  expect(new Set(f.host.harness.inspection.sdk.calls.map((sdkCall) => sdkCall.path))).toEqual(
    new Set(["threads.get", "threads.send"]),
  );
});

it.each([
  [null, "active"],
  [{ kind: "thread-busy" }, "active"],
  [{ kind: "plugin", pluginId: "dispatch-rule", reason: "Private rule detail" }, "idle"],
  [{ kind: "interaction" }, "idle"],
  [{ hostName: "private-host", kind: "host-offline" }, "idle"],
  [{ kind: "provisioning" }, "idle"],
  [{ kind: "time" }, "idle"],
] as const)(
  "reports queued/deferred input without retry or completion: %j",
  async (waitingOn, status) => {
    const { get, send, credential } = await setup();
    get.mockResolvedValue(makeThreadResponse({ id: input.threadId, projectId: "proj_a", status }));
    send.mockResolvedValue({
      delivery: "queued",
      ok: true,
      queuedMessage: makeQueueEntry({
        content: [{ mentions: [], text: "Private queue copy", type: "text" }],
        threadId: input.threadId,
        waitingOn,
      }),
    });
    const result = await call(credential);
    expect(result.structuredContent).toMatchObject({
      delivery: "queued",
      state: "accepted",
      waitingOn: waitingOn?.kind ?? null,
    });
    expect(result.structuredContent.meaning).toMatch(/queued.*not complete/u);
    expect(JSON.stringify(result)).not.toMatch(/Private|private-host|dispatch-rule/u);
    await restart();
    const result7 = await poll(result.structuredContent.operationId);
    expect(result7.structuredContent).toEqual(result.structuredContent);
    const result8 = await call(credential);
    expect(result8.structuredContent).toEqual(result.structuredContent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  },
);

it("uses BB auto behavior when active input is sent rather than queued", async () => {
  const { get, send, credential } = await setup();
  get.mockResolvedValue(
    makeThreadResponse({ id: input.threadId, projectId: "proj_a", status: "active" }),
  );
  const result9 = await call(credential);
  expect(result9.structuredContent).toMatchObject({
    delivery: "sent",
    state: "accepted",
  });
  expect(send.mock.calls[0][0].mode).toBe("auto");
});

it("advertises a strict text-only write with costs and leaves pending approvals in BB", async () => {
  const { send, credential } = await setup();
  const client = await f.client();
  try {
    const { tools } = await client.listTools();
    const tool =
      tools.find((t) => t.name === "bb_send_message") ?? missingValue("Expected a non-null value");
    expect(tool.annotations).toEqual({
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    });
    expect(
      Object.keys(
        tool.inputSchema.properties ?? missingValue("Expected tool.inputSchema.properties"),
      ),
    ).toEqual(["threadId", "message", "operationKey"]);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.description).toMatch(/code.*external actions.*provider costs/u);
    expect(tool.description).toMatch(/Pending approvals remain in BB/u);
    expect(tools.map((t) => t.name)).toContain("bb_stop_thread");
  } finally {
    await client.close();
  }
  await call(credential);
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    f.host.harness.inspection.sdk.calls.every((c) =>
      ["threads.get", "threads.send"].includes(c.path),
    ),
  ).toBe(true);
});

it.each([
  { message: "" },
  { message: " \n " },
  { message: "x".repeat(32_769) },
  { message: "😀".repeat(8193) },
  { threadId: "" },
  { threadId: "x".repeat(201) },
  { operationKey: "" },
  { operationKey: "x".repeat(129) },
  { operationKey: "bad key" },
  { permissionMode: "full" },
  { model: "override" },
  { providerId: "override" },
  { reasoningLevel: "high" },
  { serviceTier: "override" },
  { mode: "steer" },
  { sendAt: 1 },
  { input: [] },
  { environment: {} },
  { signal: {} },
  { pluginSubmission: {} },
  { executionInputSources: {} },
  { projectId: "proj_a" },
])("rejects invalid and privileged input before a BB call: %j", async (changes) => {
  const { send, get, credential } = await setup();
  const result10 = await call(credential, changes);
  expect(result10.isError).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

it("accepts the 32 KiB UTF-8 boundary and preserves message whitespace", async () => {
  const { send, credential } = await setup();
  const message = `${" 😀".repeat(6553)}abc`;
  expect(Buffer.byteLength(message)).toBe(32_768);
  const result11 = await call(credential, { message });
  expect(result11.structuredContent.state).toBe("accepted");
  expect(send.mock.calls[0][0].input).toEqual([{ mentions: [], text: message, type: "text" }]);
});

it("concurrent duplicates share identity, normalized IDs replay, and changed text/target conflicts", async () => {
  const { send, get, credential } = await setup();
  const work = deferred<SendResult>();
  send.mockImplementation(() => work.promise);
  const results = await Promise.all(Array.from({ length: 6 }, () => call(credential)));
  const { operationId } = results[0].structuredContent;
  expect(
    results.every(
      (r) =>
        r.structuredContent.operationId === operationId && r.structuredContent.state === "pending",
    ),
  ).toBe(true);
  const result12 = await call(credential, { threadId: `  ${input.threadId} ` });
  expect(result12.structuredContent.operationId).toBe(operationId);
  const result13 = await call(credential, { message: `${input.message} ` });
  expect(result13.content[0].text).toBe("OPERATION_CONFLICT");
  get.mockImplementation(({ threadId }) =>
    Promise.try(() => makeThreadResponse({ id: threadId, projectId: "proj_a" })),
  );
  const result14 = await call(credential, { threadId: "thr_other" });
  expect(result14.content[0].text).toBe("OPERATION_CONFLICT");
  work.resolve({ delivery: "sent", messageSequence: null, ok: true });
  await expect
    .poll(async () => {
      const result15 = await poll(operationId);
      return result15.structuredContent.state;
    })
    .toBe("accepted");
  expect(send).toHaveBeenCalledTimes(1);
});

it("the same key has separate start and send identities", async () => {
  const { get, send, credential } = await setup();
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
  get.mockImplementation(({ threadId }) =>
    Promise.try(() => makeThreadResponse({ id: threadId, projectId: "proj_a" })),
  );
  const result42 = await f.rpc(
    "tools/call",
    {
      arguments: { operationKey: input.operationKey, projectId: "proj_a", prompt: "Fixture" },
      name: "bb_start_thread",
    },
    credential,
  );
  const result16 = await result42.json();
  const start = result16.result;
  const message = await call(credential);
  expect(message.structuredContent.operationId).not.toBe(start.structuredContent.operationId);
  expect(start.structuredContent).not.toHaveProperty("delivery");
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["bb.read", "bb.control", ""])(
  "denies missing scope %s before membership/dispatch",
  async (scope) => {
    const { send, get } = await setup();
    const response = await f.rpc(
      "tools/call",
      { arguments: input, name: "bb_send_message" },
      await f.token({ scope }),
    );
    if (scope === "bb.read") {
      const result43 = await response.json();
      unavailable(result43.result);
    } else {
      expect(response.status).toBe(403);
    }
    expect(send).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  },
);

it.each([{ controlEnabled: false }, { remoteEnabled: false }, { owner: "other" }])(
  "denies live local access removal before any BB read: %j",
  async (change) => {
    const { send, get, credential } = await setup();
    f.change(change);
    const response = await f.rpc(
      "tools/call",
      { arguments: input, name: "bb_send_message" },
      credential,
    );
    if (change.controlEnabled === false) {
      const result44 = await response.json();
      unavailable(result44.result);
    } else {
      expect(response.status).toBe(change.remoteEnabled === false ? 503 : 401);
    }
    expect(send).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  },
);

it.each(["outside", "missing", "deleted", "projectless"])(
  "direct IDs do not bypass membership: %s",
  async (kind) => {
    const { get, send, credential } = await setup();
    if (kind === "missing") {
      get.mockRejectedValue(new Error("Private missing detail"));
    } else {
      const projectId = kind === "projectless" ? "" : "proj_a";
      get.mockResolvedValue(
        makeThreadResponse({
          deletedAt: kind === "deleted" ? 1 : null,
          id: input.threadId,
          projectId: kind === "outside" ? "proj_personal" : projectId,
        }),
      );
    }
    const result = await call(credential);
    unavailable(result);
    expect(JSON.stringify(result)).not.toMatch(/Private|proj_personal/u);
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["remote", "control", "owner", "expiry", "move"])(
  "rechecks access and membership immediately before dispatch: %s",
  async (kind) => {
    const { get, send, credential } = await setup();
    let reads = 0;
    get.mockImplementation(() =>
      Promise.try(() => {
        reads += 1;
        if (reads === 2) {
          if (kind === "remote") {
            f.change({ remoteEnabled: false });
          }
          if (kind === "control") {
            f.change({ controlEnabled: false });
          }
          if (kind === "owner") {
            f.change({ owner: "other" });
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
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["project", "control", "move", "deleted"])(
  "does not expose cached results after current access changes: %s",
  async (kind) => {
    const { get, send, credential } = await setup();
    const result = await call(credential);
    const { operationId } = result.structuredContent;
    if (kind === "project") {
      get.mockResolvedValue(makeThreadResponse({ id: input.threadId, projectId: "proj_personal" }));
    }
    if (kind === "control") {
      f.change({ controlEnabled: false });
    }
    if (kind === "move") {
      get.mockResolvedValue(
        makeThreadResponse({ id: input.threadId, projectId: "proj_elsewhere" }),
      );
    }
    if (kind === "deleted") {
      get.mockResolvedValue(
        makeThreadResponse({ deletedAt: 1, id: input.threadId, projectId: "proj_a" }),
      );
    }
    unavailable(await call(credential));
    const view = await poll(operationId);
    if (kind === "control") {
      expect(view.structuredContent.state).toBe("accepted");
    } else {
      unavailable(view);
    }
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each(["BB rejection", "connection loss", "uncertain dispatch"])(
  "protects errors after invoking send without unsafe retries: %s",
  async (reason) => {
    const { send, credential } = await setup();
    send.mockRejectedValue(new Error(`${reason} private message`));
    const result = await call(credential);
    expect(result.structuredContent).toMatchObject({
      code: "BB_OUTCOME_UNKNOWN",
      delivery: null,
      state: "unknown",
      threadId: input.threadId,
    });
    expect(result.structuredContent.meaning).toMatch(/Inspect BB/u);
    expect(JSON.stringify(result)).not.toMatch(/private message/u);
    const result17 = await call(credential);
    expect(result17.structuredContent).toEqual(result.structuredContent);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it("a pending send hits its deadline, remains inspectable, and can record a late known result", async () => {
  const { send, credential } = await setup({ limits: { sdkDeadlineMs: 100 } });
  const work = deferred<SendResult>();
  send.mockImplementation(() => work.promise);
  const result = await call(credential);
  expect(result.structuredContent.state).toBe("pending");
  const { operationId } = result.structuredContent;
  await expect
    .poll(async () => {
      const result18 = await poll(operationId);
      return result18.structuredContent.state;
    })
    .toBe("unknown");
  const result19 = await call(credential);
  expect(result19.structuredContent.state).toBe("unknown");
  work.resolve({ delivery: "sent", messageSequence: null, ok: true });
  await expect
    .poll(async () => {
      const result20 = await poll(operationId);
      return result20.structuredContent.delivery;
    })
    .toBe("sent");
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "reload/crash keeps unknown input protected with no replay: crash=%s",
  async (crash) => {
    const { send, credential } = await setup();
    const work = deferred<SendResult>();
    send.mockImplementation(() => work.promise);
    const result = await call(credential);
    expect(result.structuredContent.state).toBe("pending");
    await restart(crash);
    const { operationId } = result.structuredContent;
    const result21 = await poll(operationId);
    expect(result21.structuredContent.state).toBe("unknown");
    const result22 = await call(credential);
    expect(result22.structuredContent.state).toBe("unknown");
    work.resolve({ delivery: "sent", messageSequence: null, ok: true });
    await (() => {
      const { promise: pendingPromise2, resolve, reject: fail2 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 20);
      } catch (error) {
        fail2(error);
      }
      return pendingPromise2;
    })();
    const result23 = await poll(operationId);
    expect(result23.structuredContent.state).toBe("unknown");
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  },
);

it("a reload during pre-dispatch membership cannot submit from the old generation", async () => {
  const { get, send, credential } = await setup();
  const ready = deferred<ReturnType<typeof makeThreadResponse>>();
  get
    .mockResolvedValueOnce(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }))
    .mockImplementationOnce(() => ready.promise);
  const result = await call(credential);
  expect(result.structuredContent.state).toBe("pending");
  await restart(true);
  ready.resolve(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }));
  await (() => {
    const { promise: pendingPromise3, resolve, reject: fail3 } = Promise.withResolvers();
    try {
      setTimeout(resolve, 20);
    } catch (error) {
      fail3(error);
    }
    return pendingPromise3;
  })();
  const result24 = await poll(result.structuredContent.operationId);
  expect(result24.structuredContent.state).toBe("unknown");
  expect(send).not.toHaveBeenCalled();
});

it("a failed pre-dispatch membership read is confirmed failed, not retried", async () => {
  const { get, send, credential } = await setup();
  get.mockRejectedValueOnce(new Error("No dispatch"));
  unavailable(await call(credential));
  get
    .mockResolvedValueOnce(makeThreadResponse({ id: input.threadId, projectId: "proj_a" }))
    .mockRejectedValueOnce(new Error("No dispatch"));
  const result = await call(credential);
  expect(result.structuredContent).toMatchObject({
    code: "MESSAGE_NOT_DISPATCHED",
    delivery: null,
    state: "failed",
  });
  expect(result.structuredContent.meaning).toMatch(/No message was dispatched/u);
  const result25 = await call(credential);
  expect(result25.structuredContent.state).toBe("failed");
  expect(send).not.toHaveBeenCalled();
});

it("unresolved send keys remain protected at capacity and after one year/restart", async () => {
  let now = 1000;
  const { send, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
  send.mockRejectedValue(new Error("Unknown"));
  const result = await call(credential);
  now += 365 * 24 * 60 * 60 * 1000;
  const result26 = await call(credential);
  expect(result26.structuredContent.operationId).toBe(result.structuredContent.operationId);
  const result27 = await call(credential, { operationKey: "new-key" });
  expect(result27.content[0].text).toBe("LEDGER_FULL");
  await restart();
  const result28 = await call(credential);
  expect(result28.structuredContent.state).toBe("unknown");
  expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
});

it.each([false, true])(
  "disconnect protects input and does not stop work: dispatched=%s",
  async (dispatched) => {
    const { get, send, credential } = await setup({ limits: { responseWaitMs: 2000 } });
    const work = deferred<SendResult>();
    const ready = deferred<ReturnType<typeof makeThreadResponse>>();
    if (dispatched) {
      send.mockImplementation(() => work.promise);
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
        params: { arguments: input, name: "bb_send_message" },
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
      .poll(() => (dispatched ? send.mock.calls.length : get.mock.calls.length))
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
    const replay = await call(credential);
    expect(replay.structuredContent.state).toBe(dispatched ? "unknown" : "failed");
    if (dispatched) {
      work.resolve({ delivery: "sent", messageSequence: null, ok: true });
      await expect
        .poll(async () => {
          const result29 = await poll(replay.structuredContent.operationId);
          return result29.structuredContent.state;
        })
        .toBe("accepted");
      expect(send).toHaveBeenCalledTimes(1);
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
      expect(send).not.toHaveBeenCalled();
    }
    expect(f.host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  },
);

it("a lost accepted reply stays inspectable after restart with no second send", async () => {
  const { send, credential } = await setup();
  const discarded = await call(credential);
  await restart();
  const result30 = await call(credential);
  expect(result30.structuredContent).toEqual(discarded.structuredContent);
  const result31 = await poll(discarded.structuredContent.operationId);
  expect(result31.structuredContent).toEqual(discarded.structuredContent);
  expect(send).toHaveBeenCalledTimes(1);
  expect(f.host.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
});

it("completed send keys remain protected for the full 24-hour window", async () => {
  let now = 1000;
  const { send, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
  const result = await call(credential);
  now += 24 * 60 * 60 * 1000;
  const result32 = await call(credential);
  expect(result32.structuredContent.operationId).toBe(result.structuredContent.operationId);
  const result33 = await call(credential, { operationKey: "new" });
  expect(result33.content[0].text).toBe("LEDGER_FULL");
  now += 1;
  const result34 = await call(credential);
  expect(result34.structuredContent.operationId).not.toBe(result.structuredContent.operationId);
  expect(send).toHaveBeenCalledTimes(2);
});

it("current membership is checked after an awaited cached read and an owner cannot inspect another owner", async () => {
  const { get, send, credential } = await setup();
  const result = await call(credential);
  get.mockImplementation(() =>
    Promise.try(() => {
      f.change({ remoteEnabled: false });
      return makeThreadResponse({ id: input.threadId, projectId: "proj_a" });
    }),
  );
  unavailable(await poll(result.structuredContent.operationId));
  f.change({ owner: "other", remoteEnabled: true });
  unavailable(await poll(result.structuredContent.operationId));
  expect(send).toHaveBeenCalledTimes(1);
});

it("returns a pending operation within the production budget after a slow initial membership read", async () => {
  f = await fixture();
  f.change({ controlEnabled: true });
  let reads = 0;
  f.host.harness.sdk.stub("threads.get", async () => {
    if ((reads += 1) === 1) {
      await (() => {
        const { promise: pendingPromise6, resolve, reject: fail6 } = Promise.withResolvers();
        try {
          setTimeout(resolve, 2300);
        } catch (error) {
          fail6(error);
        }
        return pendingPromise6;
      })();
    }
    return makeThreadResponse({ id: input.threadId, projectId: "proj_a" });
  });
  const work = deferred<SendResult>();
  const send = vi.fn<typeof f.host.bb.sdk.threads.send>(() => work.promise);
  f.host.harness.sdk.stub("threads.send", send);
  const credential = await f.token({ scope: "bb.read bb.control" });
  const started = Date.now();
  const response = await f.rpc(
    "tools/call",
    { arguments: input, name: "bb_send_message" },
    credential,
  );
  const elapsed = Date.now() - started;
  expect(response.status).toBe(200);
  expect(elapsed).toBeLessThan(4000);
  const { result } = await response.json();
  expect(result.structuredContent).toMatchObject({
    code: null,
    state: "pending",
    threadId: input.threadId,
  });
  const { operationId } = result.structuredContent;
  expect(operationId).toEqual(expect.any(String));
  const result36 = await poll(operationId);
  expect(result36.structuredContent.state).toBe("pending");
  expect(JSON.stringify(f.logs)).not.toContain("DEADLINE");
  expect(send).toHaveBeenCalledTimes(1);
  work.resolve({ delivery: "sent", messageSequence: null, ok: true });
  await expect
    .poll(async () => {
      const result37 = await poll(operationId);
      return result37.structuredContent.state;
    })
    .toBe("accepted");
  const result38 = await call(credential);
  expect(result38.structuredContent.operationId).toBe(operationId);
  expect(send).toHaveBeenCalledTimes(1);
}, 10_000);
