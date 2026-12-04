import { experimental_buildBridgeToolCallContent as buildBridgeToolCallContent } from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { PiRpcChild, PiRpcChildExitInfo } from "./rpc-child.js";
import { NO_REQUEST_TIMEOUT, PiRpcChildExitedError } from "./rpc-child.js";
import { PiSessionChannel } from "./session-channel.js";
import type { SettlementReport } from "./session-channel.js";
import { runSettlementError } from "./run-settlement.js";
import { PiSessionInputs } from "./session-inputs.js";
import type { TrackedSessionInput } from "./session-inputs.js";
import { spawnPiSessionChild } from "./session-launch.js";
import { createInspectionChannel } from "./subagents/inspection-channel.js";
import type { CaptureTarget } from "./subagents/capture.js";
import { createSessionModelReader } from "./subagents/session-model.js";

export interface PiRpcSessionOptions {
  cwd: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  serviceTier?: string;
  additionalSkillPaths?: readonly string[];
  shellEnvOverrides?: Record<string, string>;
  dynamicTools?: readonly DynamicToolDefinition[];
  sessionFilePath: string;
  generation?: number;
  sessionDir: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  scratchDir: string;
  extensionPath: string;
  recordThreadId: string;
  noSession?: boolean;
  onExtensionUiRequest?: (request: Record<string, unknown>) => void;
  onSubagentHint?: (readyRunId?: string) => void;
  onProcessExit?: () => void;
}

export interface DynamicToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
}

export type ToolCallForwarder = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<Parameters<typeof buildBridgeToolCallContent>[0] & { isError?: boolean }>;

export type PiRpcEvent = Record<string, unknown> & { type: string };
type PiSessionEventHandler = (event: PiRpcEvent) => void;
type PiSessionDoneHandler = (error?: unknown) => void;

export interface PiPromptRunOutcome {
  boundaryDelivered?: boolean;
  error?: unknown;
  /** Recheck private-command completion at the bridge's settlement boundary. */
  canSettle?: () => boolean;
}

export interface PiInputDispatch {
  consumed: Promise<void>;
  settled: Promise<PiPromptRunOutcome | null>;
}

interface PendingRunSettlement {
  resolve: (outcome: PiPromptRunOutcome) => void;
}

const PI_TRANSIENT_AUTH_RETRY_DELAY_MS = 250;
const PI_TRANSIENT_AUTH_MAX_RETRIES = 8;
const PI_COMPACTION_PROMPT_MAX_RETRIES = 8;
const isPiCompactionPromptRejection = function isPiCompactionPromptRejection(
  error: unknown,
): boolean {
  return (
    error instanceof Error &&
    !(error instanceof PiRpcChildExitedError) &&
    error.message.startsWith("Cannot submit a prompt while compaction is in progress.")
  );
};
const readinessTimeoutMs = function readinessTimeoutMs(): number {
  const configured = Number(process.env.BB_PI_BRIDGE_READINESS_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
};
const CHANNEL_REQUEST_TIMEOUT_MS = 30_000;

type PiSessionConstructionOutcome = { ok: true } | { ok: false; error: Error };

const waitForPiTransientAuthRetry = function waitForPiTransientAuthRetry(): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  try {
    setTimeout(() => resolve(undefined), PI_TRANSIENT_AUTH_RETRY_DELAY_MS);
  } catch (setupError) {
    reject(setupError);
  }
  return promise;
};

export const runPiTransientAuthConstruction = function runPiTransientAuthConstruction(args: {
  attempt: () => Promise<PiSessionConstructionOutcome>;
  discardFailedAttempt: () => void;
  isClosed: () => boolean;
  waitBeforeRetry: () => Promise<void>;
}): Promise<void> {
  const retry = async (attempt: number): Promise<void> => {
    const outcome = await args.attempt();
    if (outcome.ok) {
      return;
    }
    if (attempt >= PI_TRANSIENT_AUTH_MAX_RETRIES || args.isClosed()) {
      throw outcome.error;
    }
    args.discardFailedAttempt();
    await args.waitBeforeRetry();
    return retry(attempt + 1);
  };
  return retry(0);
};

