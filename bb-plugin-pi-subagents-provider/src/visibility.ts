import {
  createProviderVisibilityMetadata,
  getRawSdkMessage,
  getRecordProperty,
  getStringProperty,
  isRecord,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type {
  JsonRpcMessage,
  ProviderRawEventDescription,
  ProviderVisibilityMetadata,
} from "@get-bb/plugin-sdk/provider-bridge";

type PiAssistantEventType =
  | "text_delta"
  | "text_end"
  | "text_start"
  | "thinking_delta"
  | "thinking_end"
  | "thinking_start"
  | "toolcall_delta"
  | "toolcall_end"
  | "toolcall_start"
  | "unknown";

type PiMessageBoundaryRole = "assistant" | "custom" | "system" | "toolResult" | "user" | "unknown";

type PiSdkEventType =
  | "agent_end"
  | "agent_start"
  | "auto_retry_end"
  | "auto_retry_start"
  | "compaction_end"
  | "compaction_start"
  | "message_end"
  | "message_start"
  | "message_update"
  | "tool_execution_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "turn_end"
  | "turn_start"
  | "unknown";

interface PiThreadIdentityRawEvent {
  kind: "thread/identity";
}

interface PiThreadContextWindowUsageRawEvent {
  kind: "thread/contextWindowUsage/updated";
}

interface PiErrorRawEvent {
  kind: "error";
}

interface PiNonSdkRawEvent {
  kind: "non-sdk";
  method: string;
}

interface PiUnknownSdkRawEvent {
  kind: "sdk/unknown";
}

interface PiBookkeepingRawEvent {
  kind: "sdk/entry_appended:bookkeeping";
}

interface PiSimpleSdkRawEvent {
  kind: "sdk/simple";
  sdkType: Exclude<
    PiSdkEventType,
    "message_end" | "message_start" | "message_update" | "tool_execution_start" | "unknown"
  >;
}

interface PiMessageBoundaryRawEvent {
  kind: "sdk/message-boundary";
  role: PiMessageBoundaryRole;
  sdkType: "message_end" | "message_start";
}

interface PiMessageUpdateRawEvent {
  assistantEventType: PiAssistantEventType;
  content?: string;
  delta?: string;
  hasThinkingStartContent: boolean;
  kind: "sdk/message_update";
}

interface PiToolExecutionStartRawEvent {
  kind: "sdk/tool_execution_start";
}

type PiRawEvent =
  | PiBookkeepingRawEvent
  | PiErrorRawEvent
  | PiMessageBoundaryRawEvent
  | PiMessageUpdateRawEvent
  | PiNonSdkRawEvent
  | PiSimpleSdkRawEvent
  | PiThreadContextWindowUsageRawEvent
  | PiThreadIdentityRawEvent
  | PiToolExecutionStartRawEvent
  | PiUnknownSdkRawEvent;

const REVIEWED_BOOKKEEPING_CUSTOM_TYPES = new Set([
  "codemode-store",
  "token-audit:report",
  "token-audit:usage",
  "token-audit:watch",
  "com.openforge.codex-usage.confirmation.v2",
]);

const isReviewedBookkeepingAppend = function isReviewedBookkeepingAppend(
  message: Record<string, unknown>,
): boolean {
  if (getStringProperty(message, "type") !== "entry_appended") {
    return false;
  }
  const entry = getRecordProperty(message, "entry");
  if (!entry || getStringProperty(entry, "type") !== "custom") {
    return false;
  }
  const customType = getStringProperty(entry, "customType");
  const id = getStringProperty(entry, "id");
  const { parentId } = entry;
  const timestamp = getStringProperty(entry, "timestamp");
  const timestampMs = timestamp ? Date.parse(timestamp) : Number.NaN;
  return (
    customType !== undefined &&
    REVIEWED_BOOKKEEPING_CUSTOM_TYPES.has(customType) &&
    id !== undefined &&
    id.length > 0 &&
    id.trim() === id &&
    (parentId === null ||
      (typeof parentId === "string" && parentId.length > 0 && parentId.trim() === parentId)) &&
    Number.isFinite(timestampMs) &&
    new Date(timestampMs).toISOString() === timestamp
  );
};

const assertNever = function assertNever(value: never): never {
  throw new Error(`Unhandled Pi visibility value: ${String(value)}`);
};

const toPiSdkEventType = function toPiSdkEventType(type: string | undefined): PiSdkEventType {
  switch (type) {
    case "agent_end":
    case "agent_start":
    case "auto_retry_end":
    case "auto_retry_start":
    case "compaction_end":
    case "compaction_start":
    case "message_end":
    case "message_start":
    case "message_update":
    case "tool_execution_end":
    case "tool_execution_start":
    case "tool_execution_update":
    case "turn_end":
    case "turn_start": {
      return type;
    }
    default: {
      return "unknown";
    }
  }
};

const toPiMessageBoundaryRole = function toPiMessageBoundaryRole(
  role: string | undefined,
): PiMessageBoundaryRole {
  switch (role) {
    case "assistant":
    case "custom":
    case "system":
    case "toolResult":
    case "user": {
      return role;
    }
    default: {
      return "unknown";
    }
  }
};

const toPiAssistantEventType = function toPiAssistantEventType(
  type: string | undefined,
): PiAssistantEventType {
  switch (type) {
    case "text_delta":
    case "text_end":
    case "text_start":
    case "thinking_delta":
    case "thinking_end":
    case "thinking_start":
    case "toolcall_delta":
    case "toolcall_end":
    case "toolcall_start": {
      return type;
    }
    default: {
      return "unknown";
    }
  }
};

const hasPiThinkingStartContent = function hasPiThinkingStartContent(
  rawMessage: JsonRpcMessage,
): boolean {
  const sdkMessage = getRawSdkMessage(rawMessage);
  if (!sdkMessage) {
    return false;
  }
  const assistantMessage = getRecordProperty(sdkMessage, "message");
  const content = assistantMessage?.["content"];
  if (!Array.isArray(content)) {
    return false;
  }
  for (const block of content) {
    if (!isRecord(block) || getStringProperty(block, "type") !== "thinking") {
      continue;
    }
    const thinking = getStringProperty(block, "thinking");
    if (thinking && thinking.length > 0) {
      return true;
    }
  }
  return false;
};

const parsePiSdkEvent = function parsePiSdkEvent(
  event: JsonRpcMessage,
  message: Record<string, unknown>,
): PiRawEvent {
  const sdkType = toPiSdkEventType(getStringProperty(message, "type"));
  switch (sdkType) {
    case "message_start":
    case "message_end": {
      const payload = getRecordProperty(message, "message");
      return {
        kind: "sdk/message-boundary",
        role: toPiMessageBoundaryRole(payload ? getStringProperty(payload, "role") : undefined),
        sdkType,
      };
    }

    case "message_update": {
      const assistantMessageEvent = getRecordProperty(message, "assistantMessageEvent");
      return {
        assistantEventType: toPiAssistantEventType(
          assistantMessageEvent ? getStringProperty(assistantMessageEvent, "type") : undefined,
        ),
        content: assistantMessageEvent
          ? getStringProperty(assistantMessageEvent, "content")
          : undefined,
        delta: assistantMessageEvent
          ? getStringProperty(assistantMessageEvent, "delta")
          : undefined,
        hasThinkingStartContent: hasPiThinkingStartContent(event),
        kind: "sdk/message_update",
      };
    }

    case "tool_execution_start": {
      return { kind: "sdk/tool_execution_start" };
    }

    case "agent_end":
    case "agent_start":
    case "auto_retry_end":
    case "auto_retry_start":
    case "compaction_end":
    case "compaction_start":
    case "tool_execution_end":
    case "tool_execution_update":
    case "turn_end":
    case "turn_start": {
      return {
        kind: "sdk/simple",
        sdkType,
      };
    }

    case "unknown": {
      return { kind: "sdk/unknown" };
    }

    default: {
      return assertNever(sdkType);
    }
  }
};

const parsePiRawEvent = function parsePiRawEvent(event: JsonRpcMessage): PiRawEvent {
  if (event.method === "thread/identity") {
    return { kind: "thread/identity" };
  }

  if (event.method === "thread/contextWindowUsage/updated") {
    return { kind: "thread/contextWindowUsage/updated" };
  }

  if (event.method === "error") {
    return { kind: "error" };
  }

  if (event.method !== "sdk/message") {
    return {
      kind: "non-sdk",
      method: event.method,
    };
  }

  const message = getRawSdkMessage(event);
  if (!message) {
    return { kind: "sdk/unknown" };
  }

  if (isReviewedBookkeepingAppend(message)) {
    return { kind: "sdk/entry_appended:bookkeeping" };
  }

  return parsePiSdkEvent(event, message);
};

const describeSimpleSdkEvent = function describeSimpleSdkEvent(
  event: Extract<PiRawEvent, { kind: "sdk/simple" }>,
): ProviderRawEventDescription {
  switch (event.sdkType) {
    case "agent_end":
    case "agent_start":
    case "compaction_end":
    case "compaction_start":
    case "tool_execution_end":
    case "tool_execution_update": {
      return { coverage: "normalized", kind: `sdk/${event.sdkType}` };
    }
    case "auto_retry_end":
    case "auto_retry_start":
    case "turn_end":
    case "turn_start": {
      return { coverage: "noise", kind: `sdk/${event.sdkType}` };
    }
    default: {
      return assertNever(event.sdkType);
    }
  }
};

const describeSdkMessageUpdate = function describeSdkMessageUpdate(
  event: Extract<PiRawEvent, { kind: "sdk/message_update" }>,
): ProviderRawEventDescription {
  switch (event.assistantEventType) {
    case "text_delta": {
      return {
        coverage: "normalized",
        kind: "sdk/message_update:text_delta",
      };
    }
    case "thinking_start": {
      return {
        coverage: event.hasThinkingStartContent ? "normalized" : "noise",
        kind: "sdk/message_update:thinking_start",
      };
    }
    case "thinking_delta": {
      return {
        coverage: event.delta && event.delta.length > 0 ? "normalized" : "noise",
        kind: "sdk/message_update:thinking_delta",
      };
    }
    case "thinking_end": {
      return {
        coverage: event.content && event.content.length > 0 ? "normalized" : "noise",
        kind: "sdk/message_update:thinking_end",
      };
    }
    case "text_end":
    case "text_start":
    case "toolcall_delta":
    case "toolcall_end":
    case "toolcall_start": {
      return {
        coverage: "noise",
        kind: `sdk/message_update:${event.assistantEventType}`,
      };
    }
    case "unknown": {
      return { coverage: "unknown", kind: "sdk/message_update" };
    }
    default: {
      return assertNever(event.assistantEventType);
    }
  }
};

const describeParsedPiRawEvent = function describeParsedPiRawEvent(
  event: PiRawEvent,
): ProviderRawEventDescription {
  switch (event.kind) {
    case "thread/identity": {
      return { coverage: "normalized", kind: "thread/identity" };
    }

    case "thread/contextWindowUsage/updated": {
      return {
        coverage: "normalized",
        kind: "thread/contextWindowUsage/updated",
      };
    }

    case "error": {
      return { coverage: "normalized", kind: "error" };
    }

    case "non-sdk": {
      return { coverage: "unknown", kind: event.method };
    }

    case "sdk/unknown": {
      return { coverage: "unknown", kind: "sdk/unknown" };
    }

    case "sdk/entry_appended:bookkeeping": {
      return { coverage: "noise", kind: "sdk/entry_appended:bookkeeping" };
    }

    case "sdk/simple": {
      return describeSimpleSdkEvent(event);
    }

    case "sdk/message-boundary": {
      const kind = `sdk/${event.sdkType}:${event.role === "unknown" ? "" : event.role}`.replace(
        /:$/u,
        "",
      );
      return event.role === "unknown"
        ? { coverage: "unknown", kind: `sdk/${event.sdkType}` }
        : { coverage: "noise", kind };
    }

    case "sdk/message_update": {
      return describeSdkMessageUpdate(event);
    }

    case "sdk/tool_execution_start": {
      return { coverage: "normalized", kind: "sdk/tool_execution_start" };
    }

    default: {
      return assertNever(event);
    }
  }
};

export const piVisibilityMetadata: ProviderVisibilityMetadata<PiRawEvent> =
  createProviderVisibilityMetadata({
    describeParsedRawEvent: describeParsedPiRawEvent,
    parseRawEvent: parsePiRawEvent,
  });
