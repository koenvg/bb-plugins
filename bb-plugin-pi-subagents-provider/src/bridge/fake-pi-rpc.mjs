#!/usr/bin/env node
import { fakeSpeedRuntime, waitForMarkerFile } from "./fake-speed-runtime.mjs";
import { fakePackageRpc } from "./subagents/fake-package-rpc.mjs";

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import path2 from "node:path";
import { pathToFileURL } from "node:url";
import { StringDecoder } from "node:string_decoder";

const { dirname, join } = path2;

const args = process.argv.slice(2);
if (args.includes("--version")) {
  if (process.env.FAKE_PI_PROCESS_LOG) {
    try {
      appendFileSync(process.env.FAKE_PI_PROCESS_LOG, `version:${process.pid}:${process.ppid}\n`);
    } catch {
      // The version command does not depend on fixture logging.
    }
  }
  if (process.env.FAKE_PI_VERSION === "crash") {
    process.stderr.write("Error: pi 0.84.0 failed to start\n    at main (pi.js:1:1)\n");
    process.exit(1);
  }
  process.stdout.write(`${process.env.FAKE_PI_VERSION ?? "0.84.0"}\n`);
  process.exit(0);
}
const flag = function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const sessionFile = args.includes("--no-session") ? undefined : flag("--session");
const extensionPath = flag("--extension");
const processLogPath = process.env.FAKE_PI_PROCESS_LOG;
const commandLogPath = process.env.FAKE_PI_COMMAND_LOG;
const supportsSettlement = process.env.FAKE_PI_SETTLEMENT !== "0";
const promptDumpPath = process.env.FAKE_PI_PROMPT_DUMP;
let delayedSettlementReportReleaseFile = process.env.FAKE_PI_SETTLEMENT_RELEASE_FILE;
if (process.env.FAKE_PI_ENV_LOG) {
  appendFileSync(process.env.FAKE_PI_ENV_LOG, `${process.env.FAKE_PI_ENV_MARKER ?? ""}\n`);
}
if (sessionFile !== undefined) {
  mkdirSync(dirname(sessionFile), { recursive: true });
  if (!existsSync(sessionFile)) {
    const header = {
      cwd: process.cwd(),
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      type: "session",
      version: 3,
    };
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf-8");
  }
}

const logProcessStep = function logProcessStep(step) {
  if (!processLogPath) {
    return;
  }
  try {
    appendFileSync(processLogPath, `${step}:${process.pid}:${process.ppid}\n`);
  } catch {
    // The child can still serve RPC when the fixture log is unavailable.
  }
};
logProcessStep("spawn");
let exiting = false;
const exit = function exit() {
  if (exiting) {
    return;
  }
  exiting = true;
  logProcessStep("exit");
  process.exit(0);
};
const hangOnClose = process.env.FAKE_PI_HANG_ON_CLOSE === "1";
process.on("SIGTERM", () => {
  if (hangOnClose) {
    return;
  }
  exit();
});
if (process.env.FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE === "1") {
  exit();
}

const MODELS = [
  {
    contextWindow: 200_000,
    id: "fake-model",
    input: ["text"],
    name: "Fake Model",
    provider: "fake-provider",
    reasoning: true,
  },
  {
    contextWindow: 32_000,
    id: "fake-mini",
    input: ["text"],
    name: "Fake Mini",
    provider: "fake-provider",
    reasoning: false,
  },
  ...[
    ["fake-gateway", "vendor/slash-model"],
    ["fake-gateway", "fake-provider/fake-model"],
    ["fake-gateway", "vendor/shared-model"],
    ["other-gateway", "vendor/shared-model"],
  ].map(([provider, id]) => ({
    contextWindow: 64_000,
    id,
    input: ["text"],
    name: id,
    provider,
    reasoning: false,
  })),
];

if (process.env.FAKE_PI_SPEED_STATE) {
  MODELS.push({
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    contextWindow: 200_000,
    id: "gpt-5.5",
    input: ["text"],
    name: "Fixture Codex",
    provider: "openai-codex",
    reasoning: true,
  });
}
const loadAvailableModels = function loadAvailableModels() {
  const modelsPath = process.env.FAKE_PI_MODELS_FILE;
  if (!modelsPath) {
    return MODELS;
  }
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf-8"));
    return Array.isArray(parsed) ? parsed : MODELS;
  } catch {
    return MODELS;
  }
};
let availableModels = loadAvailableModels();

