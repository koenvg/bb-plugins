import {
  PI_COMMAND_TOOL_NAMES,
  classifyPiToolUse,
  classifyPiToolResultFallback,
  resolvePiImageReadPath,
  hasPiImageContent,
} from "./pi-tool-shapes.js";
import { z } from "zod";
import { piErrorInfo } from "./pi-error-info.js";
import {
  PiAssistantStreams,
  ASSISTANT_STREAM_KEY,
  thinkingStreamChannel,
} from "./pi-assistant-streams.js";
import {
  ZERO_TOKEN_USAGE,
  addTokenUsage,
  errorEnvelopeSchema,
  extractResultText,
  jsonRpcEnvelopeSchema,
  normalizeProviderCommandOutput,
  providerRawEventSchema,
  sdkMessageEnvelopeSchema,
  textBlockSchema,
  threadContextWindowUsageEnvelopeSchema,
  toNonNegativeNumber,
  toOptionalString,
  toPositiveNumber,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type {
  DeltaItemShape,
  DeltaNoTurnFallback,
  JsonRpcMessage,
  ProviderRawEvent,
  ThreadDelta,
  ThreadEventTokenUsageBreakdown,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import { toCanonicalPiModelId } from "./model-list.js";
import { piVisibilityMetadata } from "./visibility.js";
import { runSettlementError } from "./bridge/run-settlement.js";

export interface PiContextWindowModel {
  contextWindow?: number;
  id: string;
  provider: string;
}

const piEventTypeSchema = z
  .object({
    type: z.enum([
      "agent_end",
      "agent_start",
      "compaction_end",
      "compaction_start",
      "message_end",
      "message_start",
      "message_update",
      "tool_execution_end",
      "tool_execution_start",
      "tool_execution_update",
    ]),
  })
  .passthrough();

const piPromptSettledEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("pi/prompt/settled"),
  params: z.object({
    error: z.string().optional(),
    status: z.enum(["completed", "failed"]),
    threadId: z.string().min(1),
  }),
});

const PI_IGNORED_EVENT_TYPES = new Set(["agent_settled"]);

const piIgnoredEventSchema = z
  .object({ type: z.string() })
  .passthrough()
  .refine((event) => PI_IGNORED_EVENT_TYPES.has(event.type));

const piMessageContentBlockSchema = z
  .object({
    type: z.string(),
  })
  .passthrough();

const piAssistantUsageSchema = z
  .object({
    cacheRead: z.number().nonnegative().optional().catch(undefined),
    cacheWrite: z.number().nonnegative().optional().catch(undefined),
    cacheWrite1h: z.number().nonnegative().optional().catch(undefined),
    input: z.number().optional(),
    output: z.number().optional(),
    totalTokens: z.number().optional(),
  })
  .passthrough();

const piConversationMessageSchema = z
  .object({
    content: z.union([z.string(), z.array(piMessageContentBlockSchema)]).optional(),
    errorMessage: z.string().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    role: z.string(),
    stopReason: z.string().optional(),
    usage: piAssistantUsageSchema.optional(),
  })
  .passthrough();

const piAssistantMessageSchema = piConversationMessageSchema.extend({
  content: z.array(piMessageContentBlockSchema),
  role: z.literal("assistant"),
});

const piCustomMessageBoundaryEventSchema = z
  .object({
    message: z
      .object({
        content: z.union([z.string(), z.array(piMessageContentBlockSchema)]),
        display: z.boolean(),
        role: z.literal("custom"),
      })
      .passthrough(),
    type: z.enum(["message_end", "message_start"]),
  })
  .passthrough();

const piAssistantMessageBoundaryEventSchema = z
  .object({
    message: piAssistantMessageSchema,
    type: z.enum(["message_end", "message_start"]),
  })
  .passthrough();

const piAgentEndEventSchema = z
  .object({
    deferSettlement: z.boolean().optional(),
    messages: z.array(piConversationMessageSchema),
    providerCheckpointId: z.string().min(1).optional(),
    settlementError: z.string().optional(),
    settlementErrorReported: z.boolean().optional(),
    settlementOnly: z.boolean().optional(),
    settlementSuperseded: z.boolean().optional(),
    type: z.literal("agent_end"),
    willRetry: z.boolean().default(false),
  })
  .passthrough();

