#!/usr/bin/env node

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path2 from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  buildShellEnvOverrides,
  bridgeRequestEnvelopeSchema,
  createBridgeIo,
  createBridgeLineHandler,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  isStandaloneBuiltinCompactCommand,
  modelListParamsSchema,
  runBridgeRequest,
  skillsConfigureParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type {
  BridgeToolCallRequest,
  InitializeResult,
  ThreadDelta,
  ThreadEventContextWindowUsage,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";
import { createPiDeltaTranslator } from "../delta-translation.js";
import { buildPiSessionParams, buildPiTurnOptions } from "../session-params.js";
import type { PiSessionParams } from "../session-params.js";
import { piSessionNeedsRelocation } from "./session-cwd.js";
import { BB_PI_EXTENSION_SOURCE } from "./bb-pi-extension.js";
import { createExtensionUiCoordinator } from "./extension-ui.js";
import type { ExtensionUiCoordinator } from "./extension-ui.js";
import type { InteractionUiRequest } from "../extension-ui-contract.js";
import {
  getPiInstallGate,
  getPiProviderInstallationRun,
  getPiProviderInstallationStatus,
  piHealthResult,
  resetPiInstallGateForTests,
} from "./provider-maintenance.js";
import { closeAllPiCatalogs, createLiveContextWindowResolver, getPiCatalog } from "./catalog.js";
import { experimental_closeAllPiRpcChildrenForTests } from "./rpc-child.js";
import { PiRpcSession } from "./rpc-session.js";
import type { PiRpcSessionOptions, ToolCallForwarder } from "./rpc-session.js";
import { resolvePiBridgeSessionDir, resolvePiSessionFilePath } from "./session-paths.js";
import { extractPiPromptInput, extractPrivateSpeedCommand } from "./turn-input.js";
import { createSubagentObservation } from "./subagents/observation.js";
import type { SubagentObservation } from "./subagents/observation.js";
import { createViewStore } from "./subagents/view-store.js";
import { VIEW_EXTENSION_KIND } from "../subagents-contract.js";

const { join } = path2;

const piCommandSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("initialize"),
    params: initializeParamsSchema,
  }),
  z.object({ method: z.literal("model/list"), params: modelListParamsSchema }),
  z.object({
    method: z.literal("provider/health"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/usage"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/status"),
    params: providerInstallationStatusParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/run"),
    params: providerInstallationRunParamsSchema,
  }),
  z.object({
    method: z.literal("thread/start"),
    params: threadStartParamsSchema,
  }),
  z.object({
    method: z.literal("thread/resume"),
    params: threadResumeParamsSchema,
  }),
  z.object({
    method: z.literal("thread/fork"),
    params: threadForkParamsSchema,
  }),
  z.object({ method: z.literal("turn/start"), params: turnStartParamsSchema }),
  z.object({ method: z.literal("turn/steer"), params: turnSteerParamsSchema }),
  z.object({
    method: z.literal("thread/stop"),
    params: threadStopParamsSchema,
  }),
  z.object({
    method: z.literal("thread/discard"),
    params: threadDiscardParamsSchema,
  }),
  z.object({
    method: z.literal("skills/configure"),
    params: skillsConfigureParamsSchema,
  }),
]);

type PiCommand = z.infer<typeof piCommandSchema>;

const piCommandMethodValues = piCommandSchema.options.map((option) => option.shape.method.value);

type DecodedPiBridgeRequest =
  | { kind: "request"; request: PiCommand & { id: string | number } }
  | { kind: "unknown-method"; id: string | number; method: string }
  | {
      kind: "invalid-params";
      id: string | number;
      method: string;
      issues: string;
    }
  | { kind: "ignored" };

const decodePiJsonRpcRequest = function decodePiJsonRpcRequest(
  raw: unknown,
): DecodedPiBridgeRequest {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { kind: "ignored" };
  }
  const command = piCommandSchema.safeParse({
    method: envelope.data.method,
    params: envelope.data.params ?? {},
  });
  if (command.success) {
    return {
      kind: "request",
      request: { ...command.data, id: envelope.data.id },
    };
  }
  if (!(piCommandMethodValues as readonly string[]).includes(envelope.data.method)) {
    return {
      id: envelope.data.id,
      kind: "unknown-method",
      method: envelope.data.method,
    };
  }
  return {
    id: envelope.data.id,
    issues: command.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; "),
    kind: "invalid-params",
    method: envelope.data.method,
  };
};