let [model] = MODELS;
const requestedModel = flag("--model");
let spawnIndex = 1;
if (process.env.FAKE_PI_SPAWN_COUNTER_FILE) {
  try {
    spawnIndex = Number(readFileSync(process.env.FAKE_PI_SPAWN_COUNTER_FILE, "utf-8")) + 1;
  } catch {
    spawnIndex = 1;
  }
  writeFileSync(process.env.FAKE_PI_SPAWN_COUNTER_FILE, String(spawnIndex), "utf-8");
}
const ignoreRequestedModel = process.env.FAKE_PI_MISMATCH_FIRST_SPAWN === "1" && spawnIndex === 1;
if (requestedModel !== undefined && !ignoreRequestedModel) {
  const requestedProvider = flag("--provider");
  const candidates = MODELS.filter(
    (entry) => !requestedProvider || entry.provider === requestedProvider,
  );
  model =
    candidates.find((entry) => `${entry.provider}/${entry.id}` === requestedModel) ??
    candidates.find((entry) => entry.id === requestedModel) ??
    MODELS[0];
}
let thinkingLevel = flag("--thinking") ?? "medium";
let isStreaming = false;
let isCompacting = false;
let compactOnSettle = null;
let announceCompaction = null;
let leafCounter = 0;
let leafId = null;
let turnCounter = 0;
let tokens = 0;
let holdAbort = null;
const followUp = [];
const steering = [];
const extensionUiWaiters = new Map();
let endedWithStreamingFlag = false;

let heldLine = null;

const send = function send(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (heldLine === null) {
    process.stdout.write(line);
    return;
  }
  process.stdout.write(`${heldLine}${line}`);
  heldLine = null;
};
const holdUntilNextSend = function holdUntilNextSend(message) {
  heldLine = `${JSON.stringify(message)}\n`;
};
const respond = function respond(id, command, data) {
  send({
    command,
    id,
    success: true,
    type: "response",
    ...(data === undefined ? {} : { data }),
  });
};
const respondError = function respondError(id, command, error) {
  send({ command, error, id, success: false, type: "response" });
};
const event = function event(payload) {
  if (process.env.FAKE_PI_EVENT_LOG) {
    appendFileSync(process.env.FAKE_PI_EVENT_LOG, `${JSON.stringify(payload)}\n`);
  }
  send(payload);
};
const queueUpdate = function queueUpdate() {
  event({
    followUp: [...followUp],
    steering: [...steering],
    type: "queue_update",
  });
};

const extensionTools = new Map();
const extensionHandlers = new Map();
let activeTools = ["read", "bash", "edit", "write"];
const scopedModel =
  process.env.FAKE_PI_SCOPE_BY_SPAWN === "1" ? MODELS[spawnIndex === 1 ? 0 : 1] : undefined;
const modelRegistry = {
  refresh(options) {
    return Promise.try(() => {
      if (process.env.FAKE_PI_REFRESH_LOG) {
        appendFileSync(process.env.FAKE_PI_REFRESH_LOG, `${JSON.stringify(options ?? null)}\n`);
      }
      if (process.env.FAKE_PI_REFRESH_FAILURE === "hang") {
        return Promise.withResolvers().promise;
      }
      if (process.env.FAKE_PI_REFRESH_FAILURE === "reject") {
        throw new Error("scripted refresh failure");
      }
      availableModels = loadAvailableModels();
      return { aborted: false, errors: new Map() };
    });
  },
};
const speedRuntime = process.env.FAKE_PI_SPEED_STATE ? fakeSpeedRuntime(MODELS, event) : undefined;
const extensionContext = {
  cwd: process.cwd(),
  model: scopedModel ?? model,
  scopedModels: scopedModel ? [{ model: scopedModel }] : [],
  sessionManager: {
    getLeafId: () => leafId,
    getSessionFile: () => sessionFile,
    getSessionId: () =>
      sessionFile ? JSON.parse(readFileSync(sessionFile, "utf-8").split("\n")[0]).id : undefined,
  },
  ...(process.env.FAKE_PI_NO_MODEL_REGISTRY === "1" ? {} : { modelRegistry }),
  mode: "rpc",
  ...(speedRuntime ? { modelRegistry: speedRuntime.registry, ui: speedRuntime.ui } : {}),
};
await speedRuntime?.prepareSessionManager(extensionContext);
const fakeSubagents =
  process.env.FAKE_PI_SUBAGENT_PROTOCOL === "1"
    ? fakePackageRpc(
        () => ({ sessionFile, sessionId: extensionContext.sessionManager.getSessionId() }),
        event,
      )
    : undefined;