const piCompactionStartEventSchema = z
  .object({
    reason: z.enum(["manual", "threshold", "overflow"]),
    type: z.literal("compaction_start"),
  })
  .passthrough();

const piCompactionEndEventSchema = z
  .object({
    aborted: z.boolean(),
    errorMessage: z.string().optional(),
    reason: z.enum(["manual", "threshold", "overflow"]),
    type: z.literal("compaction_end"),
  })
  .passthrough();

const piCompactionNoopMessages = new Set([
  "Compaction failed: Nothing to compact (session too small)",
  "Compaction failed: Already compacted",
]);

const isPiCompactionNoop = function isPiCompactionNoop(errorMessage: string): boolean {
  return piCompactionNoopMessages.has(errorMessage.trim());
};

const piMessageUpdateEventSchema = z
  .object({
    assistantMessageEvent: z
      .object({
        content: z.string().optional(),
        contentIndex: z.number().optional(),
        delta: z.string().optional(),
        type: z.string(),
      })
      .passthrough(),
    type: z.literal("message_update"),
  })
  .passthrough();

const piToolExecutionStartEventSchema = z
  .object({
    args: z.unknown(),
    toolCallId: z.string(),
    toolName: z.string(),
    type: z.literal("tool_execution_start"),
  })
  .passthrough();

const piToolExecutionEndEventSchema = z
  .object({
    isError: z.boolean(),
    result: z.unknown(),
    toolCallId: z.string(),
    toolName: z.string(),
    type: z.literal("tool_execution_end"),
  })
  .passthrough();

const piToolExecutionUpdateEventSchema = z
  .object({
    partialResult: z.unknown(),
    toolCallId: z.string(),
    toolName: z.string(),
    type: z.literal("tool_execution_update"),
  })
  .passthrough();

type PiAssistantMessage = z.infer<typeof piAssistantMessageSchema>;
type PiAssistantErrorMessage = PiAssistantMessage & {
  errorMessage: string;
  stopReason: "error";
};
type PiConversationMessage = z.infer<typeof piConversationMessageSchema>;
type PiToolExecutionUpdateEvent = z.infer<typeof piToolExecutionUpdateEventSchema>;

const PI_EMPTY_BASH_OUTPUT_PLACEHOLDERS = ["(no output)"] as const;
interface PiModelContextWindowLookup {
  byCanonicalId: ReadonlyMap<string, number>;
  byModelId: ReadonlyMap<string, number>;
}

export type PiModelContextWindowResolver = (
  lastAssistant: PiAssistantMessage | undefined,
) => number | null;

const buildPiModelContextWindowLookup = function buildPiModelContextWindowLookup(
  models: readonly PiContextWindowModel[],
): PiModelContextWindowLookup {
  const byCanonicalId = new Map<string, number>();
  const byModelId = new Map<string, number>();
  for (const model of models) {
    const contextWindow = toPositiveNumber(model.contextWindow);
    if (contextWindow === undefined) {
      continue;
    }
    byCanonicalId.set(toCanonicalPiModelId(model.provider, model.id), contextWindow);
    byModelId.set(model.id, contextWindow);
  }
  return { byCanonicalId, byModelId };
};

const resolvePiModelContextWindow = function resolvePiModelContextWindow(
  lastAssistant: PiAssistantMessage | undefined,
  modelContextWindowLookup: PiModelContextWindowLookup,
): number | null {
  const modelId = toOptionalString(lastAssistant?.model);
  if (!modelId) {
    return null;
  }

  const providerId = toOptionalString(lastAssistant?.provider);
  if (providerId) {
    return (
      modelContextWindowLookup.byCanonicalId.get(toCanonicalPiModelId(providerId, modelId)) ?? null
    );
  }

  return modelContextWindowLookup.byModelId.get(modelId) ?? null;
};

export const createPiModelContextWindowResolverFrom =
  function createPiModelContextWindowResolverFrom(
    models: readonly PiContextWindowModel[],
  ): PiModelContextWindowResolver {
    const modelContextWindowLookup = buildPiModelContextWindowLookup(models);
    return (lastAssistant) => resolvePiModelContextWindow(lastAssistant, modelContextWindowLookup);
  };