interface BridgeEventNotification {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

interface CurrentThreadSessionArgs {
  sessionSerial: number;
  threadId: string;
}

interface ThreadSession {
  session: PiRpcSession;
  sessionSerial: number;
  observation: SubagentObservation;
  observationReady: boolean;
  nativeTurnObserved: boolean;
  nativeTurnActive: boolean;
  closing: boolean;
  providerThreadId: string;
  cwd: string;
  construction: PiSessionParams;
  constructionModel: { provider: string; id: string } | undefined;
}

let sessionSerialCounter = 0;
const THREAD_STOP_CLOSE_TIMEOUT_MS = 8000;

const { send, sendResult, sendError } = createBridgeIo<
  BridgeEventNotification | BridgeToolCallRequest | InteractionUiRequest
>();

const sessions = new Map<string, ThreadSession>();
// Presentation history only; PiRpcSession remains the single process/session owner.
const subagentViews = new Map<string, ReturnType<typeof createViewStore>>();
const closingSessions = new Map<string, Promise<string | undefined>>();
const { forwardToolCall, handleToolCallResponse, resolvePendingToolCalls } =
  createPendingToolCallTracker({ sendToolCall: send });

const extensionUi: ExtensionUiCoordinator = createExtensionUiCoordinator({
  sendInteractionRequest: send,
  sendRequestCancelled: (requestId) =>
    send({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.requestCancelled,
      params: { requestId },
    }),
  sendThreadDeltas: (threadId, deltas) => sendThreadDeltas(threadId, deltas),
});

let configuredSkillPaths: string[] | null = null;

let scratchDir: string | null = null;
let scratchDirIsPrivate = false;
let extensionPath: string | null = null;

const requireScratchDir = function requireScratchDir(): string {
  if (scratchDir === null) {
    scratchDir = join(
      tmpdir(),
      `bb-pi-bridge-${process.pid}-${Math.random().toString(16).slice(2)}`,
    );
    scratchDirIsPrivate = true;
    mkdirSync(scratchDir, { recursive: true });
  }
  return scratchDir;
};

const requireExtensionPath = function requireExtensionPath(): string {
  if (extensionPath === null) {
    const path = join(requireScratchDir(), "bb-pi-extension.mjs");
    writeFileSync(path, BB_PI_EXTENSION_SOURCE, "utf-8");
    extensionPath = path;
  }
  return extensionPath;
};

const contextWindows = createLiveContextWindowResolver();
const piDeltaTranslator = createPiDeltaTranslator({
  resolveModelContextWindow: contextWindows.resolve,
});

const createForwardToolCall = function createForwardToolCall(
  getThreadId: () => string,
): ToolCallForwarder {
  return (toolName, args) => {
    const threadId = getThreadId();
    const threadSession = sessions.get(threadId);
    if (!threadSession || threadSession.closing) {
      return Promise.resolve({
        content: "Thread session not found",
        isError: true,
      });
    }
    return forwardToolCall({
      arguments: args,
      providerThreadId: threadSession.providerThreadId,
      scope: threadSession,
      threadId,
      toolName,
    });
  };
};

const pruneSubagentViews = function pruneSubagentViews(): void {
  for (const [threadId, view] of subagentViews) {
    if (subagentViews.size <= 64) {
      break;
    }
    if (sessions.has(threadId)) {
      continue;
    }
    view.retire();
    subagentViews.delete(threadId);
  }
};

const closeThreadSession = function closeThreadSession(args: {
  message: string;
  threadId: string;
}): Promise<string | undefined> {
  return Promise.try(() => {
    const existingClose = closingSessions.get(args.threadId);
    if (existingClose) {
      return existingClose;
    }
    const threadSession = sessions.get(args.threadId);
    if (!threadSession) {
      return;
    }
    threadSession.observation.dispose("release");
    threadSession.closing = true;
    resolvePendingToolCalls(threadSession, args.message);
    extensionUi.cancelPendingForScope(threadSession);
    const closePromise = Promise.resolve()
      .then(() => threadSession.session.closeGracefully(THREAD_STOP_CLOSE_TIMEOUT_MS))
      .finally(() => {
        if (sessions.get(args.threadId) === threadSession) {
          sessions.delete(args.threadId);
        }
        closingSessions.delete(args.threadId);
        pruneSubagentViews();
      });
    closingSessions.set(args.threadId, closePromise);
    return closePromise;
  });
};

const closeThreadSessionsGracefully = async function closeThreadSessionsGracefully(
  message: string,
): Promise<void> {
  await Promise.all(
    [...sessions.keys()].map((threadId) => closeThreadSession({ message, threadId })),
  );
};

const sendThreadDeltas = function sendThreadDeltas(
  threadId: string,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) {
    return;
  }
  send({
    jsonrpc: "2.0",
    method: THREAD_DELTA_NOTIFICATION_METHOD,
    params: { deltas: [...deltas], threadId },
  });
};

const emitForSession = function emitForSession(
  threadId: string,
  method: string,
  params: Record<string, unknown>,
): void {
  const deltas = piDeltaTranslator.translate(
    { jsonrpc: "2.0", method, params },
    { cwd: sessions.get(threadId)?.cwd, threadId },
  );
  sendThreadDeltas(threadId, deltas);
  const current = sessions.get(threadId);
  if (current) {
    for (const delta of deltas) {
      if (delta.kind === "turn.open") {
        current.nativeTurnObserved = true;
        current.nativeTurnActive = true;
      } else if (
        delta.kind === "turn.boundary" ||
        (delta.kind === "provider.error" && delta.settlesTurn === true)
      ) {
        current.nativeTurnActive = false;
        current.observation.hint();
      }
    }
  }
};

