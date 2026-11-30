import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { fixture } from "./fixtures.js";

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const input = { operationKey: "start-1", projectId: "proj_a", prompt: "Do fixture work" };
it("starts one ordinary thread through authenticated MCP and polls acceptance without repeating work", async () => {
  f = await fixture();
  f.change({ controlEnabled: true });
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() =>
    Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
  );
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
  );
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", () =>
    Promise.try(() => ({
      model: "fixture-model",
      permissionMode: "accept-edits",
      providerId: "fixture",
      reasoningLevel: "medium",
      serviceTier: "default",
    })),
  );
  const token = await f.token({ scope: "bb.read bb.control" });
  const result2 = await f.rpc("tools/call", { arguments: input, name: "bb_start_thread" }, token);
  const reply = await result2.json();
  expect(reply.result?.structuredContent).toMatchObject({
    state: "accepted",
    threadId: "thr_started",
  });
  const operationId = reply.result.structuredContent.operationId;
  const result3 = await f.rpc("tools/call", {
    arguments: { operationId },
    name: "bb_get_operation",
  });
  const poll = await result3.json();
  expect(poll.result.structuredContent).toMatchObject({
    operationId,
    state: "accepted",
    threadId: "thr_started",
  });
  const result4 = await f.rpc("tools/call", { arguments: input, name: "bb_start_thread" }, token);
  const replay = await result4.json();
  expect(replay.result.structuredContent).toEqual(reply.result.structuredContent);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0][0]).toMatchObject({
    environment: { type: "project-default" },
    pluginMetadata: { operationId },
    projectId: "proj_a",
    prompt: input.prompt,
    visibility: "visible",
  });
  expect(f.host.harness.inspection.sdk.calls.map((c) => c.path)).not.toContain("plugins.callRpc");
});

it("concurrent identical keys dispatch once and changed input conflicts", async () => {
  f = await fixture({}, { limits: { responseWaitMs: 50 } });
  f.change({ controlEnabled: true });
  let complete!: (value: ReturnType<typeof makeThreadResponse>) => void;
  const spawn = vi.fn<typeof f.host.bb.sdk.threads.spawn>(() => {
    const { promise: pendingPromise, resolve } =
      Promise.withResolvers<Parameters<NonNullable<typeof complete>>[0]>();
    complete = resolve;
    return pendingPromise;
  });
  f.host.harness.sdk.stub("threads.spawn", spawn);
  f.host.harness.sdk.stub("projects.defaultExecutionOptions", () =>
    Promise.try(() => ({
      model: "fixture-model",
      permissionMode: "accept-edits",
      providerId: "fixture",
      reasoningLevel: "medium",
      serviceTier: "default",
    })),
  );
  const credential = await f.token({ scope: "bb.read bb.control" });
  const responses = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const result5 = await f.rpc(
        "tools/call",
        { arguments: input, name: "bb_start_thread" },
        credential,
      );
      return result5.json();
    }),
  );
  const ids = responses.map((reply) => reply.result.structuredContent.operationId);
  expect(new Set(ids).size).toBe(1);
  expect(responses.every((reply) => reply.result.structuredContent.state === "pending")).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(1);
  const result6 = await f.rpc(
    "tools/call",
    { arguments: { ...input, prompt: "Different" }, name: "bb_start_thread" },
    credential,
  );
  const conflict = await result6.json();
  expect(conflict.result.content[0].text).toBe("OPERATION_CONFLICT");
  f.host.harness.sdk.stub("threads.get", () =>
    Promise.try(() => makeThreadResponse({ id: "thr_started", projectId: "proj_a" })),
  );
  complete(makeThreadResponse({ id: "thr_started", projectId: "proj_a" }));
  await expect
    .poll(async () => {
      const result8 = await f.rpc("tools/call", {
        arguments: { operationId: ids[0] },
        name: "bb_get_operation",
      });
      const result7 = await result8.json();
      return result7.result.structuredContent.state;
    })
    .toBe("accepted");
  expect(spawn).toHaveBeenCalledTimes(1);
});
