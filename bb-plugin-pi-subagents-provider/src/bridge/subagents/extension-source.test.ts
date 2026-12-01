import { fail as missingValue } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { SUBAGENT_STATUS_SOURCE } from "./extension-source.js";

const fixture = function fixture(
  reply?: (method: string, request: { requestId: string }) => unknown,
) {
  const bus = new EventEmitter();
  const methods: string[] = [];
  const hooks = new Map<string, () => void>();
  let file = "/owned/session.jsonl";
  const session = () => ({ sessionFile: file, sessionId: "owned-pi-session" });
  const events = {
    emit(name: string, value: unknown) {
      bus.emit(name, value);
    },
    on(name: string, handler: (v: unknown) => void) {
      bus.on(name, handler);
      return () => bus.off(name, handler);
    },
  };
  bus.on("subagents:rpc:v1:request", (request) => {
    methods.push(request.method);
    const data = reply
      ? reply(request.method, request)
      : request.method === "ping"
        ? {
            capabilities: { asyncStatusSnapshot: { version: 1 }, statusProjection: { version: 1 } },
            methods: ["ping", "status"],
            session: session(),
            version: 1,
          }
        : { asyncSnapshot: { runs: [] } };
    if (data !== undefined) {
      bus.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
        data,
        method: request.method,
        requestId: request.requestId,
        success: true,
        version: 1,
      });
    }
  });
  const install = runInThisContext(
    `(() => { ${SUBAGENT_STATUS_SOURCE}; return installSubagentStatusChannel; })()`,
  );
  const read = install(
    { events, on: (name: string, handler: () => void) => hooks.set(name, handler) },
    () => ({
      sessionManager: { getSessionFile: () => file, getSessionId: () => session().sessionId },
    }),
    () => {},
  );
  return {
    bus,
    hooks,
    methods,
    read: read as () => Promise<unknown>,
    replace: () => {
      file = "/new/session.jsonl";
    },
  };
};
afterEach(() => vi.useRealTimers());
it("uses only correlated ping/status with no prompt or notification acknowledgement", async () => {
  const h = fixture();
  await expect(h.read()).resolves.toMatchObject({
    sessionFile: "/owned/session.jsonl",
    sessionId: "owned-pi-session",
  });
  expect(h.methods).toEqual(["ping", "status"]);
  expect(
    h.bus.eventNames().filter((name) => String(name).startsWith("subagents:rpc:v1:reply:")),
  ).toEqual([]);
});
it("times out unsupported RPC and removes its reply listener", async () => {
  vi.useFakeTimers();
  const h = fixture(() => undefined);
  const read = h.read();
  const failure = expect(read).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(1001);
  await failure;
  expect(h.methods).toEqual(["ping"]);
  expect(
    h.bus.eventNames().filter((name) => String(name).startsWith("subagents:rpc:v1:reply:")),
  ).toEqual([]);
});
it("cancels pending reads and subscriptions on shutdown", async () => {
  const h = fixture(() => undefined);
  const failure = expect(h.read()).rejects.toThrow("disposed");
  (h.hooks.get("session_shutdown") ?? missingValue("Expected a non-null value"))();
  await failure;
  expect(h.bus.eventNames()).toEqual(["subagents:rpc:v1:request"]);
});
it("rejects session replacement during a status reply", async () => {
  let h: ReturnType<typeof fixture>;
  h = fixture((method) => {
    if (method === "status") {
      h.replace();
      return {};
    }
    return {
      capabilities: { asyncStatusSnapshot: { version: 1 }, statusProjection: { version: 1 } },
      methods: ["ping", "status"],
      session: { sessionFile: "/owned/session.jsonl", sessionId: "owned-pi-session" },
      version: 1,
    };
  });
  await expect(h.read()).rejects.toThrow("replaced");
  expect(h.methods).toEqual(["ping", "status"]);
});
it("guards reserved inspection input instead of falling through to a model", () => {
  const hooks = new Map<string, (event: unknown) => unknown>();
  const install = runInThisContext(
    `(() => { ${SUBAGENT_STATUS_SOURCE}; return installSubagentStatusChannel; })()`,
  );
  const read = install(
    {
      getCommands: () => [{ name: "subagents-inspect-rpc", source: "extension" }],
      on: (name: string, handler: (event: unknown) => unknown) => hooks.set(name, handler),
    },
    () => ({
      sessionManager: { getSessionFile: () => "/owned/session", getSessionId: () => "pi" },
    }),
    () => {},
  );
  expect(read.inspectionContext()).toMatchObject({ command: true, guard: true, sessionId: "pi" });
  expect(
    (hooks.get("input") ?? missingValue('Expected hooks.get("input")'))({
      source: "rpc",
      text: "/subagents-inspect-rpc req run",
    }),
  ).toEqual({
    action: "handled",
  });
  expect(
    (hooks.get("input") ?? missingValue('Expected hooks.get("input")'))({
      source: "rpc",
      text: "normal prompt",
    }),
  ).toBeUndefined();
});