export interface PiRpcSessionState {
  model?: { provider?: string; id?: string; contextWindow?: number };
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  sessionFile?: string;
}

const asError = function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
};

const dispatchWithTransientAuthRetry = function dispatchWithTransientAuthRetry(
  child: PiRpcChild,
  command: Record<string, unknown>,
  timeoutMs?: number,
): Promise<void> {
  const retry = async (attempt: number): Promise<void> => {
    try {
      await child.requestOk(command, timeoutMs);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error instanceof PiRpcChildExitedError ||
        !error.message.startsWith("No API key found for ") ||
        attempt >= PI_TRANSIENT_AUTH_MAX_RETRIES
      ) {
        throw error;
      }
      await waitForPiTransientAuthRetry();
      return retry(attempt + 1);
    }
  };
  return retry(0);
};

export class PiRpcSession {
  private child: PiRpcChild | undefined;
  private modelChild: PiRpcChild | undefined;
  private readonly sessionModels: ReturnType<typeof createSessionModelReader>;
  private nativeRunActive = false;
  private get isProcessing(): boolean {
    return (
      this.nativeRunActive ||
      this.isCompacting ||
      this.piManualCompactionActive ||
      this.pendingRunSettlements.length > 0
    );
  }
  private agentRunsStarted = 0;
  private agentRunsSettled = 0;
  private readonly runs = new Map<
    number,
    {
      end?: PiRpcEvent;
      leafId?: string | null;
      recoveryError?: string;
      overflowRecovered?: boolean;
    }
  >();
  private deliveredRunActive = false;
  private piManualCompactionActive = false;
  private piManualCompactionWaiters: (() => void)[] = [];
  private get supportsSettlement(): boolean {
    return this.channel?.supportsSettlement === true;
  }

  private processingGeneration = 0;
  private isCompacting = false;
  private manualCompactionCompletionCount = 0;
  private lastCompactionEndDelivery: Promise<void> = Promise.resolve();
  private deliveryChain: Promise<void> = Promise.resolve();
  private readonly inputs = new PiSessionInputs(() => {
    const { child } = this;
    if (!child || child.exited) {
      return null;
    }
    return child
      .request({ type: "get_state" })
      .then(
        (response) =>
          (response.data as Partial<PiRpcSessionState> | undefined)?.isStreaming === true,
      );
  });
  private readonly pendingRunSettlements: PendingRunSettlement[] = [];
  private channel!: PiSessionChannel;
  private lastKnownLeafId: string | null = null;
  private lastContextUsage: {
    tokens: number | null;
    contextWindow: number;
  } | null = null;
  private liveModel: PiRpcSessionState["model"] | undefined;
  private closed = false;
  private serviceTier = "default";
  private readonly inspections = createInspectionChannel({
    command: (message) => this.requireChild().requestOk({ message, type: "prompt" }, 2500),
    context: () => this.channelRequest({ method: "subagent-inspection-context" }, 1500),
    current: () => !this.closed && !!this.child && !this.child.exited,
    epoch: () => this.child,
  });

  private readonly options: PiRpcSessionOptions;
  private readonly forwardToolCall: ToolCallForwarder;
  private readonly onEvent: PiSessionEventHandler;
  private readonly onDone: PiSessionDoneHandler;
  constructor(
    options: PiRpcSessionOptions,
    forwardToolCall: ToolCallForwarder,
    onEvent: PiSessionEventHandler,
    onDone: PiSessionDoneHandler,
  ) {
    this.options = options;
    this.forwardToolCall = forwardToolCall;
    this.onEvent = onEvent;
    this.onDone = onDone;
    this.serviceTier = options.serviceTier ?? "default";
    this.sessionModels = createSessionModelReader({
      context: () => this.channelRequest({ method: "subagent-inspection-context" }, 250),
      current: () =>
        !this.closed &&
        !!this.modelChild &&
        this.child === this.modelChild &&
        !this.modelChild.exited,
      env: process.env,
      generation: options.generation ?? -1,
      parentFile: options.sessionFilePath,
    });
  }