const emitExtensionEvent = async function emitExtensionEvent(type, payload = {}) {
  extensionContext.model = scopedModel ?? model;
  await Array.fromAsync(extensionHandlers.get(type) ?? [], async (handler) => {
    await handler({ type, ...payload }, extensionContext);
  });
};

let extensionGeneration = 0;
let extensionLoadPath = null;

const prepareExtensionLoadPath = async function prepareExtensionLoadPath(path) {
  const runtimeUrl = new URL(
    "core/session-manager.js",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  ).href;
  const runtimeShim = `data:text/javascript,${encodeURIComponent(`export { SessionManager } from ${JSON.stringify(runtimeUrl)}; export const VERSION = ${JSON.stringify(supportsSettlement ? (process.env.FAKE_PI_VERSION ?? "0.84.0") : "0.83.0")};`)}`;
  const aliases = new Map([
    ["@earendil-works/pi-coding-agent", runtimeShim],
    ["typebox", import.meta.resolve("typebox")],
  ]);
  let hooksRegistered = false;
  if (typeof Bun === "undefined") {
    try {
      const { registerHooks } = await import("node:module");
      if (typeof registerHooks === "function") {
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const url = aliases.get(specifier);
            return url ? { shortCircuit: true, url } : nextResolve(specifier, context);
          },
        });
        hooksRegistered = true;
      }
    } catch {
      hooksRegistered = false;
    }
  }
  let loadPath = path;
  if (!hooksRegistered) {
    const pkgRoot = join(import.meta.dirname, "../..");
    const staging = mkdtempSync(join(pkgRoot, "node_modules", ".fake-pi-ext-"));
    writeFileSync(
      `${staging}/extension.mjs`,
      readFileSync(path, "utf-8").replaceAll(
        '"@earendil-works/pi-coding-agent"',
        JSON.stringify(runtimeShim),
      ),
    );
    loadPath = `${staging}/extension.mjs`;
    process.on("exit", () => {
      try {
        rmSync(staging, { force: true, recursive: true });
      } catch {
        // The test's outer cleanup can remove leftover staging files.
      }
    });
  }
  return loadPath;
};

const loadExtension = async function loadExtension(path) {
  extensionLoadPath ??= prepareExtensionLoadPath(path);
  const loadUrl = pathToFileURL(await extensionLoadPath);
  loadUrl.searchParams.set("generation", String((extensionGeneration += 1)));
  const module = await import(loadUrl.href);
  await module.default({
    events: fakeSubagents?.events,
    getActiveTools: () => [...activeTools],
    getCommands: () =>
      fakeSubagents && process.env.FAKE_PI_INSPECTION_UNSUPPORTED !== "1"
        ? [{ name: "subagents-inspect-rpc", source: "extension" }]
        : [],
    on(type, handler) {
      const handlers = extensionHandlers.get(type) ?? [];
      handlers.push(handler);
      extensionHandlers.set(type, handlers);
    },
    registerProvider: (provider) => speedRuntime?.register(provider),
    registerTool(tool) {
      extensionTools.set(tool.name, tool);
      if (process.env.FAKE_PI_TOOLS_DUMP) {
        appendFileSync(
          process.env.FAKE_PI_TOOLS_DUMP,
          `${JSON.stringify({ description: tool.description, name: tool.name, parameters: tool.parameters })}\n`,
        );
      }
    },
    setActiveTools(names) {
      activeTools = [...names];
    },
  });
  if (process.env.FAKE_PI_NO_SESSION_START !== "1") {
    await emitExtensionEvent("session_start");
  }
};

