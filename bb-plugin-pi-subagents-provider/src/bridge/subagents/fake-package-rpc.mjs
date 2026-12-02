import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const { join } = path;

/** Owned, model-free fixture for the Pi 1.0.0 widget wire and pi-subagents 0.75.0 public RPC v1. */
export const fakePackageRpc = function fakePackageRpc(session, sendWidget) {
  const handlersByName = new Map();
  const events = {
    emit(name, value) {
      for (const handler of handlersByName.get(name) ?? []) {
        handler(value);
      }
    },
    on(name, handler) {
      const registered = (payload) => handler(payload);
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
  const modelFixture = process.env.FAKE_PI_SESSION_MODEL === "1";
  const runId = modelFixture ? "11111111-1111-4111-8111-111111111111" : "owned-run-1";
  let runs = [];
  let started = false;
  const capabilities = {
    asyncStatusSnapshot: { kind: "pi-subagents.async-status-snapshot", version: 1 },
    status: true,
    statusProjection: { targeted: "executor", untargeted: "in-memory-when-ready", version: 1 },
  };
  const snapshot = () => ({
    caps: {
      maxChildrenPerNode: 8,
      maxDepth: 3,
      maxRuns: 20,
      maxSerializedBytes: 32_768,
      maxStringLength: 160,
    },
    generatedAt: Date.now(),
    kind: "pi-subagents.async-status-snapshot",
    omitted: { byteLimitExceeded: false, children: 0, runs: 0 },
    runs,
    version: 1,
  });
  events.on("subagents:rpc:v1:request", (request) => {
    if (!["ping", "status"].includes(request.method)) {
      throw new Error("Fixture forbids non-read RPC");
    }
    const data =
      request.method === "ping"
        ? { capabilities, methods: ["ping", "status"], session: session(), version: 1 }
        : { asyncSnapshot: snapshot() };
    if (process.env.FAKE_PI_SUBAGENT_FOREIGN === "1" && request.method === "ping") {
      data.session.sessionFile = "/foreign/session.jsonl";
    }
    if (process.env.FAKE_PI_SUBAGENT_BAD_VERSION === "1") {
      data.version = 2;
    }
    events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
      data,
      method: request.method,
      requestId: request.requestId,
      success: true,
      version: 1,
    });
  });
  return {
    events,
    inspect(message) {
      const [, requestId, asyncId, childId] = message.split(/\s+/u);
      const run = runs.find((r) => r.id === asyncId);
      const reply = {
        asyncId,
        kind: "pi-subagents.inspect-reply",
        requestId,
        version: 1,
        ...(childId && childId !== "--lines" ? { childId } : {}),
        ...(process.env.FAKE_PI_INSPECTION_MISSING === "1"
          ? { error: { code: "not_found", message: "Owned result artifact is missing" } }
          : {
              messages: [{ kind: "text", role: "assistant", text: "Read the owned fixture" }],
              status: run?.state,
              task: "Review owned fixture files",
              ...(run?.state === "complete" ? { finalOutput: "Owned final answer" } : {}),
              truncated: { finalOutput: false, messages: 0, task: false },
            }),
      };
      sendWidget({
        method: "setWidget",
        type: "extension_ui_request",
        widgetKey: "subagent-inspect",
        widgetLines: [`PI_SUBAGENT_INSPECT_JSON:${JSON.stringify(reply)}`],
      });
      sendWidget({
        method: "setWidget",
        type: "extension_ui_request",
        widgetKey: "subagent-inspect",
      });
    },
    start() {
      if (started) {
        return;
      }
      started = true;
      const start = Date.now();
      runs = [
        {
          activity: { currentTool: "read" },
          id: runId,
          kind: "subagent",
          label: "owned fake reviewer",
          startedAt: start,
          state: "running",
          updatedAt: start,
        },
      ];
      const root = `${session().sessionFile.replace(/\.jsonl$/u, "")}/22222222-2222-4222-8222-222222222222`;
      if (modelFixture) {
        mkdirSync(root, { mode: 0o700, recursive: true });
      }
      events.emit(
        "subagent:async-started",
        modelFixture
          ? {
              id: runId,
              mode: "single",
              nestedRoute: {
                capabilityToken: "33333333-3333-4333-8333-333333333333",
                controlInbox: "/owned-route/controls",
                eventSink: "/owned-route/events",
                rootRunId: "22222222-2222-4222-8222-222222222222",
              },
              sessionId: session().sessionFile,
              sessionRoot: root,
            }
          : { asyncId: runId },
      );
      sendWidget({
        method: "setWidget",
        type: "extension_ui_request",
        widgetKey: "subagent-async",
        widgetLines: [`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify(snapshot())}`],
      });
      if (process.env.FAKE_PI_SUBAGENT_HOLD !== "1") {
        setTimeout(
          () => {
            runs = [{ ...runs[0], endedAt: Date.now(), state: "complete", updatedAt: Date.now() }];
            if (modelFixture) {
              events.emit("subagent:child-status", {});
              setTimeout(() => {
                const file = join(root, "run-0", "session.jsonl");
                mkdirSync(join(root, "run-0"), { mode: 0o700 });
                const timestamp = new Date(start).toISOString();
                const entries = [
                  {
                    cwd: root,
                    id: "scripted-child",
                    parentSession: session().sessionFile,
                    timestamp,
                    type: "session",
                    version: 3,
                  },
                  {
                    id: "assistant",
                    message: {
                      api: "fixture-api",
                      content: [{ text: "Owned fixture output", type: "text" }],
                      model: "scripted-child-actual",
                      provider: "scripted-child-provider",
                      role: "assistant",
                      stopReason: "stop",
                      timestamp: start,
                      usage: {
                        cacheRead: 0,
                        cacheWrite: 0,
                        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
                        input: 0,
                        output: 1,
                        totalTokens: 1,
                      },
                    },
                    parentId: null,
                    timestamp,
                    type: "message",
                  },
                ];
                writeFileSync(
                  file,
                  `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
                  { mode: 0o600 },
                );
                const now = Date.now();
                const completion = {
                  durationMs: now - start,
                  mode: "single",
                  results: [
                    {
                      context: "fresh",
                      index: 0,
                      sessionFile: file,
                      sessionPath: file,
                      success: true,
                    },
                  ],
                  runId,
                  sessionId: session().sessionFile,
                  state: "complete",
                  success: true,
                  timestamp: now,
                };
                events.emit("subagent:async-complete", completion);
              }, 1600);
            } else {
              events.emit("subagent:async-complete", { asyncId: runId });
            }
          },
          process.env.FAKE_PI_STREAM_SUBAGENT_INTERLEAVE === "1" ? 1600 : 800,
        );
      }
    },
  };
};