interface PiDeltaTranslationContext {
  threadId?: string;
  parentToolCallId?: string;
  cwd?: string;
}

interface CreatePiDeltaTranslatorOptions {
  resolveModelContextWindow: PiModelContextWindowResolver;
}

const MAX_STARTED_TOOL_SHAPES = 1024;

interface StartedPiTool {
  shape: DeltaItemShape;
  deferredImageReadPath: string | null;
}

const toolShapeKey = function toolShapeKey(
  context: PiDeltaTranslationContext | undefined,
  toolCallId: string,
): string {
  return `${context?.threadId ?? ""} ${toolCallId}`;
};

const toRawEvent = function toRawEvent(rawEvent: JsonRpcMessage): ProviderRawEvent {
  const parsed = providerRawEventSchema.safeParse(rawEvent);
  if (parsed.success) {
    return parsed.data;
  }
  return {
    jsonrpc: "2.0",
    ...(rawEvent.id === undefined ? {} : { id: rawEvent.id }),
    method: rawEvent.method,
    params: {
      serializationError: "Provider raw event params were not JSON-serializable.",
    },
  };
};

const extractAssistantText = function extractAssistantText(
  message: PiAssistantMessage,
): string | undefined {
  const { content } = message;
  const chunks: string[] = [];
  for (const block of content) {
    const parsedBlock = textBlockSchema.safeParse(block);
    if (parsedBlock.success) {
      chunks.push(parsedBlock.data.text);
    }
  }
  const text = chunks.join("\n").trim();
  return text.length > 0 ? text : undefined;
};

const extractCustomMessageText = function extractCustomMessageText(
  content: z.infer<typeof piCustomMessageBoundaryEventSchema>["message"]["content"],
): string | undefined {
  const text = (
    typeof content === "string"
      ? content
      : content
          .flatMap((block) => {
            const parsedBlock = textBlockSchema.safeParse(block);
            return parsedBlock.success ? [parsedBlock.data.text] : [];
          })
          .join("\n")
  ).trim();
  return text.length > 0 ? text : undefined;
};

const findLastAssistantMessage = function findLastAssistantMessage(
  messages: PiConversationMessage[],
): PiAssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const parsedMessage = piAssistantMessageSchema.safeParse(message);
    if (parsedMessage.success) {
      return parsedMessage.data;
    }
  }
  return undefined;
};

const isPiAssistantError = function isPiAssistantError(
  message: PiAssistantMessage,
): message is PiAssistantErrorMessage {
  return (
    message.stopReason === "error" &&
    typeof message.errorMessage === "string" &&
    message.errorMessage.trim().length > 0
  );
};

const toAssistantUsageBreakdown = function toAssistantUsageBreakdown(
  lastAssistant: PiAssistantMessage | undefined,
) {
  const typedUsage = lastAssistant?.usage;
  if (!typedUsage) {
    return;
  }

  const inputTokens = toNonNegativeNumber(typedUsage.input);
  const outputTokens = toNonNegativeNumber(typedUsage.output);
  const cachedInputTokens =
    toNonNegativeNumber(typedUsage.cacheRead) + toNonNegativeNumber(typedUsage.cacheWrite);
  const totalTokens = toNonNegativeNumber(typedUsage.totalTokens);

  return {
    cachedInputTokens,
    inputTokens,
    totalTokens: totalTokens > 0 ? totalTokens : inputTokens + outputTokens + cachedInputTokens,
    ...(typedUsage.cacheRead === undefined ? {} : { cacheReadInputTokens: typedUsage.cacheRead }),
    ...(typedUsage.cacheWrite === undefined
      ? {}
      : { cacheWriteInputTokens: typedUsage.cacheWrite }),
    outputTokens,
    reasoningOutputTokens: 0,
  };
};

const PI_ONE_HOUR_CACHE_TTL_MS = 60 * 60_000;
const PI_FIVE_MINUTE_CACHE_TTL_MS = 5 * 60_000;

const toPromptCacheTtlMs = function toPromptCacheTtlMs(
  lastAssistant: PiAssistantMessage | undefined,
): number | undefined {
  const usage = lastAssistant?.usage;
  if (usage?.cacheWrite1h === undefined) {
    return undefined;
  }
  if (usage.cacheWrite1h > 0) {
    return PI_ONE_HOUR_CACHE_TTL_MS;
  }
  if (toNonNegativeNumber(usage.cacheWrite) > 0) {
    return PI_FIVE_MINUTE_CACHE_TTL_MS;
  }
  return undefined;
};