const runExtensionTool = async function runExtensionTool(name, toolArgs) {
  const tool = extensionTools.get(name);
  const toolCallId = `call-${turnCounter}`;
  event({
    args: toolArgs,
    toolCallId,
    toolName: name,
    type: "tool_execution_start",
  });
  let result;
  let isError = false;
  try {
    result = tool
      ? await tool.execute(toolCallId, toolArgs, new AbortController().signal)
      : { content: [{ text: `no tool ${name}`, type: "text" }], details: {} };
  } catch (error) {
    isError = true;
    result = {
      content: [
        {
          text: error instanceof Error ? error.message : String(error),
          type: "text",
        },
      ],
    };
  }
  event({
    isError,
    result,
    toolCallId,
    toolName: name,
    type: "tool_execution_end",
  });
  return result;
};

const runHeldPrompt = async function runHeldPrompt(text) {
  if (text === "/wait-hold") {
    event({
      args: {},
      toolCallId: "wait-1",
      toolName: "subagent_wait",
      type: "tool_execution_start",
    });
  }
  const { promise, resolve } = Promise.withResolvers();
  holdAbort = resolve;
  const released = await promise;
  holdAbort = null;
  if (text === "/wait-hold") {
    event({
      isError: released !== "steer",
      result: {
        content: [
          {
            text: released === "steer" ? "Subagent finished" : "Wait interrupted",
            type: "text",
          },
        ],
      },
      toolCallId: "wait-1",
      toolName: "subagent_wait",
      type: "tool_execution_end",
    });
  }
  if (released === "steer") {
    const steerText = process.env.FAKE_PI_DROP_STEER_AT_END === "1" ? null : steering.shift();
    if (steerText !== null && steerText !== undefined) {
      queueUpdate();
    }
    const reply =
      steerText === null || steerText === undefined ? "Held run ended" : `Steered: ${steerText}`;
    const steered = {
      content: [{ text: reply, type: "text" }],
      model: model.id,
      provider: model.provider,
      role: "assistant",
      stopReason: "stop",
      usage: { input: 12, output: 5, totalTokens: 17 },
    };
    event({
      message: { content: [], role: "assistant" },
      type: "message_start",
    });
    event({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: reply,
        type: "text_delta",
      },
      message: steered,
      type: "message_update",
    });
    event({ message: steered, type: "message_end" });
    event({ message: steered, toolResults: [], type: "turn_end" });
    leafCounter += 1;
    leafId = `leaf-${leafCounter}`;
    const messages = [{ content: text, role: "user" }, steered];
    await emitExtensionEvent("agent_end", { messages });
    endedWithStreamingFlag = process.env.FAKE_PI_STREAMING_AFTER_END === "1";
    event({ messages, type: "agent_end" });
    isStreaming = endedWithStreamingFlag;
    return;
  }
  const message = {
    content: [{ text: "", type: "text" }],
    model: model.id,
    provider: model.provider,
    role: "assistant",
    stopReason: "aborted",
    usage: { input: 1, output: 0, totalTokens: 1 },
  };
  event({ message, toolResults: [], type: "turn_end" });
  await emitExtensionEvent("agent_end", { messages: [message] });
  event({ messages: [message], type: "agent_end" });
  isStreaming = false;
};

const requestUiResponse = function requestUiResponse(uiId, spec) {
  const { promise, resolve, reject } = Promise.withResolvers();
  try {
    extensionUiWaiters.set(uiId, resolve);
    send({
      id: uiId,
      method: spec.method,
      title: spec.title,
      type: "extension_ui_request",
      ...(spec.options ? { options: spec.options } : {}),
      ...(spec.message ? { message: spec.message } : {}),
      ...(spec.placeholder ? { placeholder: spec.placeholder } : {}),
      ...(spec.prefill ? { prefill: spec.prefill } : {}),
    });
  } catch (error) {
    reject(error);
  }
  return promise;
};