  getIsCompacting(): boolean {
    return this.isCompacting;
  }

  readSubagentStatus(): Promise<unknown> {
    return this.channelRequest({ method: "subagent-status" }, 3000);
  }
  subagentCurrent(target: CaptureTarget): boolean {
    return (
      !this.closed &&
      !!this.child &&
      !this.child.exited &&
      target.sessionFile === this.options.sessionFilePath &&
      (this.options.generation === undefined || target.generation === this.options.generation)
    );
  }
  async inspectSubagent(target: CaptureTarget, requestId: string): Promise<unknown> {
    const { child } = this;
    if (!this.subagentCurrent(target)) {
      throw new Error("Inspection session replaced");
    }
    const result = await this.inspections.inspect(target, requestId);
    if (child !== this.child || !this.subagentCurrent(target)) {
      throw new Error("Inspection session replaced");
    }
    return result;
  }
  resolveSubagentModel(target: CaptureTarget, signal: AbortSignal) {
    return this.sessionModels.resolve(target, signal);
  }

  respondToExtensionUi(id: string | number, fields: Record<string, unknown>): void {
    this.child?.respondToExtensionUi(id, fields);
  }

  getLiveModel(): PiRpcSessionState["model"] | undefined {
    return this.liveModel;
  }

  getContextUsage(): { tokens: number | null; contextWindow: number } | null {
    return this.lastContextUsage;
  }

  async start(): Promise<void> {
    await runPiTransientAuthConstruction({
      attempt: () => this.spawnAndVerify(),
      discardFailedAttempt: () => {
        const failed = this.child;
        this.channel.dispose(new Error("Pi construction attempt discarded"));
        this.child = undefined;
        failed?.kill();
      },
      isClosed: () => this.closed,
      waitBeforeRetry: waitForPiTransientAuthRetry,
    });
  }

  private async spawnAndVerify(): Promise<PiSessionConstructionOutcome> {
    const { onExtensionUiRequest } = this.options;
    let sendToChild: ((message: Record<string, unknown>) => void) | null = null;
    const channel = new PiSessionChannel((message) => sendToChild?.(message));
    const child = spawnPiSessionChild(this.options, {
      onChannelMessage: (message) => {
        if (child === this.child) {
          this.handleChannelMessage(message);
        }
      },
      onEvent: (event) => {
        if (child === this.child) {
          this.handleEvent(event);
        }
      },
      onExit: (info) => {
        if (child === this.child) {
          this.handleExit(info);
        }
      },
      onExtensionUiRequest: onExtensionUiRequest
        ? (request) => {
            if (child === this.child && !this.inspections.widget(request)) {
              onExtensionUiRequest(request);
            }
          }
        : undefined,
    });
    sendToChild = (message) => child.sendChannel(message);
    this.child = child;
    this.channel = channel;

    const state = await this.getState(CHANNEL_REQUEST_TIMEOUT_MS);
    if (child.exited) {
      throw new Error("pi exited before its extension reported ready");
    }
    await channel.awaitReady(readinessTimeoutMs());
    if (this.channel.supportsSpeed) {
      await this.channelRequest({ method: "speed-restore", serviceTier: this.serviceTier });
    }
    if (state.model?.provider === "unknown") {
      return {
        error: new Error("Pi has no authenticated model provider available."),
        ok: false,
      };
    }
    const wanted = this.options.model;
    if (wanted && (state.model?.provider !== wanted.provider || state.model?.id !== wanted.id)) {
      return {
        error: new Error(
          `Pi did not start with model "${wanted.provider}/${wanted.id}"${
            state.model?.id
              ? ` (it chose "${String(state.model.provider)}/${String(state.model.id)}")`
              : ""
          }. Check that the provider is authenticated.`,
        ),
        ok: false,
      };
    }
    this.modelChild ??= child;
    return { ok: true };
  }

