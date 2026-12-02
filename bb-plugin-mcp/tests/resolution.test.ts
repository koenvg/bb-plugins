import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const inputs = {
  bb_send_message: {
    message: "Private fixture instruction",
    operationKey: "resolve-send",
    threadId: "thr_target",
  },
  bb_start_thread: {
    operationKey: "resolve-start",
    projectId: "proj_a",
    prompt: "Private fixture prompt",
  },
  bb_stop_thread: { operationKey: "resolve-stop", threadId: "thr_target" },
};
type Tool = keyof typeof inputs;
const defaults = {
  model: "fixture",
  permissionMode: "accept-edits" as const,
  providerId: "fixture",
  reasoningLevel: "medium" as const,
  serviceTier: "default",
};
const call = async function call(name: string, args: object, credential?: string) {
  const result31 = await f.rpc("tools/call", { arguments: args, name }, credential);
  const result2 = await result31.json();
  return result2.result;
};
const poll = function poll(operationId: string) {
  return Promise.try(() => {
    return call("bb_get_operation", { operationId });
  });
};
const local = function local(argv: string[]) {
  return Promise.try(() => {
    return f.host.harness.behavior.runCli(argv);
  });
};
const inspect = async function inspect(operationId: string) {
  const result = await local(["operations", "--operation", operationId, "--json"]);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout).operations[0];
};
const resolve = function resolve(
  operationId: string,
  outcome: string,
  tool: Tool,
  delivery?: string,
) {
  return Promise.try(() => {
    return local([
      "resolve-operation",
      operationId,
      "--outcome",
      outcome,
      "--project",
      "proj_a",
      "--verified",
      "--json",
      ...(tool !== "bb_start_thread" || outcome === "accepted" ? ["--thread", "thr_target"] : []),
      ...(delivery ? ["--delivery", delivery] : []),
    ]);
  });
};
const setup = async function setup(options: Parameters<typeof fixture>[1] = {}) {
  f = await fixture({}, { limits: { responseWaitMs: 50, sdkDeadlineMs: 100 }, ...options });
  f.change({ controlEnabled: true });
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", () => Promise.try(() => defaults));
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_target", projectId: "proj_a" })),
  );
  for (const path of ["threads.spawn", "threads.send", "threads.stop"] as const) {
    f.host.harness.sdk.stub(path, () =>
      Promise.try(() => {
        throw new Error("private BB error with credentials");
      }),
    );
  }
  return f.token({ scope: "bb.read bb.control" });
};

it.each([
  ["bb_start_thread", undefined],
  ["bb_send_message", "sent"],
  ["bb_send_message", "queued"],
  ["bb_stop_thread", undefined],
] as const)(
  "remote %s status and replay reflect verified acceptance without another BB action, delivery %s",
  async (tool, delivery) => {
    const credential = await setup();
    const result3 = await call(tool, inputs[tool], credential);
    const uncertain = result3.structuredContent;
    expect(uncertain.state).toBe("unknown");
    const before = await inspect(uncertain.operationId);
    const calls = f.host.harness.inspection.sdk.calls.length;
    const result4 = await resolve(uncertain.operationId, "accepted", tool, delivery);
    expect(result4.exitCode).toBe(0);
    expect(f.host.harness.inspection.sdk.calls).toHaveLength(calls);
    const after = await inspect(uncertain.operationId);
    expect(after).toMatchObject({
      ...before,
      code: "OWNER_VERIFIED_ACCEPTED",
      resolvedAt: expect.any(Number),
      state: "accepted",
      threadId: "thr_target",
      updatedAt: expect.any(Number),
    });
    expect(JSON.stringify(after)).not.toMatch(/Private fixture|private BB error|credentials/u);
    const result5 = await poll(uncertain.operationId);
    const status = result5.structuredContent;
    expect(status).toMatchObject({
      code: "OWNER_VERIFIED_ACCEPTED",
      state: "accepted",
      threadId: "thr_target",
    });
    expect(status.meaning).toMatch(/Owner verified.*not completed/u);
    if (tool === "bb_send_message") {
      expect(status).toMatchObject({ delivery, waitingOn: null });
    }
    if (tool === "bb_stop_thread") {
      expect(status).toMatchObject({ observation: null, stopRequested: true });
    }
    const result6 = await call(tool, inputs[tool], credential);
    const repeated = result6.structuredContent;
    expect(repeated).toEqual(status);
    await f.restart();
    f.host.harness.sdk.stub("threads.get", () =>
      Promise.try(() => makeThreadResponse({ id: "thr_target", projectId: "proj_a" })),
    );
    const result7 = await poll(uncertain.operationId);
    expect(result7.structuredContent).toEqual(status);
    const result8 = await call(tool, inputs[tool], credential);
    expect(result8.structuredContent).toEqual(status);
    for (const path of [
      "threads.spawn",
      "threads.send",
      "threads.stop",
      "threads.interactions.respond",
    ]) {
      expect(f.host.harness.inspection.sdk.callsTo(path)).toHaveLength(0);
    }
  },
);

