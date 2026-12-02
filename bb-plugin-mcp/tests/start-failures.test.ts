import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture, loopbackFetch } from "./fixtures.js";
import type { operationControl } from "../operations.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const input = {
  operationKey: "fault-1",
  projectId: "proj_a",
  prompt: "Synthetic only: no live agent",
};
const defaults = {
  model: "fixture-model",
  permissionMode: "accept-edits" as const,
  providerId: "fixture",
  reasoningLevel: "medium" as const,
  serviceTier: "default",
};
const deferred = function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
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
const setup = async function setup(
  options: Pick<Parameters<typeof operationControl>[0], "limits" | "now"> = {},
) {
  f = await fixture(
    {},
    { limits: { responseWaitMs: 50, sdkDeadlineMs: 500, ...options.limits }, now: options.now },
  );
  f.change({ controlEnabled: true });
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() =>
    Promise.try(() =>
      makeThreadResponse({ id: "thr_started", projectId: "proj_a", status: "pending" }),
    ),
  );
  const get = vi.fn<typeof f.host.bb.sdk.threads.get>(() =>
    Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
  );
  const readDefaults = vi.fn<typeof f.host.bb.sdk.projects.defaultExecutionOptions>(() =>
    Promise.try(() => defaults),
  );
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("threads.get", get);
  return { credential: await f.token({ scope: "bb.read bb.control" }), get, readDefaults, spawn };
};
const call = async function call(name: string, args: object, credential?: string) {
  const response = await f.rpc("tools/call", { arguments: args, name }, credential);
  return { body: await response.json(), status: response.status };
};
const start = async function start(credential: string, changes: object = {}) {
  const result2 = await call("bb_start_thread", { ...input, ...changes }, credential);
  return result2.body.result;
};
const poll = async function poll(operationId: string, credential?: string) {
  const result3 = await call("bb_get_operation", { operationId }, credential);
  return result3.body.result;
};
const unavailable = function unavailable(result: { structuredContent?: unknown }) {
  expect(result).toMatchObject({
    content: [{ text: "OPERATION_UNAVAILABLE", type: "text" }],
    isError: true,
  });
  expect(result.structuredContent).toBeUndefined();
};