  async getState(timeoutMs?: number): Promise<PiRpcSessionState> {
    const data = await this.requireChild().requestOk({ type: "get_state" }, timeoutMs);
    const state = (data ?? {}) as PiRpcSessionState;
    this.liveModel = state.model;
    return state;
  }

  setServiceTier(serviceTier: string): void {
    this.serviceTier = serviceTier;
  }

  private async runSpeedCommand(action: string): Promise<void> {
    if (action !== "refresh") {
      throw new Error(
        "Choose Default or Fast in the BB speed selector. Only /speed refresh is supported.",
      );
    }
    if (!this.channel.supportsSpeed) {
      throw new Error("Speed control is unavailable. Select Default.");
    }
    await this.channelRequest({ method: "speed-refresh" });
  }

  speedCommand(action: string): PiInputDispatch {
    const duringTurn = this.isProcessing;
    const { processingGeneration } = this;
    const dispatch = this.runSpeedCommand(action).then(() => ({
      consumed: Promise.resolve(),
      settled: Promise.resolve(
        duringTurn
          ? null
          : {
              canSettle: () =>
                !this.isProcessing && this.processingGeneration === processingGeneration,
            },
      ),
    }));
    return {
      consumed: dispatch.then((run) => run.consumed),
      settled: dispatch.then(
        (run) => run.settled,
        () => null,
      ),
    };
  }

  prompt(text: string, images?: ImageContent[]): PiInputDispatch {
    const dispatch = this.prepareSpeed().then(() => this.dispatchPrompt(text, images));
    return {
      consumed: dispatch.then((run) => run.consumed),
      settled: dispatch.then(
        (run) => run.settled,
        () => null,
      ),
    };
  }

  private async prepareSpeed(): Promise<void> {
    if (!this.channel.supportsSpeed) {
      if (this.serviceTier !== "default") {
        throw new Error("Speed control is unavailable. Select Default in the BB speed selector.");
      }
      return;
    }
    await this.channelRequest({ method: "speed-select", serviceTier: this.serviceTier });
  }

  private dispatchPrompt(text: string, images?: ImageContent[]): PiInputDispatch {
    const { child } = this;
    if (this.closed || !child || child.exited) {
      const consumed = Promise.reject(new Error("No active Pi session"));
      void consumed.catch(() => null);
      return { consumed, settled: Promise.resolve(null) };
    }
    this.processingGeneration += 1;
    const tracked = this.inputs.track("followUp");
    let pendingRun!: PendingRunSettlement;
    const settlement = (() => {
      const { promise, resolve, reject } = Promise.withResolvers<PiPromptRunOutcome>();
      try {
        pendingRun = { resolve };
        this.pendingRunSettlements.push(pendingRun);
      } catch (setupError) {
        reject(setupError);
      }
      return promise;
    })();
    const settled = this.dispatchPromptAfterManualCompaction(
      child,
      {
        message: text,
        type: "prompt",
        ...(images && images.length > 0 ? { images } : {}),
        streamingBehavior: "followUp",
      },
      tracked,
    ).then(
      async (): Promise<PiPromptRunOutcome | null> => {
        if (tracked.wasQueued) {
          this.dropRunSettlement(pendingRun);
          return null;
        }
        tracked.acknowledge();
        const outcome = await settlement;
        return outcome;
      },
      (promptError: unknown): PiPromptRunOutcome | null => {
        this.dropRunSettlement(pendingRun);
        const queued = tracked.wasQueued;
        tracked.acknowledge(asError(promptError));
        this.inputs.rejectPending("Pi prompt failed before input was consumed");
        this.onDone(promptError);
        return queued ? null : { error: promptError };
      },
    );
    return { consumed: tracked.consumed, settled };
  }

