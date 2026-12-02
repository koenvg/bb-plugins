import { fail as missingValue } from "node:assert/strict";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { SUBAGENT_STATUS_SOURCE } from "./extension-source.js";

const isFixtureRequest = function isFixtureRequest(
  value: unknown,
): value is { method: string; requestId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "method" in value &&
    typeof value.method === "string" &&
    "requestId" in value &&
    typeof value.requestId === "string"
  );
};

const fixture = function fixture(
  reply?: (method: string, request: { requestId: string }) => unknown,
) {
  const methods: string[] = [];
  const hooks = new Map<string, () => void>();
  let file = "/owned/session.jsonl";
  const session = () => ({ sessionFile: file, sessionId: "owned-pi-session" });
  const handlersByName = new Map<string, ((payload: unknown) => void)[]>();
  const events = {
    emit(name: string, value: unknown) {
      for (const handler of handlersByName.get(name) ?? []) {
        handler(value);
      }
    },
    on(name: string, handler: (payload: unknown) => void) {
      const registered = (payload: unknown) => handler(payload);
      handlersByName.set(name, [...(handlersByName.get(name) ?? []), registered]);
      return () => {
        const remaining = (handlersByName.get(name) ?? []).filter(
          (candidate) => candidate !== registered,
        );
        if (remaining.length) {
          handlersByName.set(name, remaining);
        } else {
          handlersByName.delete(name);
        }
      };
    },
  };
  events.on("subagents:rpc:v1:request", (request) => {
    if (!isFixtureRequest(request)) {
      throw new Error("Invalid fixture RPC request");
    }
    methods.push(request.method);
    let data: unknown;
    if (reply) {
      data = reply(request.method, request);
    } else if (request.method === "ping") {
      data = {
        capabilities: { asyncStatusSnapshot: { version: 1 }, statusProjection: { version: 1 } },
        methods: ["ping", "status"],
        session: session(),
        version: 1,
      };
    } else {
      data = { asyncSnapshot: { runs: [] } };
    }
    if (data !== undefined) {
      events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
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
    eventNames: () => [...handlersByName.keys()],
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
    h.eventNames().filter((name) => String(name).startsWith("subagents:rpc:v1:reply:")),
  ).toEqual([]);
});
it("times out unsupported RPC and removes its reply listener", async () => {
  vi.useFakeTimers();
  const h = fixture(() => {});
  const read = h.read();
  const failure = expect(read).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(1001);
  await failure;
  expect(h.methods).toEqual(["ping"]);
  expect(
    h.eventNames().filter((name) => String(name).startsWith("subagents:rpc:v1:reply:")),
  ).toEqual([]);
});
it("cancels pending reads and subscriptions on shutdown", async () => {
  const h = fixture(() => {});
  const failure = expect(h.read()).rejects.toThrow("disposed");
  (h.hooks.get("session_shutdown") ?? missingValue("Expected a non-null value"))();
  await failure;
  expect(h.eventNames()).toEqual(["subagents:rpc:v1:request"]);
});
it("rejects session replacement during a status reply", async () => {
  const h: ReturnType<typeof fixture> = fixture((method) => {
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