const sendThreadIdentity = function sendThreadIdentity(
  threadId: string,
  providerThreadId: string,
): void {
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.threadIdentity,
    params: { providerThreadId, sessionRestorable: true, threadId },
  });
};

const sendSessionScopedError = function sendSessionScopedError(
  threadId: string,
  providerThreadId: string,
  message: string,
): void {
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.error,
    params: { message, providerThreadId, threadId },
  });
};

const emitSessionError = function emitSessionError(
  threadSession: ThreadSession,
  threadId: string,
  message: string,
): void {
  emitForSession(threadId, "error", { message, threadId });
  sendSessionScopedError(threadId, threadSession.providerThreadId, message);
};

const toContextWindowUsagePayload = function toContextWindowUsagePayload(
  contextUsage: { tokens: number | null; contextWindow: number } | null,
): ThreadEventContextWindowUsage | null {
  if (!contextUsage) {
    return null;
  }
  return {
    estimated: true,
    modelContextWindow: contextUsage.contextWindow > 0 ? contextUsage.contextWindow : null,
    usedTokens: contextUsage.tokens,
  };
};

const emitContextWindowUsage = function emitContextWindowUsage(threadId: string): void {
  const threadSession = sessions.get(threadId);
  if (!threadSession) {
    return;
  }
  const contextWindowUsage = toContextWindowUsagePayload(threadSession.session.getContextUsage());
  if (!contextWindowUsage) {
    return;
  }
  emitForSession(threadId, "thread/contextWindowUsage/updated", {
    contextWindowUsage,
    threadId,
  });
};

const nextSessionSerial = function nextSessionSerial(): number {
  sessionSerialCounter += 1;
  return sessionSerialCounter;
};

const getCurrentThreadSession = function getCurrentThreadSession(
  args: CurrentThreadSessionArgs,
): ThreadSession | undefined {
  const threadSession = sessions.get(args.threadId);
  if (
    !threadSession ||
    threadSession.closing ||
    threadSession.sessionSerial !== args.sessionSerial
  ) {
    return undefined;
  }
  return threadSession;
};

const createOnPiEvent = function createOnPiEvent(
  args: CurrentThreadSessionArgs,
): (event: Record<string, unknown>) => void {
  return (event) => {
    const threadSession = getCurrentThreadSession(args);
    if (!threadSession) {
      return;
    }
    threadSession.observation.tool(event);
    emitForSession(args.threadId, "sdk/message", {
      message: event,
      threadId: args.threadId,
    });
    if (event.type === "turn_end" || event.type === "compaction_end") {
      emitContextWindowUsage(args.threadId);
    }
  };
};

const createOnExtensionUiRequest = function createOnExtensionUiRequest(
  args: CurrentThreadSessionArgs,
): (request: Record<string, unknown>) => void {
  return (request) => {
    const threadSession = getCurrentThreadSession(args);
    if (!threadSession || threadSession.closing) {
      return;
    }
    if (threadSession.observation.widget(request)) {
      return;
    }
    extensionUi.handle({
      providerThreadId: threadSession.providerThreadId,
      request,
      respond: (requestId, fields) => threadSession.session.respondToExtensionUi(requestId, fields),
      scope: threadSession,
      threadId: args.threadId,
    });
  };
};

const reportSessionError = function reportSessionError(
  args: CurrentThreadSessionArgs & { error: unknown },
): void {
  const threadSession = getCurrentThreadSession(args);
  if (!threadSession) {
    return;
  }
  emitSessionError(
    threadSession,
    args.threadId,
    args.error instanceof Error ? args.error.message : String(args.error),
  );
};

const createOnSessionDone = function createOnSessionDone(
  args: CurrentThreadSessionArgs,
): (error?: unknown) => void {
  return (error?: unknown) => {
    if (error) {
      reportSessionError({ ...args, error });
      return;
    }
    const threadSession = getCurrentThreadSession(args);
    if (!threadSession) {
      return;
    }
    const closeEndedSession = async function closeEndedSession(providerThreadId: string) {
      try {
        await closeThreadSession({
          message: "Pi session ended while tool call was pending",
          threadId: args.threadId,
        });
      } catch (shutdownError) {
        sendSessionScopedError(
          args.threadId,
          providerThreadId,
          shutdownError instanceof Error ? shutdownError.message : String(shutdownError),
        );
      }
    };
    void closeEndedSession(threadSession.providerThreadId);
  };
};

const reportPromptSettled = function reportPromptSettled(args: {
  error?: unknown;
  sessionSerial: number;
  threadId: string;
}): void {
  const threadSession = getCurrentThreadSession(args);
  if (!threadSession) {
    return;
  }
  let errorMessage: string | undefined;
  if (args.error !== undefined) {
    errorMessage = args.error instanceof Error ? args.error.message : String(args.error);
  }
  emitForSession(args.threadId, "pi/prompt/settled", {
    status: errorMessage === undefined ? "completed" : "failed",
    threadId: args.threadId,
    ...(errorMessage === undefined ? {} : { error: errorMessage }),
  });
};