const runUiPrompt = async function runUiPrompt(text, uiMatch) {
  const spec = JSON.parse(uiMatch[1]);
  const uiId = `ui-${turnCounter}`;
  const fireAndForget = [
    "notify",
    "setStatus",
    "setWidget",
    "setTitle",
    "set_editor_text",
  ].includes(spec.method);
  const response = fireAndForget ? null : await requestUiResponse(uiId, spec);
  const reply = `UI said: ${JSON.stringify(response)}`;
  const assistant = {
    content: [{ text: reply, type: "text" }],
    model: model.id,
    provider: model.provider,
    role: "assistant",
    stopReason: "stop",
    usage: { input: 12, output: 5, totalTokens: 17 },
  };
  event({
    message: { content: [], role: "assistant" },
    type: "message_start",
  });
  event({
    assistantMessageEvent: {
      contentIndex: 0,
      delta: reply,
      type: "text_delta",
    },
    message: assistant,
    type: "message_update",
  });
  event({ message: assistant, type: "message_end" });
  event({ message: assistant, toolResults: [], type: "turn_end" });
  tokens += 17;
  leafCounter += 1;
  leafId = `leaf-${leafCounter}`;
  const messages = [{ content: text, role: "user" }, assistant];
  await emitExtensionEvent("agent_end", { messages });
  event({ messages, type: "agent_end" });
  isStreaming = false;
};

const emitFixtureRecovery = async function emitFixtureRecovery(text) {
  if (text === "/failed-then-queued") {
    const messages = [
      {
        content: [],
        errorMessage: "scripted unrecovered failure",
        role: "assistant",
        stopReason: "error",
      },
    ];
    await emitExtensionEvent("agent_end", { messages });
    event({ messages, type: "agent_end", willRetry: false });
    queueUpdate();
    await emitExtensionEvent("agent_start");
    event({ type: "agent_start" });
  }
  if (text === "/native-retry" || text === "/native-overflow") {
    const messages = [
      {
        content: [],
        errorMessage: "scripted recoverable failure",
        role: "assistant",
        stopReason: "error",
      },
    ];
    await emitExtensionEvent("agent_end", { messages });
    event({ messages, type: "agent_end", willRetry: text === "/native-retry" });
    if (text === "/native-retry") {
      event({ attempt: 1, maxAttempts: 3, type: "auto_retry_start" });
      event({ attempt: 1, success: true, type: "auto_retry_end" });
    } else {
      event({ reason: "overflow", type: "compaction_start" });
      event({
        aborted: false,
        reason: "overflow",
        type: "compaction_end",
        willRetry: true,
      });
    }
    await emitExtensionEvent("agent_start");
    event({ type: "agent_start" });
  }
};

const emitFixturePostTurn = function emitFixturePostTurn(text, overflowFailure) {
  if (text === "/retry-exhausted") {
    event({
      attempt: 3,
      finalError: "scripted run failure",
      success: false,
      type: "auto_retry_end",
    });
  }
  const optionalOverflow = text === "/stop-overflow-cancel" || text === "/stop-overflow-error";
  const compactionError = text === "/overflow-failed" || text === "/stop-overflow-error";
  if (overflowFailure || optionalOverflow || text === "/threshold-cancel") {
    event({
      reason: overflowFailure || optionalOverflow ? "overflow" : "threshold",
      type: "compaction_start",
    });
    event({
      aborted: !compactionError,
      reason: overflowFailure || optionalOverflow ? "overflow" : "threshold",
      type: "compaction_end",
      willRetry: false,
      ...(compactionError ? { errorMessage: "overflow recovery exhausted" } : {}),
    });
  }
};

const scriptedReply = function scriptedReply(text, toolMatch, toolResultText) {
  const aborted = text === "/unexpected-abort";
  const overflowFailure = text === "/overflow-failed" || text === "/overflow-aborted";
  const failed = text === "/fail-run" || text === "/retry-exhausted" || aborted;
  let reply = "";
  if (!failed) {
    if (toolMatch) {
      reply = `Tool said: ${toolResultText}`;
    } else {
      reply =
        process.env.FAKE_PI_STREAM_SUBAGENT_INTERLEAVE === "1" ? "AB" : `Response to: ${text}`;
    }
  }
  let outcome = { stopReason: overflowFailure ? "length" : "stop" };
  if (aborted) {
    outcome = { stopReason: "aborted" };
  } else if (failed) {
    outcome = { errorMessage: "scripted run failure", stopReason: "error" };
  }
  const assistant = {
    content: [{ text: reply, type: "text" }],
    model: model.id,
    provider: model.provider,
    role: "assistant",
    usage: { input: 12, output: 5, totalTokens: 17 },
    ...outcome,
  };
  return { assistant, failed, overflowFailure, reply };
};