  async steer(text: string, images?: ImageContent[]): Promise<void> {
    await this.prepareSpeed();
    const child = this.requireChild();
    const tracked = this.inputs.track("steering");
    try {
      await dispatchWithTransientAuthRetry(child, {
        message: text,
        type: "prompt",
        ...(images && images.length > 0 ? { images } : {}),
        streamingBehavior: "steer",
      });
    } catch (error) {
      tracked.acknowledge(asError(error));
      this.onDone(error);
      throw error;
    }
    if (!tracked.wasQueued) {
      tracked.acknowledge();
      return;
    }
    void tracked.consumed.catch((consumptionError) => {
      this.onDone(consumptionError);
    });
  }

  async compact(): Promise<void> {
    const child = this.requireChild();
    if (this.isProcessing) {
      throw new Error("Cannot compact context while Pi is processing a turn");
    }
    const state = await this.getState();
    if (state.isStreaming) {
      throw new Error("Cannot compact context while Pi is processing a turn");
    }
    await this.prepareSpeed();
    const completionCount = this.manualCompactionCompletionCount;
    this.processingGeneration += 1;
    this.isCompacting = true;
    try {
      await child.requestOk({ type: "compact" }, 10 * 60_000);
    } catch (error) {
      if (this.manualCompactionCompletionCount === completionCount) {
        throw error;
      }
    } finally {
      this.isCompacting = false;
    }
    await this.lastCompactionEndDelivery;
  }

  async closeGracefully(timeoutMs: number): Promise<string | undefined> {
    this.inspections.dispose();
    this.sessionModels.dispose();
    const { child } = this;
    this.inputs.rejectPending("Pi session closed before input was consumed");
    this.closed = true;
    this.releasePiManualCompactionWaiters();
    if (!child || child.exited) {
      return this.lastKnownLeafId ?? undefined;
    }
    const deadline = Date.now() + timeoutMs;
    await child
      .request({ type: "abort" }, Math.max(1, Math.floor(timeoutMs / 2)))
      .catch(() => null);
    await this.refreshLeafId(Math.max(1, deadline - Date.now())).catch(() => null);
    child.closeGracefully();
    this.nativeRunActive = false;
    this.isCompacting = false;
    return this.lastKnownLeafId ?? undefined;
  }

  kill(): void {
    this.closed = true;
    this.inspections.dispose();
    this.sessionModels.dispose();
    this.child?.kill();
  }

  static async forkSessionFile(args: {
    sourceFile: string;
    targetFile: string;
    cwd: string;
    sessionDir: string;
    checkpointId?: string;
    extensionPath: string;
    scratchDir: string;
    recordThreadId: string;
  }): Promise<void> {
    const session = new PiRpcSession(
      {
        cwd: args.cwd,
        extensionPath: args.extensionPath,
        noSession: true,
        recordThreadId: args.recordThreadId,
        scratchDir: args.scratchDir,
        sessionDir: args.sessionDir,
        sessionFilePath: args.sourceFile,
      },
      () => Promise.resolve({ content: "fork helper has no tools", isError: true }),
      () => null,
      () => null,
    );
    try {
      await session.start();
      await session.channelRequest({
        cwd: args.cwd,
        method: "fork",
        sessionDir: args.sessionDir,
        sourceFile: args.sourceFile,
        targetFile: args.targetFile,
        ...(args.checkpointId === undefined ? {} : { checkpointId: args.checkpointId }),
      });
    } finally {
      session.closed = true;
      session.child?.closeGracefully();
      await session.child?.waitForExit();
    }
  }

  private requireChild(): PiRpcChild {
    if (!this.child || this.child.exited) {
      throw new Error("No active Pi session");
    }
    return this.child;
  }