const piBridgeErrorCode = function piBridgeErrorCode(error: unknown): number {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT
  ) {
    return BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT;
  }
  return BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR;
};

const handleModelList = async function handleModelList(
  id: string | number,
  params: { cwd?: string },
): Promise<void> {
  const gate = await getPiInstallGate();
  if (!gate.ok) {
    sendError(
      id,
      gate.status === "not_installed" ? BRIDGE_JSON_RPC_ERRORS.MISSING_EXECUTABLE : -32_000,
      gate.status === "not_installed"
        ? "Could not find the pi CLI on this host. Install @earendil-works/pi-coding-agent and retry."
        : (gate.statusMessage ?? "Pi is not supported on this host."),
    );
    return;
  }
  try {
    const catalog = await getPiCatalog(params.cwd ?? process.cwd(), requireExtensionPath());
    contextWindows.learn(await catalog.rawModels());
    sendResult(id, await catalog.listModels());
  } catch (error) {
    sendError(id, piBridgeErrorCode(error), error instanceof Error ? error.message : String(error));
  }
};

const handleProviderHealth = async function handleProviderHealth(
  id: string | number,
  params: { cwd?: string },
): Promise<void> {
  const gate = await getPiInstallGate();
  if (!gate.ok) {
    sendResult(id, gate.result);
    return;
  }
  const { installedVersion } = gate;
  try {
    const catalog = await getPiCatalog(params.cwd ?? process.cwd(), requireExtensionPath());
    await catalog.probe();
    const models = await catalog.rawModels();
    sendResult(
      id,
      models.length > 0
        ? piHealthResult("ready", { installedVersion })
        : piHealthResult("unauthenticated", {
            installedVersion,
            statusMessage: "Pi has no authenticated model provider available.",
          }),
    );
  } catch (error) {
    sendResult(
      id,
      piHealthResult("unknown", {
        installedVersion,
        statusMessage: error instanceof Error ? error.message : String(error),
      }),
    );
  }
};

const resolvePiModel = async function resolvePiModel(
  modelStr: string,
  cwd: string,
): Promise<{ provider: string; id: string }> {
  const catalog = await getPiCatalog(cwd, requireExtensionPath());
  const models = await catalog.rawModels();
  const canonical = models.find((model) => `${model.provider}/${model.id}` === modelStr);
  if (canonical) {
    return { id: canonical.id, provider: canonical.provider };
  }
  const served = models.filter((model) => model.id === modelStr);
  if (served.length > 1) {
    throw new Error(
      `Ambiguous Pi model "${modelStr}": served by ${served
        .map((m) => String(m.provider))
        .join(", ")}. Prefix it with the provider you want.`,
    );
  }
  const [match] = served;
  if (!match || typeof match.provider !== "string") {
    throw new Error(`Failed to resolve Pi model "${modelStr}"`);
  }
  return { id: modelStr, provider: match.provider };
};

const buildSessionOptions = async function buildSessionOptions(args: {
  params: PiSessionParams;
  providerThreadId: string;
  threadId: string;
  sessionSerial: number;
}): Promise<PiRpcSessionOptions> {
  return {
    cwd: args.params.cwd,
    ...(args.params.model
      ? { model: await resolvePiModel(args.params.model, args.params.cwd) }
      : {}),
    appendSystemPrompt: args.params.appendSystemPrompt,
    sessionDir: resolvePiBridgeSessionDir({ env: process.env }),
    sessionFilePath: resolvePiSessionFilePath({
      env: process.env,
      threadId: args.providerThreadId,
    }),
    shellEnvOverrides: args.params.shellEnvOverrides,
    systemPrompt: args.params.baseInstructions,
    ...(args.params.additionalSkillPaths
      ? { additionalSkillPaths: [...args.params.additionalSkillPaths] }
      : {}),
    ...(args.params.thinkingLevel ? { thinkingLevel: args.params.thinkingLevel } : {}),
    serviceTier: args.params.serviceTier,
    ...(args.params.dynamicTools && args.params.dynamicTools.length > 0
      ? { dynamicTools: args.params.dynamicTools }
      : {}),
    extensionPath: requireExtensionPath(),
    generation: args.sessionSerial,
    onExtensionUiRequest: createOnExtensionUiRequest({
      sessionSerial: args.sessionSerial,
      threadId: args.threadId,
    }),
    onProcessExit: () => {
      const current = getCurrentThreadSession(args);
      if (current?.observationReady) {
        current.observation.dispose("exit");
      }
    },
    onSubagentHint: (readyRunId) => {
      const current = getCurrentThreadSession(args);
      if (current?.observationReady) {
        current.observation.hint(readyRunId);
      }
    },
    recordThreadId: args.threadId,
    scratchDir: requireScratchDir(),
  };
};