const runPrompt = async function runPrompt(text) {
  isStreaming = true;
  turnCounter += 1;
  if (["/compact-on-settle", "/compact-on-settle-late"].includes(text)) {
    compactOnSettle = text;
  }
  if (text === "/reload") {
    await emitExtensionEvent("session_shutdown");
    extensionTools.clear();
    extensionHandlers.clear();
    await loadExtension(extensionPath);
  }
  await emitExtensionEvent("agent_start");
  event({ type: "agent_start" });
  event({ type: "turn_start" });
  const nativeFailure = await speedRuntime?.runNativeFailure(model, text);
  if (nativeFailure) {
    event({ message: { content: [], role: "assistant" }, type: "message_start" });
    event({ message: nativeFailure, type: "message_end" });
    event({ message: nativeFailure, toolResults: [], type: "turn_end" });
    const messages = [{ content: text, role: "user" }, nativeFailure];
    await emitExtensionEvent("agent_end", { messages });
    event({ messages, type: "agent_end" });
    isStreaming = false;
    return;
  }
  if (text === "/observe-background") {
    fakeSubagents?.start();
  }
  if (text === "/hold" || text === "/wait-hold") {
    await runHeldPrompt(text);
    return;
  }
  if (text === "/die") {
    process.exit(0);
  }
  const uiMatch = text.match(/^\/ui (?<payload>\{.*\})$/su);
  if (uiMatch) {
    await runUiPrompt(text, uiMatch);
    return;
  }
  let toolResultText = "";
  const toolMatch = text.match(/^\/tool (?<tool>\S+) ?(?<input>.*)$/su);
  if (toolMatch) {
    let toolArgs = {};
    try {
      toolArgs = toolMatch[2] ? JSON.parse(toolMatch[2]) : {};
    } catch {
      toolArgs = { raw: toolMatch[2] };
    }
    const result = await runExtensionTool(toolMatch[1], toolArgs);
    toolResultText = (result?.content ?? [])
      .filter((block) => block && block.type === "text")
      .map((block) => block.text)
      .join("\n");
  }
  if (["/failed-then-queued", "/native-retry", "/native-overflow"].includes(text)) {
    await emitFixtureRecovery(text);
  }
  const { failed, overflowFailure, reply, assistant } = scriptedReply(
    text,
    toolMatch,
    toolResultText,
  );
  event({ message: { content: [], role: "assistant" }, type: "message_start" });
  if (!failed) {
    event({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: process.env.FAKE_PI_STREAM_SUBAGENT_INTERLEAVE === "1" ? "A" : reply,
        type: "text_delta",
      },
      message: assistant,
      type: "message_update",
    });
    if (process.env.FAKE_PI_STREAM_SUBAGENT_INTERLEAVE === "1") {
      await sleep(600);
      event({
        assistantMessageEvent: { contentIndex: 0, delta: "B", type: "text_delta" },
        message: assistant,
        type: "message_update",
      });
    }
  }
  event({ message: assistant, type: "message_end" });
  event({ message: assistant, toolResults: [], type: "turn_end" });
  tokens += 17;
  leafCounter += 1;
  leafId = `leaf-${leafCounter}`;
  const messages = [{ content: text, role: "user" }, assistant];
  await emitExtensionEvent("agent_end", { messages });
  event({ messages, type: "agent_end" });
  emitFixturePostTurn(text, overflowFailure);
  isStreaming = false;
};

const waitForCompactionRelease = async function waitForCompactionRelease() {
  const releasePath = process.env.FAKE_PI_COMPACTION_RELEASE_FILE;
  if (releasePath !== undefined) {
    await waitForMarkerFile(releasePath);
  }
};

const announcePendingCompaction = () => {
  announceCompaction = null;
  event({ reason: "manual", type: "compaction_start" });
};