  private dispatchPromptAfterManualCompaction(
    child: PiRpcChild,
    command: Record<string, unknown>,
    pending: Pick<TrackedSessionInput, "acceptLocally">,
  ): Promise<void> {
    const retry = async (attempt: number): Promise<void> => {
      if (this.piManualCompactionActive) {
        pending.acceptLocally();
        await this.waitForPiManualCompactionEnd();
      }
      if (this.closed) {
        throw new Error("Pi session closed before queued input was sent");
      }
      try {
        await this.prepareSpeed();
        await dispatchWithTransientAuthRetry(child, command, NO_REQUEST_TIMEOUT);
      } catch (error) {
        if (!isPiCompactionPromptRejection(error) || attempt >= PI_COMPACTION_PROMPT_MAX_RETRIES) {
          throw error;
        }
        pending.acceptLocally();
        if (!this.piManualCompactionActive) {
          await waitForPiTransientAuthRetry();
        }
        return retry(attempt + 1);
      }
    };
    return retry(0);
  }

  private waitForPiManualCompactionEnd(): Promise<void> {
    if (!this.piManualCompactionActive || this.closed) {
      return Promise.resolve();
    }
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      this.piManualCompactionWaiters.push(() => resolve(undefined));
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  }

  private releasePiManualCompactionWaiters(): void {
    this.piManualCompactionActive = false;
    for (const resolve of this.piManualCompactionWaiters.splice(0)) {
      resolve();
    }
  }

  private trackOverflowRecovery(event: PiRpcEvent): void {
    const run = this.runs.get(this.agentRunsStarted);
    if (!run || event.type !== "compaction_end" || event.reason !== "overflow") {
      return;
    }
    if (event.willRetry === true && run.end) {
      run.overflowRecovered = true;
    }
    if (event.willRetry !== false) {
      return;
    }
    const messages = run?.end?.messages;
    const assistant = Array.isArray(messages)
      ? [...messages]
          .toReversed()
          .find(
            (message: unknown): message is Record<string, unknown> =>
              typeof message === "object" &&
              message !== null &&
              "role" in message &&
              message.role === "assistant",
          )
      : undefined;
    if (
      assistant?.stopReason !== "length" &&
      assistant?.stopReason !== "error" &&
      assistant?.stopReason !== "aborted"
    ) {
      return;
    }
    if (event.aborted === true) {
      run.recoveryError = "Automatic context compaction was interrupted";
    } else if (typeof event.errorMessage === "string") {
      run.recoveryError = event.errorMessage.trim() || "Automatic context compaction failed";
    }
  }
  private handleEvent(raw: Record<string, unknown>): void {
    if (typeof raw.type !== "string") {
      return;
    }
    const event = raw as PiRpcEvent;
    if (event.type === "agent_settled" && this.supportsSettlement) {
      void this.deliverInOrder(async () => {
        this.deliverSettlement(await this.channel.takeAgentSettledLeaf());
      });
      return;
    }
    this.trackProcessingState(event);
    this.inputs.observe(event, this.supportsSettlement);
    if (event.type === "agent_start" && this.supportsSettlement) {
      const runId = this.agentRunsStarted;
      void this.deliverInOrder(async () => {
        const report = await this.channel.takeAgentStart();
        if (!report || report.runId !== runId) {
          this.failSettlementProtocol();
          return;
        }
        if (report.previousSettlement) {
          this.deliverSettlement(report.previousSettlement);
        }
        if (this.closed) {
          return;
        }
        if (this.deliveredRunActive) {
          this.reportSupersededRunFailure(runId - 1);
        } else {
          this.onEvent(event);
        }
        this.deliveredRunActive = true;
      });
      return;
    }
    if (event.type === "agent_end") {
      const runId = this.agentRunsStarted;
      const observedRun = this.runs.get(runId);
      if (observedRun) {
        observedRun.end = event;
      }
      void this.deliverInOrder(async () => {
        const leafId = await this.channel.takeAgentEndLeaf();
        if (leafId !== null) {
          this.lastKnownLeafId = leafId;
        }
        const run = this.runs.get(runId) ?? {};
        run.end = event;
        run.leafId = leafId;
        this.runs.set(runId, run);
        this.onEvent({
          ...event,
          ...(this.supportsSettlement ? { deferSettlement: true } : {}),
          ...(leafId === null ? {} : { providerCheckpointId: leafId }),
        });
        if (!this.supportsSettlement) {
          this.settleRun(event);
          if (event.willRetry !== true) {
            this.retireRunsThrough(runId);
          }
        }
      });
      return;
    }
    this.trackOverflowRecovery(event);
    if (event.type === "turn_end" || event.type === "compaction_end") {
      const delivery = this.deliverInOrder(async () => {
        await this.refreshContextUsage().catch(() => null);
        this.onEvent(event);
      });
      if (event.type === "compaction_end" && event.reason === "manual") {
        this.manualCompactionCompletionCount += 1;
        this.lastCompactionEndDelivery = delivery;
      }
      return;
    }
    void this.deliverInOrder(() => {
      this.onEvent(event);
    });
  }