const constructPiThreadSession = async function constructPiThreadSession(
  threadId: string,
  providerThreadId: string,
  params: PiSessionParams,
): Promise<ThreadSession> {
  const sessionSerial = nextSessionSerial();
  const sessionOptions = await buildSessionOptions({
    params,
    providerThreadId,
    sessionSerial,
    threadId,
  });
  const session = new PiRpcSession(
    sessionOptions,
    createForwardToolCall(() => threadId),
    createOnPiEvent({ sessionSerial, threadId }),
    createOnSessionDone({ sessionSerial, threadId }),
  );
  let view = subagentViews.get(threadId);
  if (!view) {
    view = createViewStore((payload) =>
      sendThreadDeltas(threadId, [
        { extensionKind: VIEW_EXTENSION_KIND, kind: "extension.state", payload },
      ]),
    );
    subagentViews.set(threadId, view);
  }
  const threadSession: ThreadSession = {
    closing: false,
    construction: params,
    constructionModel: sessionOptions.model,
    cwd: params.cwd,
    nativeTurnActive: false,
    nativeTurnObserved: false,
    observation: createSubagentObservation({
      canAttachNativeItem: () =>
        sessions.get(threadId)?.sessionSerial === sessionSerial &&
        sessions.get(threadId)?.nativeTurnObserved === true &&
        sessions.get(threadId)?.nativeTurnActive === false,
      current: (target) =>
        getCurrentThreadSession({ sessionSerial, threadId })?.session === session &&
        session.subagentCurrent(target),
      emit: (deltas) => sendThreadDeltas(threadId, deltas),
      generation: sessionSerial,
      inspect: (target, requestId) => session.inspectSubagent(target, requestId),
      reconcile: () => session.readSubagentStatus(),
      resolveModel: (target, signal) => session.resolveSubagentModel(target, signal),
      sessionFile: sessionOptions.sessionFilePath,
      view,
    }),
    observationReady: false,
    providerThreadId,
    session,
    sessionSerial,
  };
  sessions.set(threadId, threadSession);
  pruneSubagentViews();
  try {
    await session.start();
    const liveModel = session.getLiveModel();
    if (liveModel && typeof liveModel.id === "string" && typeof liveModel.provider === "string") {
      contextWindows.learn([
        {
          contextWindow: liveModel.contextWindow,
          id: liveModel.id,
          provider: liveModel.provider,
        },
      ]);
    }
    return threadSession;
  } catch (error) {
    if (sessions.get(threadId) === threadSession) {
      sessions.delete(threadId);
    }
    threadSession.observation.dispose("exit");
    session.kill();
    throw error;
  }
};

const sendSessionResetBoundary = function sendSessionResetBoundary(threadId: string): void {
  piDeltaTranslator.resetThread(threadId);
  sendThreadDeltas(threadId, [{ kind: "session.reset" }]);
  const current = sessions.get(threadId);
  if (current) {
    current.observationReady = true;
    void current.observation.refresh();
  }
};

const sendThreadSessionResult = function sendThreadSessionResult(
  id: string | number,
  threadId: string,
  providerThreadId: string,
): void {
  sendThreadIdentity(threadId, providerThreadId);
  sendSessionResetBoundary(threadId);
  sendResult(id, { providerThreadId, sessionRestorable: true });
};

const handleThreadConstruction = async function handleThreadConstruction(
  id: string | number,
  threadId: string,
  providerThreadId: string,
  params: PiSessionParams,
): Promise<void> {
  const existing = sessions.get(threadId);
  if (existing) {
    await closeThreadSession({
      message: "Pi thread session replaced while tool call was pending",
      threadId,
    });
  }
  const sourceFile = resolvePiSessionFilePath({
    env: process.env,
    threadId: providerThreadId,
  });
  const relocate = piSessionNeedsRelocation(sourceFile, params.cwd);
  const nextProviderThreadId = relocate ? `pi_${randomUUID()}` : providerThreadId;
  const targetFile = resolvePiSessionFilePath({
    env: process.env,
    threadId: nextProviderThreadId,
  });
  try {
    if (relocate) {
      await PiRpcSession.forkSessionFile({
        cwd: params.cwd,
        extensionPath: requireExtensionPath(),
        recordThreadId: threadId,
        scratchDir: requireScratchDir(),
        sessionDir: resolvePiBridgeSessionDir({ env: process.env }),
        sourceFile,
        targetFile,
      });
    }
    await constructPiThreadSession(threadId, nextProviderThreadId, params);
  } catch (error) {
    if (relocate) {
      rmSync(targetFile, { force: true });
    }
    throw error;
  }
  sendThreadSessionResult(id, threadId, nextProviderThreadId);
};

const toPiSessionParams = function toPiSessionParams(
  params: z.infer<typeof threadStartParamsSchema>,
): PiSessionParams {
  return buildPiSessionParams({
    additionalSkillPaths: configuredSkillPaths ?? undefined,
    cwd: params.cwd,
    dynamicTools: params.dynamicTools,
    instructionMode: params.instructionMode,
    options: params.options,
    threadId: params.threadId,
  });
};