const startExtensionCompaction = function startExtensionCompaction(mode) {
  isCompacting = true;
  if (mode === "/compact-on-settle") {
    announcePendingCompaction();
  } else {
    announceCompaction = announcePendingCompaction;
  }
  const finishCompaction = async function finishCompaction() {
    await waitForCompactionRelease();
    announceCompaction?.();
    event({ aborted: false, reason: "manual", type: "compaction_end" });
    isCompacting = false;
    leafCounter += 1;
    leafId = `leaf-${leafCounter}`;
  };
  void finishCompaction();
};

const emitSettlement = async function emitSettlement() {
  if (!supportsSettlement) {
    return;
  }
  if (compactOnSettle !== null) {
    startExtensionCompaction(compactOnSettle);
    compactOnSettle = null;
  }
  if (process.env.FAKE_PI_FINAL_LEAF) {
    leafId = process.env.FAKE_PI_FINAL_LEAF;
  }
  const payload =
    process.env.FAKE_PI_SETTLED_ABORTED === undefined
      ? {}
      : { aborted: JSON.parse(process.env.FAKE_PI_SETTLED_ABORTED) };
  if (delayedSettlementReportReleaseFile === undefined) {
    await emitExtensionEvent("agent_settled", payload);
    event({ type: "agent_settled", ...payload });
  } else {
    const releaseFile = delayedSettlementReportReleaseFile;
    delayedSettlementReportReleaseFile = undefined;
    event({ type: "agent_settled", ...payload });
    await waitForMarkerFile(releaseFile);
    await emitExtensionEvent("agent_settled", payload);
  }
  if (process.env.FAKE_PI_DUPLICATE_SETTLED === "1") {
    await emitExtensionEvent("agent_settled", payload);
    event({ type: "agent_settled", ...payload });
  }
};

const followUpRequests = function* followUpRequests() {
  while (followUp.length > 0) {
    const text = followUp.shift();
    queueUpdate();
    yield runPrompt(text);
  }
};

const drainFollowUps = async function drainFollowUps() {
  await Array.fromAsync(followUpRequests());
};

const handlePrompt = async function handlePrompt(command) {
  const { id } = command;
  if (String(command.message).startsWith("/subagents-inspect-rpc ")) {
    if (fakeSubagents && process.env.FAKE_PI_INSPECTION_UNSUPPORTED !== "1") {
      fakeSubagents.inspect(command.message);
    }
    // The injected input guard handles missing capability without a model turn.
    respond(id, "prompt", { disposition: "handled" });
    return;
  }
  if (promptDumpPath) {
    writeFileSync(promptDumpPath, JSON.stringify(command), "utf-8");
  }
  if (isCompacting) {
    respondError(
      id,
      "prompt",
      "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
    );
    announceCompaction?.();
    return;
  }
  speedRuntime?.appendUserMessage(extensionContext, command.message);
  if (isStreaming && command.streamingBehavior === "steer") {
    steering.push(command.message);
    queueUpdate();
    if (process.env.FAKE_PI_BATCH_STEER_REPLY === "1" && holdAbort) {
      holdUntilNextSend({
        command: "prompt",
        id,
        success: true,
        type: "response",
      });
    } else {
      respond(id, "prompt");
    }
    if (holdAbort) {
      holdAbort("steer");
    }
    return;
  }
  if (isStreaming) {
    followUp.push(command.message);
    queueUpdate();
    respond(id, "prompt");
    return;
  }
  respond(id, "prompt");
  await runPrompt(command.message);
  await drainFollowUps();
  await emitSettlement();
};