it.each(Object.keys(inputs) as Tool[])(
  "verified failure of %s remains protected and does not claim no dispatch",
  async (tool) => {
    const credential = await setup();
    const reply = await call(tool, inputs[tool], credential);
    const { operationId } = reply.structuredContent;
    const calls = f.host.harness.inspection.sdk.calls.length;
    const result10 = await resolve(operationId, "failed", tool);
    expect(result10.exitCode).toBe(0);
    expect(f.host.harness.inspection.sdk.calls).toHaveLength(calls);
    const result11 = await poll(operationId);
    const status = result11.structuredContent;
    expect(status).toMatchObject({ code: "OWNER_VERIFIED_FAILED", state: "failed" });
    expect(status.meaning).toMatch(/Owner verified that BB did not accept/u);
    expect(status.meaning).not.toMatch(/No .* dispatched/u);
    const result12 = await call(tool, inputs[tool], credential);
    expect(result12.structuredContent).toEqual(status);
    await f.restart();
    f.host.harness.sdk.stub("threads.get", () =>
      Promise.try(() => makeThreadResponse({ id: "thr_target", projectId: "proj_a" })),
    );
    const result13 = await poll(operationId);
    expect(result13.structuredContent).toEqual(status);
    const result14 = await call(tool, inputs[tool], credential);
    expect(result14.structuredContent).toEqual(status);
    for (const path of ["threads.spawn", "threads.send", "threads.stop"]) {
      expect(f.host.harness.inspection.sdk.callsTo(path)).toHaveLength(0);
    }
  },
);