const handleThreadFork = async function handleThreadFork(
  id: string | number,
  params: ThreadForkParams,
): Promise<void> {
  const sourceSessionFile = resolvePiSessionFilePath({
    env: process.env,
    threadId: params.sourceProviderThreadId,
  });
  if (!existsSync(sourceSessionFile)) {
    sendError(
      id,
      -32_000,
      `Cannot fork: source pi session file not found for thread "${params.sourceProviderThreadId}"`,
    );
    return;
  }
  const targetSessionFile = resolvePiSessionFilePath({
    env: process.env,
    threadId: params.threadId,
  });
  mkdirSync(resolvePiBridgeSessionDir({ env: process.env }), {
    recursive: true,
  });
  try {
    await PiRpcSession.forkSessionFile({
      cwd: params.cwd,
      sessionDir: resolvePiBridgeSessionDir({ env: process.env }),
      sourceFile: sourceSessionFile,
      targetFile: targetSessionFile,
      ...(params.sourceProviderCheckpointId === undefined
        ? {}
        : { checkpointId: params.sourceProviderCheckpointId }),
      extensionPath: requireExtensionPath(),
      recordThreadId: params.threadId,
      scratchDir: requireScratchDir(),
    });
  } catch (error) {
    rmSync(targetSessionFile, { force: true });
    sendError(id, piBridgeErrorCode(error), error instanceof Error ? error.message : String(error));
    return;
  }
  await handleThreadConstruction(id, params.threadId, params.threadId, toPiSessionParams(params));
};

const settlePiInput = function settlePiInput(
  threadSession: ThreadSession,
  threadId: string,
  dispatch: ReturnType<PiRpcSession["prompt"]>,
): Promise<void> {
  void dispatch.settled.then((outcome) => {
    if (outcome === null || outcome.boundaryDelivered || outcome.canSettle?.() === false) {
      return;
    }
    return reportPromptSettled({
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      sessionSerial: threadSession.sessionSerial,
      threadId,
    });
  });
  return dispatch.consumed;
};

const handlePrivateSpeedCommand = async function handlePrivateSpeedCommand(
  id: string | number,
  params: TurnStartParams | TurnSteerParams,
  threadSession: ThreadSession,
): Promise<boolean> {
  try {
    const action = extractPrivateSpeedCommand(params.input);
    if (action === null) {
      return false;
    }
    await settlePiInput(threadSession, params.threadId, threadSession.session.speedCommand(action));
    sendThreadDeltas(params.threadId, [
      { clientRequestId: params.clientRequestId, kind: "input.accepted" },
    ]);
    sendResult(id, { threadId: params.threadId });
  } catch (error) {
    sendError(id, -32_000, error instanceof Error ? error.message : String(error));
  }
  return true;
};

const retireReplacedPiChild = function retireReplacedPiChild(replaced: ThreadSession): void {
  replaced.observation.dispose("replacement");
  replaced.closing = true;
  resolvePendingToolCalls(replaced, "Pi thread session replaced while tool call was pending");
  extensionUi.cancelPendingForScope(replaced);
  void replaced.session.closeGracefully(THREAD_STOP_CLOSE_TIMEOUT_MS).catch(() => null);
};

const rebuildThreadSession = async function rebuildThreadSession(
  threadId: string,
  previous: ThreadSession,
  params: PiSessionParams,
): Promise<ThreadSession> {
  let replacement: ThreadSession;
  try {
    replacement = await constructPiThreadSession(threadId, previous.providerThreadId, params);
  } catch (error) {
    if (!sessions.has(threadId) && !previous.closing) {
      sessions.set(threadId, previous);
    }
    throw error;
  }
  retireReplacedPiChild(previous);
  return replacement;
};

const reconcileTurnOptions = async function reconcileTurnOptions(
  threadId: string,
  threadSession: ThreadSession,
  options: TurnStartParams["options"],
): Promise<ThreadSession> {
  const turnOptions = buildPiTurnOptions(options);
  const { construction } = threadSession;
  threadSession.session.setServiceTier(turnOptions.serviceTier);
  construction.serviceTier = turnOptions.serviceTier;
  const shellEnvOverrides =
    options.envVars && Object.keys(options.envVars).length > 0
      ? { BB_THREAD_ID: threadId, ...buildShellEnvOverrides(options.envVars) }
      : undefined;
  const environmentChanged =
    shellEnvOverrides !== undefined &&
    !isDeepStrictEqual(shellEnvOverrides, construction.shellEnvOverrides);
  const changedModelRequest =
    turnOptions.model !== undefined && turnOptions.model !== construction.model
      ? turnOptions.model
      : undefined;
  const thinkingLevelChanged =
    turnOptions.thinkingLevel !== undefined &&
    turnOptions.thinkingLevel !== construction.thinkingLevel;
  if (!environmentChanged && changedModelRequest === undefined && !thinkingLevelChanged) {
    return threadSession;
  }
  const nextModel =
    changedModelRequest === undefined
      ? undefined
      : await resolvePiModel(changedModelRequest, construction.cwd);
  const modelChanged =
    nextModel !== undefined &&
    (threadSession.constructionModel === undefined ||
      threadSession.constructionModel.provider !== nextModel.provider ||
      threadSession.constructionModel.id !== nextModel.id);
  if (!environmentChanged && !modelChanged && !thinkingLevelChanged) {
    return threadSession;
  }
  const replacement = await rebuildThreadSession(threadId, threadSession, {
    ...construction,
    ...(shellEnvOverrides === undefined ? {} : { shellEnvOverrides }),
    ...(turnOptions.model === undefined ? {} : { model: turnOptions.model }),
    ...(turnOptions.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: turnOptions.thinkingLevel }),
  });
  sendThreadIdentity(threadId, replacement.providerThreadId);
  sendSessionResetBoundary(threadId);
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.sessionReplaced,
    params: {
      contextLost: false,
      providerThreadId: replacement.providerThreadId,
      reason: "Execution settings changed; the pi session was rebuilt to apply them.",
      threadId,
    },
  });
  return replacement;
};