const handle = async function handle(command) {
  const { id } = command;
  if (commandLogPath) {
    appendFileSync(commandLogPath, `${command.type}\n`);
  }
  switch (command.type) {
    case "switch_session": {
      extensionContext.sessionManager.setSessionFile(command.sessionPath);
      respond(id, "switch_session", { cancelled: false });
      return;
    }
    case "get_state": {
      if (process.env.FAKE_PI_FAIL_GET_STATE === "1") {
        respondError(id, "get_state", "probe failed");
        return;
      }
      respond(id, "get_state", {
        autoCompactionEnabled: true,
        followUpMode: "one-at-a-time",
        isCompacting,
        isStreaming,
        messageCount: turnCounter * 2,
        model,
        pendingMessageCount: followUp.length,
        sessionFile,
        sessionId: "fake-session",
        steeringMode: "one-at-a-time",
        thinkingLevel,
      });
      return;
    }
    case "get_available_models": {
      respond(id, "get_available_models", { models: availableModels });
      if (process.env.FAKE_PI_EXIT_AFTER_FIRST_AVAILABLE === "1" && spawnIndex === 1) {
        setTimeout(exit, 25);
      }
      return;
    }
    case "set_model": {
      const found = MODELS.find(
        (entry) => entry.provider === command.provider && entry.id === command.modelId,
      );
      if (!found) {
        respondError(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
        return;
      }
      model = found;
      respond(id, "set_model", model);
      return;
    }
    case "set_thinking_level": {
      thinkingLevel = command.level;
      respond(id, "set_thinking_level");
      return;
    }
    case "get_session_stats": {
      respond(id, "get_session_stats", {
        assistantMessages: turnCounter,
        contextUsage: {
          contextWindow: model.contextWindow,
          percent: 0,
          tokens,
        },
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
        sessionFile,
        sessionId: "fake-session",
        tokens: {
          cacheRead: 0,
          cacheWrite: 0,
          input: 0,
          output: 0,
          total: tokens,
        },
        toolCalls: 0,
        toolResults: 0,
        totalMessages: turnCounter * 2,
        userMessages: turnCounter,
      });
      return;
    }
    case "prompt": {
      await handlePrompt(command);
      return;
    }
    case "steer": {
      respond(id, "steer");
      return;
    }
    case "abort": {
      if (holdAbort) {
        holdAbort("abort");
        await sleep(5);
      }
      isStreaming = false;
      endedWithStreamingFlag = false;
      respond(id, "abort");
      return;
    }
    case "compact": {
      isCompacting = true;
      event({ reason: "manual", type: "compaction_start" });
      await sleep(5);
      if (turnCounter === 0) {
        const errorMessage = "Compaction failed: Nothing to compact (session too small)";
        event({
          aborted: false,
          errorMessage,
          reason: "manual",
          type: "compaction_end",
          willRetry: false,
        });
        isCompacting = false;
        respondError(id, "compact", "Nothing to compact (session too small)");
        return;
      }
      event({ aborted: false, reason: "manual", type: "compaction_end" });
      isCompacting = false;
      leafCounter += 1;
      leafId = `leaf-${leafCounter}`;
      respond(id, "compact", {
        firstKeptEntryId: leafId,
        summary: "scripted summary",
        tokensBefore: tokens,
      });
      return;
    }
    default: {
      respondError(id, command.type, `Unknown command "${command.type}"`);
    }
  }
};

const readLines = function readLines(input, onLine) {
  const decoder = new StringDecoder("utf-8");
  let pending = "";
  input.on("data", (chunk) => {
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const index = text.indexOf("\n", start);
      if (index === -1) {
        pending += text.slice(start);
        return;
      }
      const line = pending + text.slice(start, index);
      pending = "";
      start = index + 1;
      onLine(line);
    }
  });
};

const loaded = extensionPath ? loadExtension(extensionPath) : Promise.resolve();
let chain = loaded;
readLines(process.stdin, (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let command;
  try {
    command = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (command.type === "extension_ui_response") {
    const waiter = extensionUiWaiters.get(command.id);
    extensionUiWaiters.delete(command.id);
    const uiLogPath = process.env.FAKE_PI_UI_LOG;
    if (uiLogPath) {
      appendFileSync(uiLogPath, `${JSON.stringify(command)}\n`);
    }
    waiter?.(command);
    return;
  }
  if (
    command.type === "abort" ||
    command.type === "get_state" ||
    command.type === "get_session_stats" ||
    (command.type === "prompt" && (supportsSettlement || command.streamingBehavior === "steer"))
  ) {
    void loaded.then(() => handle(command));
    return;
  }
  chain = chain.then(() => handle(command));
});
process.stdin.on("end", () => {
  if (!hangOnClose) {
    exit();
  }
});
process.stdin.on("close", () => {
  if (!hangOnClose) {
    exit();
  }
});
if (hangOnClose) {
  setInterval(() => null, 60_000);
}