it("rejects pending and timed-out active operations atomically even when a late BB reply is ready", async () => {
  const credential = await setup({ limits: { responseWaitMs: 50, sdkDeadlineMs: 300 } });
  let complete!: (thread: ReturnType<typeof makeThreadResponse>) => void;
  const spawn = vi.fn(() => {
    const { promise: pendingPromise, resolve: completeSpawn } =
      Promise.withResolvers<ReturnType<typeof makeThreadResponse>>();
    complete = completeSpawn;
    return pendingPromise;
  });
  f.host.harness.sdk.stub("threads.spawn", spawn);
  const result15 = await call("bb_start_thread", inputs.bb_start_thread, credential);
  const pending = result15.structuredContent;
  expect(pending.state).toBe("pending");
  const before = await inspect(pending.operationId);
  expect(before.active).toBe(true);
  const result16 = await resolve(pending.operationId, "failed", "bb_start_thread");
  expect(result16.stderr).toBe("OPERATION_ACTIVE");
  expect(await inspect(pending.operationId)).toEqual(before);
  await expect
    .poll(async () => {
      const result17 = await inspect(pending.operationId);
      return result17.state;
    })
    .toBe("unknown");
  const timedOut = await inspect(pending.operationId);
  const result18 = await resolve(pending.operationId, "accepted", "bb_start_thread");
  expect(result18.stderr).toBe("OPERATION_ACTIVE");
  expect(await inspect(pending.operationId)).toEqual(timedOut);
  complete(makeThreadResponse({ id: "thr_target", projectId: "proj_a" }));
  // The promise is ready, but the tracked dispatch still owns the operation until it settles.
  const result19 = await resolve(pending.operationId, "failed", "bb_start_thread");
  expect(result19.stderr).toBe("OPERATION_ACTIVE");
  await expect
    .poll(async () => {
      const result20 = await inspect(pending.operationId);
      return result20.state;
    })
    .toBe("accepted");
  const result21 = await inspect(pending.operationId);
  expect(result21.resolvedAt).toBeNull();
  const result22 = await resolve(pending.operationId, "failed", "bb_start_thread");
  expect(result22.stderr).toBe("OPERATION_ALREADY_FINAL");
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("retains unresolved keys indefinitely and resolved keys for 24 hours from resolution", async () => {
  let clock = 1000;
  const credential = await setup({ now: () => clock });
  const reply = await call("bb_start_thread", inputs.bb_start_thread, credential);
  const { operationId } = reply.structuredContent;
  clock += 48 * 60 * 60 * 1000;
  const result24 = await call("bb_start_thread", inputs.bb_start_thread, credential);
  expect(result24.structuredContent.state).toBe("unknown");
  const result25 = await resolve(operationId, "failed", "bb_start_thread");
  expect(result25.exitCode).toBe(0);
  clock += 24 * 60 * 60 * 1000;
  const result26 = await call("bb_start_thread", inputs.bb_start_thread, credential);
  expect(result26.structuredContent).toMatchObject({ operationId, state: "failed" });
  const conflict = await call(
    "bb_start_thread",
    { ...inputs.bb_start_thread, prompt: "Changed input" },
    credential,
  );
  expect(conflict.content[0].text).toBe("OPERATION_CONFLICT");
  expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  await f.restart();
  const result27 = await call("bb_start_thread", inputs.bb_start_thread, credential);
  expect(result27.structuredContent).toMatchObject({ operationId, state: "failed" });
  expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
});

it.each(["project", "owner", "issuer", "remote", "moved", "deleted", "missing"])(
  "resolved private results remain inaccessible after %s access loss",
  async (loss) => {
    const credential = await setup();
    const reply = await call("bb_start_thread", inputs.bb_start_thread, credential);
    const { operationId } = reply.structuredContent;
    const result29 = await resolve(operationId, "accepted", "bb_start_thread");
    expect(result29.exitCode).toBe(0);
    f.change({ controlEnabled: false });
    const result30 = await poll(operationId);
    expect(result30.structuredContent.state).toBe("accepted");
    f.change({ controlEnabled: true });
    const token = await f.token();
    if (loss === "project") {
      f.host.harness.sdk.stub("threads.get", () =>
        Promise.try(() => makeThreadResponse({ id: "thr_target", projectId: "proj_personal" })),
      );
    }
    if (loss === "owner") {
      f.change({ owner: "other-owner" });
    }
    if (loss === "issuer") {
      f.change({ issuer: "https://other-issuer.example.org" });
    }
    if (loss === "remote") {
      f.change({ remoteEnabled: false });
    }
    if (loss === "moved") {
      f.host.harness.sdk.stub("threads.get", () =>
        Promise.try(() => makeThreadResponse({ id: "thr_target", projectId: "proj_other" })),
      );
    }
    if (loss === "deleted") {
      f.host.harness.sdk.stub("threads.get", () =>
        Promise.try(() =>
          makeThreadResponse({ deletedAt: Date.now(), id: "thr_target", projectId: "proj_a" }),
        ),
      );
    }
    if (loss === "missing") {
      f.host.harness.sdk.stub("threads.get", () =>
        Promise.try(() => {
          throw new Error("private thread details");
        }),
      );
    }
    await Array.fromAsync(
      [
        ["bb_get_operation", { operationId }, token],
        ["bb_start_thread", inputs.bb_start_thread, credential],
      ] as const,
      async ([name, args, auth]) => {
        const deniedReply = await f.rpc("tools/call", { arguments: args, name }, auth);
        const body = await deniedReply.text();
        expect(body).not.toMatch(/thr_target|OWNER_VERIFIED_ACCEPTED|private thread details/u);
        if (deniedReply.status === 200) {
          expect(JSON.parse(body).result.isError).toBe(true);
        } else {
          expect([401, 403, 503]).toContain(deniedReply.status);
        }
      },
    );
    expect(f.host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  },
);