const extractPiCommandExecutionOutput = function extractPiCommandExecutionOutput(
  content: unknown,
): string | undefined {
  return normalizeProviderCommandOutput({
    emptyPlaceholders: PI_EMPTY_BASH_OUTPUT_PLACEHOLDERS,
    text: extractResultText(content),
  });
};

const extractPiToolProgressText = function extractPiToolProgressText(
  event: PiToolExecutionUpdateEvent,
): string {
  const text = extractResultText(event.partialResult).trim();
  return text.length > 0 ? text : `${event.toolName} progress update`;
};

const unhandledDeltas = function unhandledDeltas(
  rawEvent: JsonRpcMessage,
  parentToolCallId: string | undefined,
): ThreadDelta[] {
  const description = piVisibilityMetadata.describeRawEvent(rawEvent);
  if (description.coverage !== "unknown") {
    return [];
  }
  return [
    {
      kind: "unhandled",
      raw: toRawEvent(rawEvent),
      rawType: description.kind,
      vouchedTurn: true,
      ...(parentToolCallId ? { parentRef: parentToolCallId } : {}),
    },
  ];
};

const noTurnFallbackFor = function noTurnFallbackFor(
  rawMessage: unknown,
  context: PiDeltaTranslationContext | undefined,
): DeltaNoTurnFallback {
  const rawEvent: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: "sdk/message",
    params: {
      ...(context?.threadId ? { threadId: context.threadId } : {}),
      message: rawMessage,
    },
  };
  return {
    raw: toRawEvent(rawEvent),
    rawType: piVisibilityMetadata.describeRawEvent(rawEvent).kind,
  };
};

const unexpectedSdkEventDeltas = function unexpectedSdkEventDeltas(
  rawMessage: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const fallback = noTurnFallbackFor(rawMessage, context);
  return [
    {
      kind: "unhandled",
      raw: fallback.raw,
      rawType: fallback.rawType,
      vouchedTurn: true,
      ...(context?.parentToolCallId ? { parentRef: context.parentToolCallId } : {}),
    },
  ];
};

const translateCompactionStart = function translateCompactionStart(
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = piCompactionStartEventSchema.safeParse(event);
  if (!parsed.success) {
    return unexpectedSdkEventDeltas(event, context);
  }
  const open: ThreadDelta = {
    item: { type: "compaction" },
    key: { channel: "compaction" },
    kind: "item.open",
    ...(parsed.data.reason === "manual" ? {} : { attach: "currentOrLast" }),
    noTurnFallback: noTurnFallbackFor(event, context),
  };
  return parsed.data.reason === "manual" ? [{ kind: "turn.open" }, open] : [open];
};