  private deliverInOrder(deliver: () => void | Promise<void>): Promise<void> {
    const next = this.deliveryChain.then(deliver, deliver);
    this.deliveryChain = next.catch(() => {
      // Keep the ordered delivery chain alive after a failed callback.
    });
    return this.deliveryChain;
  }

  private failSettlementProtocol(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.nativeRunActive = false;
    const error = new Error("Pi extension settlement identity is missing or invalid");
    this.onDone(error);
    for (const pending of this.pendingRunSettlements.splice(0)) {
      pending.resolve({ boundaryDelivered: true, error });
    }
    this.inputs.rejectPending(error.message);
    this.child?.kill();
  }

  private deliverSettlement(report: SettlementReport | null): void {
    if (this.closed) {
      return;
    }
    if (!report) {
      this.failSettlementProtocol();
      return;
    }
    const { runId, leafId, event } = report;
    if (runId <= this.agentRunsSettled) {
      return;
    }
    const run = this.runs.get(runId);
    if (!run?.end) {
      this.failSettlementProtocol();
      return;
    }
    const messages = run.end.messages ?? [];
    const error = run.recoveryError ?? runSettlementError(event, messages);
    const checkpoint = leafId ?? run.leafId;
    const finalEvent: PiRpcEvent = {
      messages,
      settlementOnly: true,
      type: "agent_end",
      ...(error ? { settlementError: error } : {}),
      ...(run.recoveryError === undefined ? {} : { settlementErrorReported: true }),
      ...(checkpoint ? { providerCheckpointId: checkpoint } : {}),
    };
    if (this.agentRunsStarted === runId) {
      this.nativeRunActive = false;
    }
    this.agentRunsSettled = runId;
    this.deliveredRunActive = false;
    this.retireRunsThrough(runId);
    this.onEvent(finalEvent);
    this.onEvent({ ...event, type: "agent_settled" });
    this.settleRun(finalEvent);
    if (this.agentRunsStarted === runId) {
      this.inputs.settleTerminalSteer();
    }
  }

  private reportSupersededRunFailure(runId: number): void {
    const run = this.runs.get(runId);
    if (
      !run?.end ||
      run.end.willRetry === true ||
      run.overflowRecovered === true ||
      run.recoveryError !== undefined
    ) {
      return;
    }
    const error = runSettlementError(run.end, run.end.messages);
    if (!error) {
      return;
    }
    this.onEvent({
      deferSettlement: true,
      messages: [],
      settlementError: error,
      settlementSuperseded: true,
      type: "agent_end",
    });
  }

  private retireRunsThrough(runId: number): void {
    for (const id of this.runs.keys()) {
      if (id <= runId) {
        this.runs.delete(id);
      }
    }
  }

  private settleRun(event: PiRpcEvent): void {
    if (event.willRetry === true) {
      return;
    }
    const pending = this.pendingRunSettlements.shift();
    if (!pending) {
      return;
    }
    const error =
      typeof event.settlementError === "string"
        ? event.settlementError
        : runSettlementError(event, event.messages);
    pending.resolve({
      boundaryDelivered: true,
      ...(error ? { error: new Error(error) } : {}),
    });
  }

  private dropRunSettlement(pending: PendingRunSettlement): void {
    const index = this.pendingRunSettlements.indexOf(pending);
    if (index !== -1) {
      this.pendingRunSettlements.splice(index, 1);
    }
  }