const recordAcceptedTurnInput = function recordAcceptedTurnInput(params: TurnStartParams): void {
  sendThreadDeltas(params.threadId, [
    { clientRequestId: params.clientRequestId, kind: "input.accepted" },
  ]);
};
const startPiCompaction = function startPiCompaction(
  threadSession: ThreadSession,
  threadId: string,
): void {
  const compact = async function compact() {
    const { sessionSerial } = threadSession;
    try {
      await threadSession.session.compact();
    } catch (error) {
      reportPromptSettled({ error, sessionSerial, threadId });
      return;
    }
    reportPromptSettled({ sessionSerial, threadId });
  };
  void compact();
};

const startPiPrompt = function startPiPrompt(
  threadSession: ThreadSession,
  threadId: string,
  text: string,
  images: ImageContent[],
): Promise<void> {
  return settlePiInput(
    threadSession,
    threadId,
    threadSession.session.prompt(text, images.length > 0 ? images : undefined),
  );
};

const handleTurnStart = async function handleTurnStart(
  id: string | number,
  params: TurnStartParams,
): Promise<void> {
  const liveSession = sessions.get(params.threadId);
  if (!liveSession || liveSession.closing) {
    sendError(id, -32_000, "No active pi session");
    return;
  }
  if (await handlePrivateSpeedCommand(id, params, liveSession)) {
    return;
  }
  let threadSession: ThreadSession;
  try {
    threadSession = await reconcileTurnOptions(params.threadId, liveSession, params.options);
  } catch (error) {
    sendError(id, piBridgeErrorCode(error), error instanceof Error ? error.message : String(error));
    return;
  }
  if (isStandaloneBuiltinCompactCommand(params.input)) {
    recordAcceptedTurnInput(params);
    startPiCompaction(threadSession, params.threadId);
    sendResult(id, { threadId: params.threadId });
    return;
  }
  const input = extractPiPromptInput(params.input);
  if (input === null) {
    sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Missing input text");
    return;
  }
  const { text, images } = input;
  try {
    await startPiPrompt(threadSession, params.threadId, text, images);
    recordAcceptedTurnInput(params);
    sendResult(id, { threadId: params.threadId });
  } catch (error) {
    sendError(id, piBridgeErrorCode(error), error instanceof Error ? error.message : String(error));
  }
};

const handleTurnSteer = async function handleTurnSteer(
  id: string | number,
  params: TurnSteerParams,
): Promise<void> {
  const threadSession = sessions.get(params.threadId);
  if (!threadSession || threadSession.closing) {
    sendError(id, -32_000, "No active pi session");
    return;
  }
  if (await handlePrivateSpeedCommand(id, params, threadSession)) {
    return;
  }
  const input = extractPiPromptInput(params.input);
  if (input === null) {
    sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Missing input text");
    return;
  }
  const { text, images } = input;
  threadSession.session.setServiceTier(params.options.serviceTier ?? "default");
  threadSession.construction.serviceTier = params.options.serviceTier ?? "default";
  if (threadSession.session.getIsCompacting()) {
    sendError(id, -32_000, "Cannot steer while context compaction is active");
    return;
  }
  try {
    await threadSession.session.steer(text, images.length > 0 ? images : undefined);
    sendThreadDeltas(params.threadId, [
      { clientRequestId: params.clientRequestId, kind: "input.accepted" },
    ]);
    sendResult(id, { threadId: params.threadId });
  } catch (error) {
    sendError(id, -32_000, error instanceof Error ? error.message : String(error));
  }
};

const handleThreadStop = async function handleThreadStop(
  id: string | number,
  params: ThreadStopParams,
): Promise<void> {
  const threadSession = sessions.get(params.threadId);
  if (params.intent === "interrupt" && threadSession !== undefined && !threadSession.closing) {
    sendThreadDeltas(params.threadId, [{ kind: "session.ended" }]);
  }
  const providerCheckpointId =
    (await closeThreadSession({
      message: "Pi thread stopped while tool call was pending",
      threadId: params.threadId,
    })) ?? null;
  sendResult(id, { ok: true, providerCheckpointId });
};

const handleThreadDiscard = async function handleThreadDiscard(
  params: ThreadRefParams,
): Promise<{ ok: true }> {
  await closeThreadSession({
    message: "Pi staged thread discarded while tool call was pending",
    threadId: params.threadId,
  });
  rmSync(
    resolvePiSessionFilePath({
      env: process.env,
      threadId: params.providerThreadId,
    }),
    {
      force: true,
    },
  );
  return { ok: true };
};