export const createPiDeltaTranslator = function createPiDeltaTranslator(
  options: CreatePiDeltaTranslatorOptions,
) {
  const { resolveModelContextWindow } = options;

  const startedToolShapes = new Map<string, StartedPiTool>();
  const cumulativeTokensByThreadId = new Map<string, ThreadEventTokenUsageBreakdown>();
  const promptCacheTtlMsByThreadId = new Map<string, number>();
  const assistantStreams = new PiAssistantStreams();

  const clearThreadToolShapes = function clearThreadToolShapes(
    context: PiDeltaTranslationContext | undefined,
  ): void {
    const prefix = `${context?.threadId ?? ""} `;
    for (const key of startedToolShapes.keys()) {
      if (key.startsWith(prefix)) {
        startedToolShapes.delete(key);
      }
    }
  };

  const resetThread = function resetThread(threadId: string): void {
    cumulativeTokensByThreadId.delete(threadId);
    promptCacheTtlMsByThreadId.delete(threadId);
    clearThreadToolShapes({ threadId });
    assistantStreams.resetThread(threadId);
  };

  const rememberStartedToolShape = function rememberStartedToolShape(
    key: string,
    started: StartedPiTool,
  ): void {
    startedToolShapes.set(key, started);
    while (startedToolShapes.size > MAX_STARTED_TOOL_SHAPES) {
      const oldest = startedToolShapes.keys().next();
      if (oldest.done === true) {
        break;
      }
      startedToolShapes.delete(oldest.value);
    }
  };

  const translateMessageBoundary = function translateMessageBoundary(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const assistantEvent = piAssistantMessageBoundaryEventSchema.safeParse(event);
    if (assistantEvent.success) {
      const { message } = assistantEvent.data;
      if (assistantEvent.data.type === "message_start") {
        return assistantStreams.start(context);
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return [];
      }
      assistantStreams.markMessageClosed(context);
      const text = extractAssistantText(message);
      if (!text) {
        return [];
      }
      return [
        {
          channel: "agentMessage",
          key: { channel: ASSISTANT_STREAM_KEY, ...parentRefField },
          kind: "item.textClose",
          text,
        },
      ];
    }
    const piEvent = piCustomMessageBoundaryEventSchema.safeParse(event);
    if (!piEvent.success) {
      return [];
    }
    if (piEvent.data.type === "message_end" || !piEvent.data.message.display) {
      return [];
    }
    const text = extractCustomMessageText(piEvent.data.message.content);
    if (text === undefined) {
      return [];
    }
    return [{ kind: "input.provider", text, ...parentRefField }];
  };

  const translateCompactionEnd = function translateCompactionEnd(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsed = piCompactionEndEventSchema.safeParse(event);
    if (!parsed.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const succeeded = !parsed.data.aborted && !parsed.data.errorMessage;
    const compacted: ThreadDelta = {
      kind: "context.compacted",
      noTurnFallback: noTurnFallbackFor(event, context),
    };
    if (parsed.data.reason === "manual") {
      clearThreadToolShapes(context);
      const compactionNoopDetail =
        !parsed.data.aborted &&
        parsed.data.errorMessage !== undefined &&
        isPiCompactionNoop(parsed.data.errorMessage)
          ? parsed.data.errorMessage
          : undefined;
      if (compactionNoopDetail !== undefined) {
        return [
          {
            category: "compaction-skipped",
            details: compactionNoopDetail,
            kind: "provider.warning",
            summary: "Context compaction skipped",
            vouchedTurn: true,
          },
          { kind: "turn.boundary", status: "completed" },
        ];
      }
      let status: "completed" | "interrupted" | "failed" = "completed";
      if (parsed.data.aborted) {
        status = "interrupted";
      } else if (parsed.data.errorMessage) {
        status = "failed";
      }
      return [
        ...(succeeded ? [compacted] : []),
        {
          kind: "turn.boundary",
          status,
          ...(parsed.data.errorMessage ? { error: { message: parsed.data.errorMessage } } : {}),
        },
      ];
    }
    if (succeeded) {
      return [compacted];
    }
    return [
      {
        detail: parsed.data.errorMessage ?? "Automatic context compaction was interrupted",
        errorInfo: piErrorInfo(
          parsed.data.errorMessage ?? "Automatic context compaction was interrupted",
        ),
        kind: "provider.error",
        message: parsed.data.aborted
          ? "Context compaction interrupted"
          : "Context compaction failed",
      },
    ];
  };

  const appendAgentTextClose = function appendAgentTextClose(
    deltas: ThreadDelta[],
    lastAssistant: PiAssistantMessage | undefined,
    settlementOnly: boolean | undefined,
    settlementError: string | undefined,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ) {
    const assistantClosed = assistantStreams.takeMessageClosed(context);
    if (lastAssistant && !assistantClosed && !settlementOnly && !settlementError) {
      const text = extractAssistantText(lastAssistant);
      if (text) {
        deltas.push({
          channel: "agentMessage",
          key: { channel: ASSISTANT_STREAM_KEY, ...parentRefField },
          kind: "item.textClose",
          text,
        });
      }
    }
  };

  const appendAgentUsage = function appendAgentUsage(
    deltas: ThreadDelta[],
    lastAssistant: PiAssistantMessage | undefined,
    settlementOnly: boolean | undefined,
    settlementError: string | undefined,
    context: PiDeltaTranslationContext | undefined,
  ) {
    const usage = settlementOnly ? undefined : toAssistantUsageBreakdown(lastAssistant);
    if (usage && !(settlementError && usage.totalTokens === 0)) {
      const threadKey = context?.threadId ?? "";
      const total = addTokenUsage(
        cumulativeTokensByThreadId.get(threadKey) ?? ZERO_TOKEN_USAGE,
        usage,
      );
      cumulativeTokensByThreadId.set(threadKey, total);
      const reportedTtlMs = toPromptCacheTtlMs(lastAssistant);
      if (reportedTtlMs !== undefined) {
        promptCacheTtlMsByThreadId.set(threadKey, reportedTtlMs);
      }
      const promptCacheTtlMs = promptCacheTtlMsByThreadId.get(threadKey);
      deltas.push({
        kind: "usage",
        last: usage,
        modelContextWindow: resolveModelContextWindow(lastAssistant),
        total,
        ...(promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs }),
      });
    }
  };

  const translateAgentEnd = function translateAgentEnd(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const piEvent = piAgentEndEventSchema.safeParse(event);
    if (!piEvent.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const lastAssistant = findLastAssistantMessage(piEvent.data.messages);
    if (piEvent.data.willRetry && !piEvent.data.deferSettlement) {
      if (lastAssistant && isPiAssistantError(lastAssistant)) {
        return [
          {
            detail: lastAssistant.errorMessage,
            errorInfo: piErrorInfo(lastAssistant.errorMessage),
            kind: "provider.error",
            message: "Provider error",
            willRetry: true,
          },
        ];
      }
      return [];
    }
    const settlementError =
      piEvent.data.settlementError ?? runSettlementError(piEvent.data, piEvent.data.messages);
    if (settlementError && !piEvent.data.deferSettlement) {
      clearThreadToolShapes(context);
      const failure: ThreadDelta[] = [];
      if (!piEvent.data.settlementErrorReported) {
        failure.push({
          detail: settlementError,
          errorInfo: piErrorInfo(settlementError),
          kind: "provider.error",
          message: "Provider error",
        });
      }
      failure.push({
        error: { message: settlementError },
        kind: "turn.boundary",
        status: "failed",
        ...(piEvent.data.providerCheckpointId === undefined
          ? {}
          : { providerCheckpointId: piEvent.data.providerCheckpointId }),
      });
      return failure;
    }
    if (!piEvent.data.deferSettlement) {
      clearThreadToolShapes(context);
    }
    const deltas: ThreadDelta[] = [];
    if (
      settlementError &&
      piEvent.data.deferSettlement &&
      (piEvent.data.willRetry || piEvent.data.settlementSuperseded)
    ) {
      deltas.push({
        detail: settlementError,
        errorInfo: piErrorInfo(settlementError),
        kind: "provider.error",
        message: "Provider error",
        ...(piEvent.data.willRetry ? { willRetry: true } : {}),
      });
    }
    appendAgentTextClose(
      deltas,
      lastAssistant,
      piEvent.data.settlementOnly,
      settlementError,
      context,
      parentRefField,
    );
    appendAgentUsage(deltas, lastAssistant, piEvent.data.settlementOnly, settlementError, context);
    if (piEvent.data.deferSettlement) {
      return deltas;
    }
    deltas.push({
      kind: "turn.boundary",
      status: "completed",
      ...(piEvent.data.providerCheckpointId === undefined
        ? {}
        : { providerCheckpointId: piEvent.data.providerCheckpointId }),
      claimIfIdle: true,
    });
    return deltas;
  };

  const translateMessageUpdate = function translateMessageUpdate(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const piEvent = piMessageUpdateEventSchema.safeParse(event);
    if (!piEvent.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const assistantEvent = piEvent.data.assistantMessageEvent;
    if (assistantEvent.type === "text_delta") {
      const { delta } = assistantEvent;
      if (!delta) {
        return [];
      }
      return [
        {
          channel: "agentMessage",
          key: { channel: ASSISTANT_STREAM_KEY, ...parentRefField },
          kind: "item.textDelta",
          text: delta,
        },
      ];
    }
    if (assistantEvent.type === "thinking_delta") {
      const { delta } = assistantEvent;
      if (!delta) {
        return [];
      }
      if (typeof assistantEvent.contentIndex !== "number") {
        return unexpectedSdkEventDeltas(event, context);
      }
      assistantStreams.appendThinking(context, assistantEvent.contentIndex);
      return [
        {
          channel: "reasoningText",
          key: {
            channel: thinkingStreamChannel(assistantEvent.contentIndex),
            ...parentRefField,
          },
          kind: "item.textDelta",
          text: delta,
        },
      ];
    }
    if (assistantEvent.type === "thinking_end") {
      const { content } = assistantEvent;
      if (!content) {
        return [];
      }
      if (typeof assistantEvent.contentIndex !== "number") {
        return unexpectedSdkEventDeltas(event, context);
      }
      assistantStreams.finishThinking(context, assistantEvent.contentIndex);
      return [
        {
          channel: "reasoningText",
          key: {
            channel: thinkingStreamChannel(assistantEvent.contentIndex),
            ...parentRefField,
          },
          kind: "item.textClose",
          text: content,
        },
      ];
    }
    return [];
  };

  const translateToolStart = function translateToolStart(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const piEvent = piToolExecutionStartEventSchema.safeParse(event);
    if (!piEvent.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const shape = classifyPiToolUse(piEvent.data.toolName, piEvent.data.args, context?.cwd);
    const deferredImageReadPath = resolvePiImageReadPath(
      piEvent.data.toolName,
      piEvent.data.args,
      context?.cwd,
    );
    rememberStartedToolShape(toolShapeKey(context, piEvent.data.toolCallId), {
      deferredImageReadPath,
      shape,
    });
    if (deferredImageReadPath !== null) {
      return [];
    }
    return [
      {
        item: shape,
        key: {
          providerItemId: piEvent.data.toolCallId,
          ...parentRefField,
        },
        kind: "item.open",
        noTurnFallback: noTurnFallbackFor(piEvent.data, context),
      },
    ];
  };

  const translateToolEnd = function translateToolEnd(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const piEvent = piToolExecutionEndEventSchema.safeParse(event);
    if (!piEvent.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const resultText = extractResultText(piEvent.data.result);
    const aggregatedOutput = PI_COMMAND_TOOL_NAMES.has(piEvent.data.toolName)
      ? extractPiCommandExecutionOutput(piEvent.data.result)
      : undefined;
    const shapeKey = toolShapeKey(context, piEvent.data.toolCallId);
    const started = startedToolShapes.get(shapeKey);
    startedToolShapes.delete(shapeKey);
    const deferredImageReadPath = started?.deferredImageReadPath ?? null;
    const terminalShape: DeltaItemShape =
      deferredImageReadPath !== null &&
      !piEvent.data.isError &&
      hasPiImageContent(piEvent.data.result)
        ? { path: deferredImageReadPath, type: "imageView" }
        : (started?.shape ?? classifyPiToolResultFallback(piEvent.data.toolName));
    const key = {
      providerItemId: piEvent.data.toolCallId,
      ...parentRefField,
    };
    const noTurnFallback = noTurnFallbackFor(piEvent.data, context);
    const deferredOpen: ThreadDelta[] =
      deferredImageReadPath === null
        ? []
        : [{ item: terminalShape, key, kind: "item.open", noTurnFallback }];
    return [
      ...deferredOpen,
      {
        exitCode: piEvent.data.isError ? 1 : 0,
        item: terminalShape,
        key,
        kind: "item.close",
        noTurnFallback,
        resultText,
        status: piEvent.data.isError ? "failed" : "completed",
        ...(aggregatedOutput === undefined ? {} : { aggregatedOutput }),
      },
    ];
  };

  const translateToolUpdate = function translateToolUpdate(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
    parentRefField: { parentRef?: string },
  ): ThreadDelta[] {
    const piEvent = piToolExecutionUpdateEventSchema.safeParse(event);
    if (!piEvent.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const started = startedToolShapes.get(toolShapeKey(context, piEvent.data.toolCallId));
    if ((started?.deferredImageReadPath ?? null) !== null) {
      return [];
    }
    if (PI_COMMAND_TOOL_NAMES.has(piEvent.data.toolName)) {
      const snapshot = extractPiCommandExecutionOutput(piEvent.data.partialResult);
      if (snapshot === undefined) {
        return [];
      }
      return [
        {
          key: {
            providerItemId: piEvent.data.toolCallId,
            ...parentRefField,
          },
          kind: "command.outputSnapshot",
          noTurnFallback: noTurnFallbackFor(piEvent.data, context),
          text: snapshot,
        },
      ];
    }
    return [
      {
        key: {
          providerItemId: piEvent.data.toolCallId,
          ...parentRefField,
        },
        kind: "item.progress",
        message: extractPiToolProgressText(piEvent.data),
        noTurnFallback: noTurnFallbackFor(piEvent.data, context),
      },
    ];
  };

  const translatePiEvent = function translatePiEvent(
    event: unknown,
    context: PiDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const eventType = piEventTypeSchema.safeParse(event);
    if (!eventType.success) {
      return [];
    }
    const parentRef = context?.parentToolCallId;
    const parentRefField = parentRef ? { parentRef } : {};

    switch (eventType.data.type) {
      case "agent_start": {
        return [{ kind: "turn.open" }];
      }

      case "message_end":
      case "message_start": {
        return translateMessageBoundary(event, context, parentRefField);
      }

      case "compaction_start": {
        return translateCompactionStart(event, context);
      }

      case "compaction_end": {
        return translateCompactionEnd(event, context);
      }

      case "agent_end": {
        return translateAgentEnd(event, context, parentRefField);
      }

      case "message_update": {
        return translateMessageUpdate(event, context, parentRefField);
      }

      case "tool_execution_start": {
        return translateToolStart(event, context, parentRefField);
      }

      case "tool_execution_end": {
        return translateToolEnd(event, context, parentRefField);
      }

      case "tool_execution_update": {
        return translateToolUpdate(event, context, parentRefField);
      }

      default: {
        return [];
      }
    }
  };

  const translate = function translate(
    event: unknown,
    context?: PiDeltaTranslationContext,
  ): ThreadDelta[] {
    const sdkEnvelope = sdkMessageEnvelopeSchema.safeParse(event);
    if (sdkEnvelope.success) {
      if (piIgnoredEventSchema.safeParse(sdkEnvelope.data.params.message).success) {
        return [];
      }
      const parentToolCallId =
        sdkEnvelope.data.params.parent_tool_use_id ?? context?.parentToolCallId;
      const translated = translate(sdkEnvelope.data.params.message, {
        ...context,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      return translated.length > 0
        ? translated
        : unhandledDeltas(
            {
              jsonrpc: "2.0",
              method: sdkEnvelope.data.method,
              params: sdkEnvelope.data.params,
            },
            parentToolCallId,
          );
    }

    const promptSettledEnvelope = piPromptSettledEnvelopeSchema.safeParse(event);
    if (promptSettledEnvelope.success) {
      clearThreadToolShapes(context);
      return [
        {
          kind: "turn.boundary",
          status: promptSettledEnvelope.data.params.status,
          ...(promptSettledEnvelope.data.params.error === undefined
            ? {}
            : { error: { message: promptSettledEnvelope.data.params.error } }),
          claimIfIdle: true,
        },
      ];
    }

    const contextWindowUsageEnvelope = threadContextWindowUsageEnvelopeSchema.safeParse(event);
    if (contextWindowUsageEnvelope.success) {
      const { contextWindowUsage } = contextWindowUsageEnvelope.data.params;
      const used = contextWindowUsage.usedTokens;
      const size = contextWindowUsage.modelContextWindow;
      return [
        {
          attach: "currentOrLast",
          estimated: contextWindowUsage.estimated,
          kind: "contextWindow",
          size: toPositiveNumber(size) ?? null,
          used: typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : null,
        },
      ];
    }

    const errorEnvelope = errorEnvelopeSchema.safeParse(event);
    if (errorEnvelope.success) {
      clearThreadToolShapes(context);
      const detail = errorEnvelope.data.params?.message ?? "unknown error";
      return [
        {
          detail,
          errorInfo: piErrorInfo(detail),
          kind: "provider.error",
          message: "Provider error",
          settlesTurn: true,
        },
      ];
    }

    const envelope = jsonRpcEnvelopeSchema.safeParse(event);
    if (envelope.success) {
      return unhandledDeltas(
        {
          jsonrpc: "2.0",
          method: envelope.data.method,
          ...(envelope.data.params ? { params: envelope.data.params } : {}),
        },
        context?.parentToolCallId,
      );
    }

    return translatePiEvent(event, context);
  };

  return { resetThread, translate };
};