  private async refreshLeafId(timeoutMs = CHANNEL_REQUEST_TIMEOUT_MS): Promise<void> {
    const { child } = this;
    if (!child || child.exited) {
      return;
    }
    const data = (await this.channelRequest({ method: "leaf" }, timeoutMs)) as
      | { leafId?: string | null }
      | undefined;
    if (data && typeof data.leafId === "string") {
      this.lastKnownLeafId = data.leafId;
    }
  }

  private async refreshContextUsage(): Promise<void> {
    const { child } = this;
    if (!child || child.exited) {
      return;
    }
    const data = (await child.requestOk({ type: "get_session_stats" })) as
      | {
          contextUsage?: { tokens?: number | null; contextWindow?: number };
        }
      | undefined;
    const usage = data?.contextUsage;
    if (usage && typeof usage.contextWindow === "number") {
      this.lastContextUsage = {
        contextWindow: usage.contextWindow,
        tokens: typeof usage.tokens === "number" ? usage.tokens : null,
      };
    }
  }

  private handleChannelMessage(message: Record<string, unknown>): void {
    if (message.kind === "subagent-hint") {
      this.options.onSubagentHint?.();
      void this.sessionModels.observe(message.evidence).then((readyRunId) => {
        if (readyRunId && !this.closed && this.child === this.modelChild && !this.child?.exited) {
          this.options.onSubagentHint?.(readyRunId);
        }
        return null;
      });
      return;
    }
    const { child } = this;
    if (message.kind === "tool-call" && child) {
      const id = String(message.id);
      const toolName = String(message.toolName);
      const toolArgs =
        typeof message.arguments === "object" && message.arguments !== null
          ? (message.arguments as Record<string, unknown>)
          : {};
      void this.forwardToolCall(toolName, toolArgs).then(
        (result) => {
          child.sendChannel({
            content: buildBridgeToolCallContent(result),
            id,
            isError: result.isError === true,
            kind: "tool-result",
          });
          return null;
        },
        (toolError: unknown) => {
          child.sendChannel({
            content: [
              {
                text: toolError instanceof Error ? toolError.message : String(toolError),
                type: "text",
              },
            ],
            id,
            isError: true,
            kind: "tool-result",
          });
          return null;
        },
      );
      return;
    }
    this.channel.handle(message);
  }

  private channelRequest(
    request: Record<string, unknown>,
    timeoutMs = CHANNEL_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    this.requireChild();
    return this.channel.request(request, timeoutMs);
  }

  private handleExit(info: PiRpcChildExitInfo): void {
    this.inspections.dispose();
    this.sessionModels.dispose();
    this.options.onProcessExit?.();
    const wasClosed = this.closed;
    this.closed = true;
    this.channel.dispose(new PiRpcChildExitedError(info));
    this.inputs.rejectPending("Pi exited before input was consumed");
    for (const pending of this.pendingRunSettlements.splice(0)) {
      pending.resolve({ error: new PiRpcChildExitedError(info) });
    }
    this.nativeRunActive = false;
    this.isCompacting = false;
    this.releasePiManualCompactionWaiters();
    if (!wasClosed) {
      this.onDone(new PiRpcChildExitedError(info));
    }
  }

  private trackProcessingState(event: PiRpcEvent): void {
    if (
      event.type === "agent_start" ||
      (event.type === "compaction_start" && event.reason === "manual")
    ) {
      this.processingGeneration += 1;
    }
    if (event.type === "compaction_start" && event.reason === "manual") {
      this.piManualCompactionActive = true;
    }
    if (event.type === "agent_start") {
      this.nativeRunActive = true;
      this.agentRunsStarted += 1;
      this.runs.set(this.agentRunsStarted, {});
    }
    if (!this.supportsSettlement && event.type === "agent_end" && event.willRetry !== true) {
      this.nativeRunActive = false;
    }
    if (event.type === "compaction_end" && event.reason === "manual") {
      this.releasePiManualCompactionWaiters();
    }
  }
}