const handleRequest = async function handleRequest(
  request: PiCommand & { id: string | number },
): Promise<void> {
  switch (request.method) {
    case "initialize": {
      const result: InitializeResult = {
        capabilities: {
          approvalEnforcedBy: "runtime",
          commands: { list: false },
          fork: "checkpoint",
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          mcpServers: { http: false },
          sessionRestore: true,
          skills: { configure: true },
          steerMode: "inject",
          threadArchive: false,
          threadGoalClear: false,
          threadRename: false,
        },
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      };
      sendResult(request.id, result);
      break;
    }
    case "model/list": {
      await handleModelList(request.id, request.params);
      break;
    }
    case "provider/health": {
      await handleProviderHealth(request.id, request.params);
      break;
    }
    case "provider/usage": {
      sendResult(request.id, { supported: false });
      break;
    }
    case "provider/installation/status": {
      sendResult(request.id, await getPiProviderInstallationStatus(request.params.checkUpdates));
      break;
    }
    case "provider/installation/run": {
      sendResult(request.id, await getPiProviderInstallationRun(request.params.action));
      break;
    }
    case "thread/start": {
      await handleThreadConstruction(
        request.id,
        request.params.threadId,
        `pi_${randomUUID()}`,
        toPiSessionParams(request.params),
      );
      break;
    }
    case "thread/resume": {
      await handleThreadConstruction(
        request.id,
        request.params.threadId,
        request.params.providerThreadId,
        toPiSessionParams(request.params),
      );
      break;
    }
    case "thread/fork": {
      await handleThreadFork(request.id, request.params);
      break;
    }
    case "turn/start": {
      await handleTurnStart(request.id, request.params);
      break;
    }
    case "turn/steer": {
      await handleTurnSteer(request.id, request.params);
      break;
    }
    case "thread/stop": {
      await handleThreadStop(request.id, request.params);
      break;
    }
    case "thread/discard": {
      sendResult(request.id, await handleThreadDiscard(request.params));
      break;
    }
    case "skills/configure": {
      configuredSkillPaths = request.params.roots.map((root) => root.path);
      sendResult(request.id, { ok: true });
      break;
    }
    default: {
      break;
    }
  }
};

type ThreadForkParams = z.infer<typeof threadForkParamsSchema>;
type TurnStartParams = z.infer<typeof turnStartParamsSchema>;
type TurnSteerParams = z.infer<typeof turnSteerParamsSchema>;
type ThreadStopParams = z.infer<typeof threadStopParamsSchema>;
type ThreadRefParams = z.infer<typeof threadDiscardParamsSchema>;

const handleParsedMessage = function handleParsedMessage(parsed: unknown): void {
  const response = decodeBridgeJsonRpcResponse(parsed);
  if (response) {
    if (extensionUi.handleRuntimeResponse(response)) {
      return;
    }
    if (handleToolCallResponse(response)) {
      return;
    }
  }
  const decoded = decodePiJsonRpcRequest(parsed);
  if (decoded.kind === "ignored") {
    return;
  }
  if (decoded.kind === "unknown-method") {
    sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Unknown method "${decoded.method}"`,
    );
    return;
  }
  if (decoded.kind === "invalid-params") {
    sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid params for "${decoded.method}": ${decoded.issues}`,
    );
    return;
  }
  runBridgeRequest({ handleRequest, request: decoded.request, sendError });
};

export const handleLine = createBridgeLineHandler({ handleParsedMessage });

/**
 * Returns the directory this process uses for test scratch files.
 * @internal
 */
export const experimental_scratchDirForTests = function experimental_scratchDirForTests(): string {
  return requireScratchDir();
};

/**
 * Closes the test process's Pi children and removes its private scratch directory.
 * Test suites do not call the entry point's `start`, which normally owns cleanup.
 * @internal
 */
export const experimental_closeAllForTests =
  async function experimental_closeAllForTests(): Promise<void> {
    await closeThreadSessionsGracefully("Pi bridge test teardown");
    await closeAllPiCatalogs();
    await experimental_closeAllPiRpcChildrenForTests();
    resetPiInstallGateForTests();
    if (scratchDir !== null && scratchDirIsPrivate) {
      rmSync(scratchDir, { force: true, recursive: true });
      scratchDir = null;
      scratchDirIsPrivate = false;
      extensionPath = null;
    }
  };

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  onClose: () => {
    void closeThreadSessionsGracefully(
      "Pi bridge shutting down while tool call was pending",
    ).finally(() => {
      void closeAllPiCatalogs();
      process.exit(0);
    });
  },
  onSigterm: () => {
    void closeThreadSessionsGracefully("Pi bridge terminated while tool call was pending").finally(
      () => {
        void closeAllPiCatalogs();
        process.exit(0);
      },
    );
  },
  start: (context) => {
    scratchDir = join(context.tempDir, "pi");
    scratchDirIsPrivate = false;
    mkdirSync(scratchDir, { recursive: true });
  },
});