describe("authenticated start safety", () => {
  it("advertises honest write risks and read-only status in the MCP catalog", async () => {
    await setup();
    const client = await f.client();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        "bb_list_projects",
        "bb_list_providers",
        "bb_list_threads",
        "bb_get_thread",
        "bb_start_thread",
        "bb_send_message",
        "bb_stop_thread",
        "bb_get_operation",
      ]);
      expect(tools[4].annotations).toMatchObject({
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
        readOnlyHint: false,
      });
      expect(tools[4].description).toMatch(/external actions.*provider costs/u);
      expect(
        (
          tools.find((tool) => tool.name === "bb_get_operation") ??
          missingValue("Expected a non-null value")
        ).annotations?.readOnlyHint,
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it.each([
    { prompt: " " },
    { prompt: "é".repeat(17_000) },
    { operationKey: "" },
    { operationKey: "bad key" },
    { projectId: "" },
    { title: " " },
    { permissionMode: "full" },
    { environment: { type: "host" } },
    { model: "override" },
    { credentials: "secret" },
    { machineId: "host_private" },
    { parentThreadId: "thr_private" },
    { filesystem: "/private" },
    { pluginMetadata: {} },
  ])("rejects invalid or privileged start input without any BB call: %j", async (changes) => {
    const { spawn, readDefaults, credential } = await setup();
    const result4 = await start(credential, changes);
    expect(result4.isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(readDefaults).not.toHaveBeenCalled();
  });

  it("denies missing control scope, disabled control, Personal project and invalid OAuth without a mutation", async () => {
    const { spawn, readDefaults, credential } = await setup();
    unavailable(await start(await f.token()));
    f.change({ controlEnabled: false });
    unavailable(await start(credential));
    f.change({ controlEnabled: true });
    unavailable(await start(credential, { projectId: "proj_personal" }));
    await Array.fromAsync(
      [
        await f.token({ scope: "bb.control" }),
        await f.token({ sub: "stranger" }),
        await f.token({ exp: 1 }),
      ],
      async (token) => {
        const result30 = await call("bb_start_thread", input, token);
        expect(result30.status).toBeGreaterThanOrEqual(401);
      },
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(readDefaults).not.toHaveBeenCalled();
  });

  it.each([
    { controlEnabled: false },
    { accessPermission: "read-control" as const, authMode: "cloudflare-access" as const },
    { owner: "another-owner" },
    { remoteEnabled: false },
  ])("rechecks live access immediately before dispatch: %j", async (change) => {
    const { spawn, readDefaults, credential } = await setup({
      limits: { responseWaitMs: 2000, sdkDeadlineMs: 5000 },
    });
    const ready = deferred<typeof defaults>();
    readDefaults.mockImplementation(() => ready.promise);
    const submission = start(credential);
    await expect.poll(() => readDefaults.mock.calls.length).toBe(1);
    f.change(change);
    ready.resolve(defaults);
    unavailable(await submission);
    expect(spawn).not.toHaveBeenCalled();
    f.change({
      authMode: "bearer-jwt",
      controlEnabled: true,
      owner: "owner-1",
      remoteEnabled: true,
    });
    const result5 = await start(credential);
    expect(result5.structuredContent.state).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rechecks token expiry while defaults are pending", async () => {
    const { spawn, readDefaults } = await setup({ limits: { sdkDeadlineMs: 60_000 } });
    const ready = deferred<typeof defaults>();
    readDefaults.mockImplementation(() => ready.promise);
    const token = await f.token({
      exp: Math.floor(Date.now() / 1000) + 30,
      scope: "bb.read bb.control",
    });
    const pending = await start(token);
    expect(pending.structuredContent.state).toBe("pending");
    await expect.poll(() => readDefaults.mock.calls.length).toBe(1);
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31_000);
    try {
      ready.resolve(defaults);
      await expect
        .poll(async () => {
          const result = await poll(pending.structuredContent.operationId);
          return result.structuredContent;
        })
        .toMatchObject({
          code: "START_NOT_DISPATCHED",
          state: "failed",
          threadId: null,
        });
    } finally {
      clock.mockRestore();
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([null, "reject"])(
    "reports a confirmed pre-dispatch default failure without a fallback: %s",
    async (failure) => {
      const { spawn, readDefaults, credential } = await setup();
      readDefaults.mockImplementation(() =>
        Promise.try(() => {
          if (failure === "reject") {
            throw new Error("Private BB error");
          }
          return null;
        }),
      );
      const result = await start(credential);
      expect(result.structuredContent).toMatchObject({
        code: "START_NOT_DISPATCHED",
        state: "failed",
        threadId: null,
      });
      const { operationId } = result.structuredContent;
      const result32 = await poll(operationId, credential);
      expect(result32.content).toEqual([
        {
          text:
            `{"operationId":"${operationId}","state":"failed","threadId":null,` +
            '"code":"START_NOT_DISPATCHED","meaning":"No start was dispatched."}',
          type: "text",
        },
      ]);
      expect(JSON.stringify(result)).not.toContain("Private BB error");
      readDefaults.mockResolvedValue(defaults);
      const result6 = await start(credential);
      expect(result6.structuredContent.state).toBe("failed");
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("preserves project defaults, BB deferment and permission requests without task or approval actions", async () => {
    const { spawn, credential } = await setup();
    const result = await start(credential, { title: "Fixture title" });
    expect(result.structuredContent).toMatchObject({ state: "accepted", threadId: "thr_started" });
    expect(result.structuredContent.meaning).toContain("not complete");
    expect(spawn.mock.calls[0][0]).toMatchObject({
      ...defaults,
      environment: { type: "project-default" },
      pluginMetadata: { operationId: result.structuredContent.operationId },
      title: "Fixture title",
      visibility: "visible",
    });
    expect(new Set(Object.keys(spawn.mock.calls[0][0]))).toEqual(
      new Set([
        "environment",
        "model",
        "origin",
        "originPluginId",
        "permissionMode",
        "pluginMetadata",
        "projectId",
        "prompt",
        "providerId",
        "reasoningLevel",
        "serviceTier",
        "title",
        "visibility",
      ]),
    );
    expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([
      "projects.defaultExecutionOptions",
      "threads.spawn",
      "threads.get",
    ]);
    expect(JSON.stringify(f.logs)).not.toContain(input.prompt);
  });

  it("denies cached results and polls after movement to Personal, thread move, deletion or owner change", async () => {
    const { get, spawn, credential } = await setup();
    const result = await start(credential);
    const { operationId } = result.structuredContent;
    get.mockResolvedValue(makeThreadResponse({ id: "thr_started", projectId: "proj_personal" }));
    unavailable(await poll(operationId));
    unavailable(await start(credential));
    get.mockResolvedValue(makeThreadResponse({ id: "thr_started", projectId: "proj_other" }));
    unavailable(await poll(operationId));
    unavailable(await start(credential));
    get.mockResolvedValue(
      makeThreadResponse({ deletedAt: 1, id: "thr_started", projectId: "proj_a" }),
    );
    unavailable(await poll(operationId));
    f.change({ owner: "owner-2" });
    unavailable(await poll(operationId));
    get.mockResolvedValue(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
    const other = await start(await f.token({ scope: "bb.read bb.control" }));
    expect(other.structuredContent.operationId).not.toBe(operationId);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("rechecks access after the membership read before returning a cached result", async () => {
    const { get, credential } = await setup();
    const result = await start(credential);
    get.mockImplementation(() =>
      Promise.try(() => {
        f.change({ remoteEnabled: false });
        return makeThreadResponse({ id: "thr_started", projectId: "proj_a" });
      }),
    );
    unavailable(await poll(result.structuredContent.operationId));
  });

  it("keeps polling available with read scope when local control is disabled", async () => {
    const { credential, spawn } = await setup();
    const result = await start(credential);
    f.change({ controlEnabled: false });
    const result7 = await poll(result.structuredContent.operationId);
    expect(result7.structuredContent.state).toBe("accepted");
    unavailable(await start(credential));
    unavailable(await poll("missing-operation"));
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe("durable outcomes and loss", () => {
  it("reports a deadline as unknown and later records acceptance without retry", async () => {
    const { spawn, credential } = await setup({ limits: { sdkDeadlineMs: 80 } });
    const work = deferred<ReturnType<typeof makeThreadResponse>>();
    spawn.mockImplementation(() => work.promise);
    const result = await start(credential);
    const { operationId } = result.structuredContent;
    expect(result.structuredContent.state).toBe("pending");
    await expect
      .poll(async () => {
        const result8 = await poll(operationId);
        return result8.structuredContent.state;
      })
      .toBe("unknown");
    const result9 = await start(credential);
    expect(result9.structuredContent.state).toBe("unknown");
    expect(spawn).toHaveBeenCalledTimes(1);
    work.resolve(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
    await expect
      .poll(async () => {
        const result10 = await poll(operationId);
        return result10.structuredContent.state;
      })
      .toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("never dispatches after a pre-dispatch deadline", async () => {
    const { readDefaults, spawn, credential } = await setup({ limits: { sdkDeadlineMs: 50 } });
    const ready = deferred<typeof defaults>();
    readDefaults.mockImplementation(() => ready.promise);
    const result = await start(credential);
    await expect
      .poll(async () => {
        const result11 = await poll(result.structuredContent.operationId);
        return result11.structuredContent.state;
      })
      .toBe("failed");
    ready.resolve(defaults);
    await (() => {
      const { promise: pendingPromise4, resolve, reject: fail4 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 10);
      } catch (error) {
        fail4(error);
      }
      return pendingPromise4;
    })();
    const result12 = await start(credential);
    expect(result12.structuredContent.state).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["lost reply", "BB rejection", "SDK deadline"])(
    "does not turn a dispatch error into safe retry: %s",
    async (reason) => {
      const { spawn, credential } = await setup();
      spawn.mockRejectedValue(new Error(`${reason} secret`));
      const result = await start(credential);
      expect(result.structuredContent).toMatchObject({ state: "unknown", threadId: null });
      expect(result.structuredContent.meaning).toContain("Inspect BB");
      expect(JSON.stringify(result)).not.toContain("secret");
      const result13 = await start(credential);
      expect(result13.structuredContent.state).toBe("unknown");
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "preserves pending identity across plugin reload/crash without resubmission: crash=%s",
    async (crash) => {
      const { spawn, credential } = await setup({ limits: { sdkDeadlineMs: 100 } });
      const work = deferred<ReturnType<typeof makeThreadResponse>>();
      spawn.mockImplementation(() => work.promise);
      const result = await start(credential);
      const { operationId } = result.structuredContent;
      expect(result.structuredContent.state).toBe("pending");
      await f.restart(crash);
      const result14 = await poll(operationId);
      expect(result14.structuredContent.state).toBe("unknown");
      const replacement = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() =>
        Promise.try(() => makeThreadResponse({ id: "thr_duplicate", projectId: "proj_a" })),
      );
      f.host.harness.sdk.stub("threads.spawn", replacement);
      const result15 = await start(credential);
      expect(result15.structuredContent.state).toBe("unknown");
      work.resolve(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
      await (() => {
        const { promise: pendingPromise5, resolve, reject: fail5 } = Promise.withResolvers();
        try {
          setTimeout(resolve, 10);
        } catch (error) {
          fail5(error);
        }
        return pendingPromise5;
      })();
      const result16 = await poll(operationId);
      expect(result16.structuredContent.state).toBe("unknown");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(replacement).not.toHaveBeenCalled();
    },
  );

  it("preserves acceptance after a lost HTTP reply and restart", async () => {
    const { credential } = await setup();
    const discarded = await start(credential);
    await f.restart();
    f.host.harness.sdk.stub("threads.get", () =>
      Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
    );
    const replay = await start(credential);
    expect(replay.structuredContent).toEqual(discarded.structuredContent);
    const result17 = await poll(replay.structuredContent.operationId);
    expect(result17.structuredContent.state).toBe("accepted");
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it.each([false, true])(
    "client disconnect does not replay work: dispatched=%s",
    async (dispatched) => {
      const { spawn, readDefaults, credential } = await setup({ limits: { responseWaitMs: 2000 } });
      const work = deferred<ReturnType<typeof makeThreadResponse>>();
      const ready = deferred<typeof defaults>();
      if (dispatched) {
        spawn.mockImplementation(() => work.promise);
      } else {
        readDefaults.mockImplementation(() => ready.promise);
      }
      const controller = new AbortController();
      const request = loopbackFetch(`${f.local}/mcp`, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: input, name: "bb_start_thread" },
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
        .poll(() => (dispatched ? spawn.mock.calls.length : readDefaults.mock.calls.length))
        .toBe(1);
      controller.abort();
      await request;
      await (() => {
        const { promise: pendingPromise6, resolve, reject: fail6 } = Promise.withResolvers();
        try {
          setTimeout(resolve, 20);
        } catch (error) {
          fail6(error);
        }
        return pendingPromise6;
      })();
      const replay = await start(credential);
      expect(replay.structuredContent.state).toBe(dispatched ? "unknown" : "failed");
      const { operationId } = replay.structuredContent;
      if (dispatched) {
        work.resolve(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
        await expect
          .poll(async () => {
            const result18 = await poll(operationId);
            return result18.structuredContent.state;
          })
          .toBe("accepted");
        expect(spawn).toHaveBeenCalledTimes(1);
      } else {
        ready.resolve(defaults);
        await (() => {
          const { promise: pendingPromise7, resolve, reject: fail7 } = Promise.withResolvers();
          try {
            setTimeout(resolve, 10);
          } catch (error) {
            fail7(error);
          }
          return pendingPromise7;
        })();
        expect(spawn).not.toHaveBeenCalled();
      }
    },
  );

  it("recovers a claim lost before dispatch as unknown rather than replaying the prompt", async () => {
    const { readDefaults, spawn, credential } = await setup({ limits: { sdkDeadlineMs: 100 } });
    const ready = deferred<typeof defaults>();
    readDefaults.mockImplementation(() => ready.promise);
    const result = await start(credential);
    await f.restart(true);
    const result19 = await poll(result.structuredContent.operationId);
    expect(result19.structuredContent.state).toBe("unknown");
    const result20 = await start(credential);
    expect(result20.structuredContent.state).toBe("unknown");
    ready.resolve(defaults);
    await (() => {
      const { promise: pendingPromise8, resolve, reject: fail8 } = Promise.withResolvers();
      try {
        setTimeout(resolve, 10);
      } catch (error) {
        fail8(error);
      }
      return pendingPromise8;
    })();
    expect(spawn).not.toHaveBeenCalled();
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("retains completed keys for 24 hours and refuses capacity until expiry", async () => {
    let now = 1_000_000;
    const { spawn, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
    const result = await start(credential);
    now += 24 * 60 * 60 * 1000;
    const result21 = await start(credential);
    expect(result21.structuredContent.operationId).toBe(result.structuredContent.operationId);
    const result22 = await start(credential, { operationKey: "new-key" });
    expect(result22.content[0].text).toBe("LEDGER_FULL");
    now += 1;
    const newResult = await start(credential);
    expect(newResult.structuredContent.operationId).not.toBe(result.structuredContent.operationId);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("never evicts unresolved keys, including when capacity is exhausted", async () => {
    let now = 1_000_000;
    const { spawn, credential } = await setup({ limits: { capacity: 1 }, now: () => now });
    spawn.mockRejectedValue(new Error("Reply lost"));
    const result = await start(credential);
    now += 365 * 24 * 60 * 60 * 1000;
    const result23 = await start(credential);
    expect(result23.structuredContent.operationId).toBe(result.structuredContent.operationId);
    const result24 = await start(credential, { operationKey: "new-key" });
    expect(result24.content[0].text).toBe("LEDGER_FULL");
    await f.restart();
    const result25 = await poll(result.structuredContent.operationId);
    expect(result25.structuredContent.state).toBe("unknown");
    const result26 = await start(credential);
    expect(result26.structuredContent.state).toBe("unknown");
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("refuses a ninth unresolved dispatch without weakening the BB concurrency controls", async () => {
    const { spawn, credential } = await setup();
    const work = deferred<ReturnType<typeof makeThreadResponse>>();
    spawn.mockImplementation(() => work.promise);
    await Array.fromAsync(
      Array.from({ length: 8 }, (_, index) => index),
      async (i) => {
        const result31 = await start(credential, { operationKey: `slot-${i}` });
        expect(result31.structuredContent.state).toBe("pending");
      },
    );
    const result27 = await start(credential, { operationKey: "slot-9" });
    expect(result27.content[0].text).toBe("OPERATIONS_BUSY");
    expect(spawn).toHaveBeenCalledTimes(8);
    work.resolve(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
  });

  it("bounds the start reply even when the membership SDK ignores cancellation", async () => {
    const { get, credential, spawn } = await setup({ limits: { responseWaitMs: 80 } });
    get.mockImplementation(() => Promise.withResolvers<never>().promise);
    const began = Date.now();
    unavailable(await start(credential));
    expect(Date.now() - began).toBeLessThan(800);
    await Array.fromAsync(Array.from({ length: 8 }), async () => {
      unavailable(await start(credential));
    });
    expect(get).toHaveBeenCalledTimes(8);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("normalizes IDs and title, preserves prompt text, and conflicts on title changes", async () => {
    const { spawn, credential } = await setup();
    const first = await start(credential, { projectId: " proj_a ", title: " Fixture " });
    const replay = await start(credential, { title: "Fixture" });
    expect(replay.structuredContent).toEqual(first.structuredContent);
    const result28 = await start(credential, { title: "Other" });
    expect(result28.content[0].text).toBe("OPERATION_CONFLICT");
    const result29 = await start(credential, { prompt: ` ${input.prompt}`, title: "Fixture" });
    expect(result29.content[0].text).toBe("OPERATION_CONFLICT");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0].prompt).toBe(input.prompt);
  });
});
