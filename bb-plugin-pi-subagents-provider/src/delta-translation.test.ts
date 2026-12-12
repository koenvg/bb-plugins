import { readFileSync } from "node:fs";
import path2 from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { experimental_createDeltaAssembler as createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { DeltaAssembler, ThreadEvent } from "@get-bb/plugin-sdk/provider-bridge/testing";
import {
  createPiDeltaTranslator,
  createPiModelContextWindowResolverFrom,
} from "./delta-translation.js";
import type { PiModelContextWindowResolver } from "./delta-translation.js";

const { resolve } = path2;

const builtinCatalogResolver = createPiModelContextWindowResolverFrom(
  getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)),
);

const __dirname = import.meta.dirname;
const FIXTURES = resolve(__dirname, "./__fixtures__/pi");

const threadScope = function threadScope(): ThreadEvent["scope"] {
  return { kind: "thread" };
};

const turnScope = function turnScope(turnId: string): ThreadEvent["scope"] {
  return { kind: "turn", turnId };
};

const THREAD_ID = "bb-thread-1";
const ENTROPY = "pi-test";
const TURN_ID_PATTERN = /^pi-test-t\d+$/u;
const ITEM_ID_PATTERN = /^pi-test-i\d+$/u;

const loadFixture = function loadFixture(name: string): AgentSessionEvent {
  return JSON.parse(readFileSync(resolve(FIXTURES, name), "utf-8")) as AgentSessionEvent;
};

interface PiTestContext {
  cwd?: string;
  threadId?: string;
  parentToolCallId?: string;
}

interface PiEquivalenceHarness {
  assembler: DeltaAssembler;
  translate: (event: unknown, context?: PiTestContext) => ThreadEvent[];
  openTurnId: () => string;
}

const createHarness = function createHarness(options?: {
  resolveModelContextWindow?: PiModelContextWindowResolver;
}): PiEquivalenceHarness {
  const translator = createPiDeltaTranslator({
    resolveModelContextWindow: options?.resolveModelContextWindow ?? builtinCatalogResolver,
  });
  const assembler = createDeltaAssembler({
    entropyPrefix: ENTROPY,
    providerId: "pi-subagents",
    textDeltaFlushMs: 0,
  });
  return {
    assembler,
    openTurnId() {
      return assembler.getOpenTurnId(THREAD_ID) ?? "";
    },
    translate(event, context) {
      return assembler.assemble({
        deltas: translator.translate(event, context),
        threadId: context?.threadId ?? THREAD_ID,
      });
    },
  };
};

const sdkMessage = function sdkMessage(message: unknown) {
  return {
    jsonrpc: "2.0" as const,
    method: "sdk/message",
    params: { message, threadId: "pi-thread-1" },
  };
};

const createPiCustomMessage = function createPiCustomMessage(args: {
  content: string | Record<string, unknown>[];
  display?: boolean;
}) {
  return {
    content: args.content,
    customType: "ad-process:notification",
    details: { attention: "turn", kind: "success", processId: "proc_551c" },
    display: args.display ?? true,
    role: "custom",
    timestamp: 1_786_919_243_630,
  };
};

const createPiAgentErrorEvent = function createPiAgentErrorEvent(
  errorMessage: string,
  willRetry: boolean,
): AgentSessionEvent {
  return {
    messages: [
      {
        api: "anthropic-messages",
        content: [],
        errorMessage,
        model: "claude-haiku-4-5",
        provider: "anthropic",
        role: "assistant",
        stopReason: "error",
        timestamp: 1_777_995_781_000,
        usage: {
          cacheRead: 0,
          cacheWrite: 0,
          cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
          input: 0,
          output: 0,
          totalTokens: 0,
        },
      },
    ],
    type: "agent_end",
    willRetry,
  };
};

interface PiBashStartEventArgs {
  command: string;
  cwd?: string;
  toolCallId: string;
}

const createPiBashStartEvent = function createPiBashStartEvent(
  args: PiBashStartEventArgs,
): AgentSessionEvent {
  return {
    args: { command: args.command, cwd: args.cwd ?? "/repo" },
    toolCallId: args.toolCallId,
    toolName: "bash",
    type: "tool_execution_start",
  };
};

interface PiBashUpdateEventArgs {
  text: string;
  threadId: string;
  toolCallId: string;
}

const createPiBashUpdateEvent = function createPiBashUpdateEvent(args: PiBashUpdateEventArgs) {
  return {
    jsonrpc: "2.0" as const,
    method: "sdk/message",
    params: {
      message: {
        partialResult: {
          content: [{ text: args.text, type: "text" as const }],
        },
        toolCallId: args.toolCallId,
        toolName: "bash" as const,
        type: "tool_execution_update" as const,
      },
      threadId: args.threadId,
    },
  };
};

const createTextDeltaEvent = function createTextDeltaEvent(): AgentSessionEvent {
  return loadFixture("message-update-delta.json");
};

const agentMessageDeltaId = function agentMessageDeltaId(
  events: ThreadEvent[],
): string | undefined {
  const delta = events.find(
    (event): event is Extract<ThreadEvent, { type: "item/agentMessage/delta" }> =>
      event.type === "item/agentMessage/delta",
  );
  return delta?.itemId;
};

it("isolates unfinished reasoning by thread and parent and clears it on reset", () => {
  const translator = createPiDeltaTranslator({ resolveModelContextWindow: () => null });
  const thinking = {
    assistantMessageEvent: { contentIndex: 0, delta: "Private reasoning", type: "thinking_delta" },
    type: "message_update",
  };
  const start = { message: { content: [], role: "assistant" }, type: "message_start" };
  const first = { parentToolCallId: "child", threadId: "first" };
  const second = { parentToolCallId: "child", threadId: "second" };
  translator.translate(thinking, first);
  translator.translate(thinking, second);
  expect(translator.translate(start, { ...first, parentToolCallId: "other" })).toEqual([
    {
      channel: "agentMessage",
      key: { channel: "assistant", parentRef: "other" },
      kind: "item.textClose",
    },
  ]);
  expect(translator.translate(start, second)).toEqual([
    {
      channel: "reasoningText",
      key: { channel: "thinking-0", parentRef: "child" },
      kind: "item.textClose",
    },
    {
      channel: "agentMessage",
      key: { channel: "assistant", parentRef: "child" },
      kind: "item.textClose",
    },
  ]);
  translator.resetThread("first");
  expect(translator.translate(start, first)).toEqual([
    {
      channel: "agentMessage",
      key: { channel: "assistant", parentRef: "child" },
      kind: "item.textClose",
    },
  ]);
});

const completedMessages = (events: ThreadEvent[]) =>
  events.flatMap((event) =>
    event.type === "item/completed" && event.item.type === "agentMessage" ? [event.item] : [],
  );

const translateManualCompaction = function translateManualCompaction(args: {
  aborted: boolean;
  errorMessage?: string;
}) {
  const harness = createHarness();
  const started = harness.translate({
    reason: "manual",
    type: "compaction_start",
  } satisfies AgentSessionEvent);
  const turnId = harness.openTurnId();
  const completed = harness.translate({
    reason: "manual",
    result: undefined,
    type: "compaction_end",
    willRetry: false,
    ...args,
  } satisfies AgentSessionEvent);
  return { completed, started, turnId };
};

describe("pi delta translation equivalence", () => {
  it.each([false, true])("drops Pi system message boundaries (active turn: %s)", (activeTurn) => {
    const harness = createHarness();
    if (activeTurn) {
      harness.translate(sdkMessage(loadFixture("agent-start.json")));
    }
    const message = {
      content: "",
      role: "system",
      sections: { instructions: "Synthetic internal prompt" },
      timestamp: 0,
    };

    const events = ["message_start", "message_end"].flatMap((type) =>
      harness.translate(sdkMessage({ message, type })),
    );

    expect(events).toEqual([]);
  });

  const undisplayedSessionEvents: AgentSessionEvent[] = [
    { level: "medium", type: "thinking_level_changed" },
    { followUp: [], steering: ["steer"], type: "queue_update" },
    { name: "Renamed", type: "session_info_changed" },
    {
      attempt: 1,
      delayMs: 1000,
      errorMessage: "overloaded",
      maxAttempts: 3,
      type: "summarization_retry_scheduled",
    },
    {
      reason: "threshold",
      source: "compaction",
      type: "summarization_retry_attempt_start",
    },
    { type: "summarization_retry_finished" },
  ];

  it.each(
    undisplayedSessionEvents.flatMap((event) =>
      [false, true].map((activeTurn) => ({ activeTurn, event })),
    ),
  )("drops $event.type as internal noise (active turn: $activeTurn)", ({ activeTurn, event }) => {
    const harness = createHarness();
    if (activeTurn) {
      harness.translate(sdkMessage(loadFixture("agent-start.json")));
    }

    expect(harness.translate(sdkMessage(event))).toEqual([]);
  });

  it("keeps turn_start as internal noise while agent_start owns the bb turn", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      type: "turn_start",
    } as AgentSessionEvent);

    expect(events).toEqual([]);
  });

  it("agent_start opens exactly one bb turn", () => {
    const harness = createHarness();
    const events = harness.translate(loadFixture("agent-start.json"));
    expect(events).toEqual([expect.objectContaining({ threadId: "", type: "turn/started" })]);
    expect(harness.openTurnId()).toMatch(TURN_ID_PATTERN);
    expect(harness.translate(loadFixture("agent-start.json"))).toEqual([]);
  });

  it("agent_end emits agentMessage + turn/completed", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      ...loadFixture("agent-end-with-message.json"),
      providerCheckpointId: "pi-entry-42",
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          text: "I've updated the configuration file to use the new database connection string. The change affects `/src/config/database.ts` and should resolve the timeout issues you were experiencing.",
          type: "agentMessage",
        }),
        type: "item/completed",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        providerCheckpointId: "pi-entry-42",
        scope: turnScope(turnId),
        status: "completed",
        type: "turn/completed",
      }),
    );
    expect(events.some((event) => event.type === "provider/error")).toBe(false);
  });

  it("completes each assistant message at its own message_end, once", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const assistant = (text: string) => {
      const message = {
        content: [{ text, type: "text" }],
        role: "assistant",
        stopReason: "stop",
      };
      const events = [
        ...harness.translate({ message, type: "message_start" }),
        ...harness.translate({
          assistantMessageEvent: {
            contentIndex: 0,
            delta: text,
            type: "text_delta",
          },
          message,
          type: "message_update",
        }),
        ...harness.translate({ message, type: "message_end" }),
      ];
      return { events, message };
    };

    const first = assistant("Checking the workspace.");
    expect(completedMessages(first.events)).toEqual([
      expect.objectContaining({
        id: agentMessageDeltaId(first.events),
        text: "Checking the workspace.",
      }),
    ]);

    harness.translate(createPiBashStartEvent({ command: "pwd", toolCallId: "tool-1" }));
    harness.translate(loadFixture("tool-execution-end-bash.json"));
    const last = assistant("The workspace is ready.");
    const end = harness.translate({
      messages: [first.message, last.message],
      type: "agent_end",
    });

    expect(completedMessages(last.events)).toEqual([
      expect.objectContaining({
        id: agentMessageDeltaId(last.events),
        text: "The workspace is ready.",
      }),
    ]);
    expect(agentMessageDeltaId(last.events)).not.toBe(agentMessageDeltaId(first.events));
    expect(completedMessages(end)).toEqual([]);
    expect(end).toContainEqual(
      expect.objectContaining({ status: "completed", type: "turn/completed" }),
    );
  });

  it.each([
    {
      failureContent: [
        { thinking: "Planning the report.", type: "thinking" },
        { text: "Full report text.", type: "text" },
      ],
      name: "the stream ends with an error",
    },
    {
      failureContent: [{ text: "", type: "text" }],
      name: "the stream throws before message_end",
    },
  ])(
    "keeps a failed message when a retried message answers a queued steer after $name",
    ({ failureContent }) => {
      const harness = createHarness();
      const events: ThreadEvent[] = [];
      const send = (event: unknown) => {
        events.push(...harness.translate(event));
      };
      const update = (assistantMessageEvent: Record<string, unknown>) => {
        send({ assistantMessageEvent, type: "message_update" });
      };
      const failure = {
        content: failureContent,
        errorMessage: "terminated",
        role: "assistant",
        stopReason: "error",
      };
      const steer = {
        content: [{ text: "Reply with one sentence.", type: "text" }],
        role: "user",
      };
      const reply = {
        content: [
          { thinking: "Reading the steer.", type: "thinking" },
          { text: "Steer received.", type: "text" },
        ],
        role: "assistant",
        stopReason: "stop",
      };

      send(loadFixture("agent-start.json"));
      send({
        message: { content: [], role: "assistant" },
        type: "message_start",
      });
      update({
        contentIndex: 0,
        delta: "Planning the report.",
        type: "thinking_delta",
      });
      update({
        contentIndex: 1,
        delta: "Full report text.",
        type: "text_delta",
      });
      if (failureContent.length === 1) {
        send({ message: failure, type: "message_start" });
      }
      send({ message: failure, type: "message_end" });
      send({ messages: [failure], type: "agent_end", willRetry: true });
      send(loadFixture("agent-start.json"));
      send({ message: steer, type: "message_start" });
      send({ message: steer, type: "message_end" });
      send({ message: reply, type: "message_start" });
      update({
        contentIndex: 0,
        delta: "Reading the steer.",
        type: "thinking_delta",
      });
      update({
        content: "Reading the steer.",
        contentIndex: 0,
        type: "thinking_end",
      });
      update({ contentIndex: 1, delta: "Steer received.", type: "text_delta" });
      send({ message: reply, type: "message_end" });
      send({ messages: [steer, reply], type: "agent_end" });

      const completed = events.flatMap((event) =>
        event.type === "item/completed" ? [event.item] : [],
      );
      expect(completed).toEqual([
        expect.objectContaining({
          content: ["Planning the report."],
          type: "reasoning",
        }),
        expect.objectContaining({
          text: "Full report text.",
          type: "agentMessage",
        }),
        expect.objectContaining({
          content: ["Reading the steer."],
          type: "reasoning",
        }),
        expect.objectContaining({
          text: "Steer received.",
          type: "agentMessage",
        }),
      ]);
      expect(new Set(completed.map((item) => item.id)).size).toBe(4);
    },
  );

  it("completes extension-triggered turns when agent_end includes string custom content", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      messages: [
        {
          content: "Process completed successfully",
          customType: "pi-processes",
          display: true,
          role: "custom",
          timestamp: 1_777_995_780_000,
        },
        {
          api: "anthropic-messages",
          content: [{ text: "The process finished.", type: "text" }],
          model: "claude-haiku-4-5",
          provider: "anthropic",
          role: "assistant",
          stopReason: "stop",
          timestamp: 1_777_995_781_000,
          usage: {
            cacheRead: 0,
            cacheWrite: 0,
            cost: {
              cacheRead: 0,
              cacheWrite: 0,
              input: 0,
              output: 0,
              total: 0,
            },
            input: 10,
            output: 5,
            totalTokens: 15,
          },
        },
      ],
      type: "agent_end",
      willRetry: false,
    } satisfies AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        scope: turnScope(turnId),
        status: "completed",
        type: "turn/completed",
      }),
    );
    expect(events.some((event) => event.type === "provider/unhandled")).toBe(false);
  });

  it("records a displayed Pi custom message as the input of the turn it triggered", () => {
    const harness = createHarness();
    harness.translate(sdkMessage(loadFixture("agent-start.json")));
    const turnId = harness.openTurnId();
    const message = createPiCustomMessage({
      content:
        '<process_event kind="success" process_id="proc_551c">Process completed successfully</process_event>',
    });

    const startEvents = harness.translate(sdkMessage({ message, type: "message_start" }));
    const endEvents = harness.translate(sdkMessage({ message, type: "message_end" }));

    expect(startEvents).toEqual([
      {
        item: {
          content: [
            {
              text: '<process_event kind="success" process_id="proc_551c">Process completed successfully</process_event>',
              type: "text",
            },
          ],
          id: expect.stringMatching(ITEM_ID_PATTERN),
          type: "userMessage",
        },
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "item/completed",
      },
    ]);
    expect(endEvents).toEqual([]);
    expect(harness.openTurnId()).toBe(turnId);
  });

  it("joins the text blocks of an array-content Pi custom message", () => {
    const harness = createHarness();
    harness.translate(sdkMessage(loadFixture("agent-start.json")));

    const events = harness.translate(
      sdkMessage({
        message: createPiCustomMessage({
          content: [
            { text: "first", type: "text" },
            { data: "AAAA", mimeType: "image/png", type: "image" },
            { text: "second", type: "text" },
          ],
        }),
        type: "message_start",
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({
          content: [{ text: "first\nsecond", type: "text" }],
          type: "userMessage",
        }),
        type: "item/completed",
      }),
    ]);
  });

  it("drops hidden and idle Pi custom messages without surfacing them as unhandled", () => {
    const harness = createHarness();

    const idleMessage = createPiCustomMessage({ content: "idle context note" });
    expect(harness.translate(sdkMessage({ message: idleMessage, type: "message_start" }))).toEqual(
      [],
    );
    expect(harness.translate(sdkMessage({ message: idleMessage, type: "message_end" }))).toEqual(
      [],
    );
    expect(harness.openTurnId()).toBe("");

    harness.translate(sdkMessage(loadFixture("agent-start.json")));
    const hiddenMessage = createPiCustomMessage({
      content: "hidden",
      display: false,
    });
    expect(
      harness.translate(sdkMessage({ message: hiddenMessage, type: "message_start" })),
    ).toEqual([]);
    expect(harness.translate(sdkMessage({ message: hiddenMessage, type: "message_end" }))).toEqual(
      [],
    );
  });

  it("agent_end preserves the checkpoint when Pi assistant stop errors fail the turn", () => {
    const harness = createHarness();
    const quotaMessage =
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going."},"request_id":"req_011CajgGfxCAhmznZJw7t6Br"}';

    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      ...createPiAgentErrorEvent(quotaMessage, false),
      providerCheckpointId: "pi-failed-entry",
    });

    expect(events).toEqual([
      {
        detail: quotaMessage,
        errorInfo: {
          category: "bad-request",
          httpStatusCode: 400,
          providerCode: null,
        },
        message: "Provider error",
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "provider/error",
      },
      {
        error: { message: quotaMessage },
        providerCheckpointId: "pi-failed-entry",
        providerThreadId: "",
        scope: turnScope(turnId),
        status: "failed",
        threadId: "",
        type: "turn/completed",
      },
    ]);
    expect(events.some((event) => event.type === "item/completed")).toBe(false);
  });

  it("keeps the Pi turn active while the SDK retries an assistant error", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const retryEvents = harness.translate(
      createPiAgentErrorEvent("temporary provider failure", true),
    );
    const completedEvents = harness.translate(loadFixture("agent-end-with-message.json"));

    expect(retryEvents).toEqual([
      expect.objectContaining({
        detail: "temporary provider failure",
        type: "provider/error",
        willRetry: true,
      }),
    ]);
    expect(retryEvents.some((event) => event.type === "turn/completed")).toBe(false);
    expect(completedEvents).toContainEqual(
      expect.objectContaining({
        scope: turnScope(turnId),
        status: "completed",
        type: "turn/completed",
      }),
    );
  });

  it("compaction_start emits a compaction item in the open turn", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      reason: "threshold",
      type: "compaction_start",
    } satisfies AgentSessionEvent);

    expect(events).toEqual([
      expect.objectContaining({
        item: {
          id: expect.stringMatching(ITEM_ID_PATTERN),
          type: "contextCompaction",
        },
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "item/started",
      }),
    ]);
  });

  it("compaction_end emits thread/compacted", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();
    harness.translate({
      reason: "threshold",
      type: "compaction_start",
    } satisfies AgentSessionEvent);

    const events = harness.translate({
      aborted: false,
      reason: "threshold",
      result: undefined,
      type: "compaction_end",
      willRetry: false,
    } satisfies AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "thread/compacted",
      }),
    );
  });

  it.each([
    {
      detail: "Automatic compaction overflowed",
      end: { aborted: false, errorMessage: "Automatic compaction overflowed" },
      label: "failed",
    },
    {
      detail: "Automatic context compaction was interrupted",
      end: { aborted: true },
      label: "aborted",
    },
  ])("terminates a $label automatic compaction", ({ end, detail }) => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();
    harness.translate({
      reason: "threshold",
      type: "compaction_start",
    } satisfies AgentSessionEvent);

    const events = harness.translate({
      reason: "threshold",
      result: undefined,
      type: "compaction_end",
      willRetry: false,
      ...end,
    } satisfies AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        detail,
        scope: turnScope(turnId),
        type: "provider/error",
      }),
    );
    expect(events.some((event) => event.type === "thread/compacted")).toBe(false);
  });
  it("manual compaction owns a complete maintenance turn", () => {
    const { completed, started, turnId } = translateManualCompaction({
      aborted: false,
    });

    expect(started.map((event) => event.type)).toEqual(["turn/started", "item/started"]);
    expect(completed).toEqual([
      expect.objectContaining({
        scope: turnScope(turnId),
        type: "thread/compacted",
      }),
      expect.objectContaining({
        scope: turnScope(turnId),
        status: "completed",
        type: "turn/completed",
      }),
    ]);
  });

  it.each([
    "Compaction failed: Nothing to compact (session too small)",
    "Compaction failed: Already compacted",
  ])("manual compaction refusal %j completes the turn as a no-op", (errorMessage) => {
    const { completed, turnId } = translateManualCompaction({
      aborted: false,
      errorMessage,
    });

    expect(completed).toEqual([
      expect.objectContaining({
        category: "compaction-skipped",
        details: errorMessage,
        scope: turnScope(turnId),
        summary: "Context compaction skipped",
        type: "provider/warning",
      }),
      expect.objectContaining({
        scope: turnScope(turnId),
        status: "completed",
        type: "turn/completed",
      }),
    ]);
    expect(completed.some((event) => event.type === "thread/compacted")).toBe(false);
  });

  it.each([
    {
      args: {
        aborted: false,
        errorMessage: "Compaction failed: Summarization failed: 500",
      },
      expected: {
        error: {
          message: "Compaction failed: Summarization failed: 500",
        },
        status: "failed",
      },
      label: "failed",
    },
    {
      args: { aborted: true },
      expected: { status: "interrupted" },
      label: "aborted",
    },
  ])("$label manual compaction does not report success", ({ args, expected }) => {
    const { completed, turnId } = translateManualCompaction(args);
    expect(completed).toEqual([
      expect.objectContaining({
        scope: turnScope(turnId),
        type: "turn/completed",
        ...expected,
      }),
    ]);
  });

  it("compaction_end without a known turn is unhandled", () => {
    const harness = createHarness();
    const events = harness.translate({
      aborted: false,
      reason: "threshold",
      result: undefined,
      type: "compaction_end",
      willRetry: false,
    } satisfies AgentSessionEvent);

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawEvent: expect.objectContaining({ method: "sdk/message" }),
        rawType: "sdk/compaction_end",
        scope: threadScope(),
        type: "provider/unhandled",
      }),
    ]);
  });

  it("compaction_start reuses the last completed turn id without opening a new turn", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();
    harness.translate(loadFixture("agent-end-with-message.json"));

    const events = harness.translate({
      reason: "threshold",
      type: "compaction_start",
    } satisfies AgentSessionEvent);

    expect(events).toEqual([
      {
        item: {
          id: expect.stringMatching(ITEM_ID_PATTERN),
          type: "contextCompaction",
        },
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "item/started",
      },
    ]);
    expect(harness.openTurnId()).toBe("");
  });

  it("reuses the streamed assistant item id when the turn ends", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const deltaEvents = harness.translate(createTextDeltaEvent());
    const deltaItemId = agentMessageDeltaId(deltaEvents);
    const completedEvents = harness.translate(loadFixture("agent-end-with-message.json"));

    expect(deltaItemId).toMatch(ITEM_ID_PATTERN);
    expect(deltaEvents.map((event) => event.type)).toEqual([
      "item/started",
      "item/agentMessage/delta",
    ]);
    expect(completedEvents).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          id: deltaItemId,
          type: "agentMessage",
        }),
        type: "item/completed",
      }),
    );
  });

  it("assigns a new assistant id after a tool call interrupts streaming", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const preDelta = harness.translate(createTextDeltaEvent());
    const preItemId = agentMessageDeltaId(preDelta);

    harness.translate({
      args: { command: "ls" },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    });

    const postDelta = harness.translate(createTextDeltaEvent());
    const postItemId = agentMessageDeltaId(postDelta);

    const endEvents = harness.translate(loadFixture("agent-end-with-message.json"));
    const completed = endEvents.find(
      (event) => event.type === "item/completed" && event.item.type === "agentMessage",
    );

    expect(preItemId).toMatch(ITEM_ID_PATTERN);
    expect(postItemId).toMatch(ITEM_ID_PATTERN);
    expect(preItemId).not.toBe(postItemId);
    expect(completed).toBeDefined();
    if (completed?.type === "item/completed" && completed.item.type === "agentMessage") {
      expect(completed.item.id).toBe(postItemId);
    }
  });

  it("streams and finalizes Pi thinking with a stable reasoning id", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const deltaEvents = harness.translate({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: "Thinking through the edit.",
        type: "thinking_delta",
      },
      type: "message_update",
    } as AgentSessionEvent);
    const reasoningDelta = deltaEvents.find(
      (event): event is Extract<ThreadEvent, { type: "item/reasoning/textDelta" }> =>
        event.type === "item/reasoning/textDelta",
    );

    const completedEvents = harness.translate({
      assistantMessageEvent: {
        content: "Thinking through the edit.",
        contentIndex: 0,
        type: "thinking_end",
      },
      type: "message_update",
    } as AgentSessionEvent);

    expect(reasoningDelta?.itemId).toMatch(ITEM_ID_PATTERN);
    expect(completedEvents).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          content: ["Thinking through the edit."],
          id: reasoningDelta?.itemId,
          type: "reasoning",
        }),
        type: "item/completed",
      }),
    );
  });

  it("surfaces Pi thinking without contentIndex as provider/unhandled", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      assistantMessageEvent: {
        delta: "Thinking without a scope.",
        type: "thinking_delta",
      },
      type: "message_update",
    } as AgentSessionEvent);

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawType: "sdk/message_update:thinking_delta",
        scope: turnScope(turnId),
        type: "provider/unhandled",
      }),
    ]);
  });

  it("tool_execution_start emits item/started with an assembler-minted id", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate(loadFixture("tool-execution-start-bash.json"));

    expect(events).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({
          id: expect.stringMatching(ITEM_ID_PATTERN),
          status: "pending",
          type: "commandExecution",
        }),
        type: "item/started",
      }),
    ]);
    const startedId = events[0]?.type === "item/started" ? events[0].item.id : "";
    expect(harness.assembler.getProviderItemId(THREAD_ID, startedId)).toBe(
      "tc_01a2b3c4d5e6f7g8h9i0j1k2",
    );
  });

  it("keeps the call's own cwd over the session's", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const events = harness.translate(loadFixture("tool-execution-start-bash.json"), {
      cwd: "/work/tree",
      threadId: THREAD_ID,
    });
    expect(events[0]).toMatchObject({
      item: { cwd: "/Users/developer/project", type: "commandExecution" },
      type: "item/started",
    });
  });

  it("never fabricates a command item without a cwd, on start or on a close without start", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const started = harness.translate(
      sdkMessage({
        args: { command: "ls" },
        toolCallId: "tool-bash-nocwd",
        toolName: "bash",
        type: "tool_execution_start",
      }),
    );
    expect(started[0]).toMatchObject({
      item: { type: "toolCall" },
      type: "item/started",
    });
    const closed = harness.translate(
      sdkMessage({
        isError: false,
        result: { content: [{ text: "done", type: "text" }] },
        toolCallId: "tool-bash-unseen",
        toolName: "bash",
        type: "tool_execution_end",
      }),
    );
    expect(
      closed.some((event) => event.type === "item/started" || event.type === "item/completed"),
    ).toBe(true);
    expect(JSON.stringify(closed)).not.toContain('"cwd":""');
    expect(
      closed.every((event) => !("item" in event) || event.item.type !== "commandExecution"),
    ).toBe(true);
  });

  it("maps parent_tool_use_id on nested sdk/message events to the parent's minted id", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: {
          args: { command: "ls", cwd: "/repo" },
          toolCallId: "tool-bash-1",
          toolName: "bash",
          type: "tool_execution_start",
        },
        parent_tool_use_id: "agent-parent-1",
        threadId: "pi-thread-1",
      },
    });

    const started = events.find(
      (event) => event.type === "item/started" && event.item.type === "commandExecution",
    );
    if (started?.type !== "item/started") {
      throw new Error("expected a commandExecution item/started");
    }
    expect(started.item.parentToolCallId).toBeDefined();
    expect(started.item.parentToolCallId).not.toBe("agent-parent-1");
    const parentEvents = harness.translate({
      args: {},
      toolCallId: "agent-parent-1",
      toolName: "spawn_agent",
      type: "tool_execution_start",
    } as AgentSessionEvent);
    expect(parentEvents).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          id: started.item.parentToolCallId,
        }),
        type: "item/started",
      }),
    );
  });

  it("falls back to a generic tool call when bash args are malformed", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: { command: 42 },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          status: "pending",
          tool: "bash",
          type: "toolCall",
        }),
        type: "item/started",
      }),
    );
  });

  it("surfaces malformed handled sdk envelopes as provider/unhandled", () => {
    const harness = createHarness();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: { type: "agent_end" },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawEvent: expect.objectContaining({ method: "sdk/message" }),
        rawType: "sdk/agent_end",
        scope: threadScope(),
        type: "provider/unhandled",
      }),
    ]);
  });

  it("drops agent_settled instead of surfacing it in the transcript", () => {
    const harness = createHarness();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: { type: "agent_settled" },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([]);
  });

  it("scopes unknown sdk envelopes to the active turn", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: { type: "future_event", value: true },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawEvent: expect.objectContaining({ method: "sdk/message" }),
        scope: turnScope(turnId),
        type: "provider/unhandled",
      }),
    ]);
  });

  it("keeps late unknown sdk envelopes thread scoped", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    harness.translate(loadFixture("agent-end-with-message.json"));

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: { type: "future_event", value: true },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawEvent: expect.objectContaining({ method: "sdk/message" }),
        scope: threadScope(),
        type: "provider/unhandled",
      }),
    ]);
  });

  it("tool_execution_start with edit args emits fileChange with diff", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: {
        newText: "const enabled = true;\n",
        oldText: "const enabled = false;\n",
        path: "src/app.ts",
      },
      toolCallId: "tool-edit-1",
      toolName: "edit",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          changes: [
            expect.objectContaining({
              diff: expect.stringContaining("const enabled = true;"),
              path: "src/app.ts",
            }),
          ],
          status: "pending",
          type: "fileChange",
        }),
        type: "item/started",
      }),
    );
  });

  it("tool_execution_start with edit batch args marks the change as an update", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: {
        edits: [
          { newText: "after", oldText: "before" },
          { newText: "second after", oldText: "second before" },
        ],
        path: "src/app.ts",
      },
      toolCallId: "tool-edit-batch",
      toolName: "edit",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const started = events.find(
      (event): event is Extract<ThreadEvent, { type: "item/started" }> =>
        event.type === "item/started",
    );
    expect(started?.item).toMatchObject({
      status: "pending",
      type: "fileChange",
    });
    if (!started || started.item.type !== "fileChange") {
      return;
    }
    expect(started.item.changes[0]).toMatchObject({
      kind: "update",
      path: "src/app.ts",
    });
    expect(started.item.changes).toHaveLength(2);
    expect(started.item.changes[0]?.diff).toContain("+after");
    expect(started.item.changes[0]?.diff).toContain("-before");
    expect(started.item.changes[1]?.diff).toContain("+second after");
    expect(started.item.changes[1]?.diff).toContain("-second before");
  });

  it("falls back to an update without a diff for unrecognized edit batches", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: {
        edits: [{ old: "before", replacement: "after" }],
        path: "src/app.ts",
      },
      toolCallId: "tool-edit-unknown-batch",
      toolName: "edit",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const started = events.find(
      (event): event is Extract<ThreadEvent, { type: "item/started" }> =>
        event.type === "item/started",
    );
    expect(started?.item).toMatchObject({
      changes: [{ kind: "update", path: "src/app.ts" }],
      status: "pending",
      type: "fileChange",
    });
    if (!started || started.item.type !== "fileChange") {
      return;
    }
    expect(started.item.changes[0]?.diff).toBeUndefined();
  });

  it("tool_execution_start with content-only write args marks the change as an add", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: { content: "console.log('updated');\n", path: "src/app.ts" },
      toolCallId: "tool-write-1",
      toolName: "write",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const started = events.find(
      (event): event is Extract<ThreadEvent, { type: "item/started" }> =>
        event.type === "item/started",
    );
    expect(started?.item).toMatchObject({
      changes: [{ kind: "add", path: "src/app.ts" }],
      status: "pending",
      type: "fileChange",
    });
    if (!started || started.item.type !== "fileChange") {
      return;
    }
    expect(started.item.changes[0]?.diff).toContain("+++ b/src/app.ts");
  });

  it("tool_execution_start with read args preserves structured tool arguments", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      args: { limit: 20, offset: 1, path: "src/app.ts" },
      toolCallId: "tool-read-1",
      toolName: "read",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          arguments: expect.objectContaining({
            limit: 20,
            offset: 1,
            path: "src/app.ts",
          }),
          status: "pending",
          tool: "read",
          type: "toolCall",
        }),
        type: "item/started",
      }),
    );
  });

  it("tool_execution_end emits item/completed under the started item's id", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const started = harness.translate(loadFixture("tool-execution-start-bash.json"));
    const startedId = started[0]?.type === "item/started" ? started[0].item.id : "";

    const events = harness.translate(loadFixture("tool-execution-end-bash.json"));

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          id: startedId,
          status: "completed",
          type: "commandExecution",
        }),
        type: "item/completed",
      }),
    );
  });

  it("tool_execution_end marks bash failures", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    harness.translate({
      args: { command: "npm test", cwd: "/repo" },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const events = harness.translate({
      isError: true,
      result: "tests failed",
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_end",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          aggregatedOutput: "tests failed",
          command: "npm test",
          cwd: "/repo",
          exitCode: 1,
          status: "failed",
          type: "commandExecution",
        }),
        type: "item/completed",
      }),
    );
  });

  it("recovers non-bash tool results from the started item", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    harness.translate({
      args: { limit: 20, offset: 1, path: "src/app.ts" },
      toolCallId: "tool-read-1",
      toolName: "read",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const events = harness.translate({
      isError: false,
      result: "file contents",
      toolCallId: "tool-read-1",
      toolName: "read",
      type: "tool_execution_end",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          arguments: expect.objectContaining({
            limit: 20,
            offset: 1,
            path: "src/app.ts",
          }),
          result: "file contents",
          status: "completed",
          tool: "read",
          type: "toolCall",
        }),
        type: "item/completed",
      }),
    );
  });

  it("maps bash tool execution updates to command output deltas", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const started = harness.translate({
      args: { command: "printf 'FIRST\\nSECOND\\n'", cwd: "/repo" },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    } as AgentSessionEvent);
    const startedId = started[0]?.type === "item/started" ? started[0].item.id : "";

    const firstEvents = harness.translate(
      createPiBashUpdateEvent({
        text: "FIRST\n",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    expect(firstEvents).toContainEqual(
      expect.objectContaining({
        delta: "FIRST\n",
        itemId: startedId,
        type: "item/commandExecution/outputDelta",
      }),
    );

    const secondEvents = harness.translate(
      createPiBashUpdateEvent({
        text: "FIRST\nSECOND\n",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    expect(secondEvents).toContainEqual(
      expect.objectContaining({
        delta: "SECOND\n",
        itemId: startedId,
        type: "item/commandExecution/outputDelta",
      }),
    );
  });

  it("emits the full bash delta when Pi resets cumulative output", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    harness.translate(
      createPiBashStartEvent({
        command: "printf 'FIRST\\nSECOND\\n'",
        toolCallId: "tool-bash-1",
      }),
    );

    harness.translate(
      createPiBashUpdateEvent({
        text: "FIRST\nSECOND\n",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    const resetEvents = harness.translate(
      createPiBashUpdateEvent({
        text: "RESET\n",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    expect(resetEvents).toContainEqual(
      expect.objectContaining({
        delta: "RESET\n",
        reset: true,
        type: "item/commandExecution/outputDelta",
      }),
    );
  });

  it("clears bash output snapshots when a turn completes", () => {
    const harness = createHarness();

    harness.translate(loadFixture("agent-start.json"));
    harness.translate(
      createPiBashStartEvent({
        command: "printf 'FIRST\\n'",
        toolCallId: "tool-bash-1",
      }),
    );
    harness.translate(
      createPiBashUpdateEvent({
        text: "FIRST\n",
        threadId: THREAD_ID,
        toolCallId: "tool-bash-1",
      }),
    );

    harness.translate(loadFixture("agent-end-with-message.json"));

    harness.translate(loadFixture("agent-start.json"));
    harness.translate(
      createPiBashStartEvent({
        command: "printf 'FIRST\\nSECOND\\n'",
        toolCallId: "tool-bash-1",
      }),
    );
    const events = harness.translate(
      createPiBashUpdateEvent({
        text: "FIRST\nSECOND\n",
        threadId: THREAD_ID,
        toolCallId: "tool-bash-1",
      }),
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        delta: "FIRST\nSECOND\n",
        type: "item/commandExecution/outputDelta",
      }),
    );
  });

  it("skips empty bash updates with no content", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate(
      createPiBashUpdateEvent({
        text: "",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    expect(events).toEqual([]);
  });

  it("skips Pi bash update placeholders", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate(
      createPiBashUpdateEvent({
        text: "(no output)",
        threadId: "pi-thread-1",
        toolCallId: "tool-bash-1",
      }),
    );

    expect(events).toEqual([]);
  });

  it("keeps non-bash tool execution updates as shared tool progress", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: {
          partialResult: {
            content: [{ text: "partial output", type: "text" }],
          },
          toolCallId: "tool-read-1",
          toolName: "read",
          type: "tool_execution_update",
        },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        message: "partial output",
        type: "item/toolCall/progress",
      }),
    );
  });

  it("falls back to legacy non-bash progress text when partial output is empty", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: {
          partialResult: { content: [] },
          toolCallId: "tool-read-1",
          toolName: "read",
          type: "tool_execution_update",
        },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        message: "read progress update",
        type: "item/toolCall/progress",
      }),
    );
  });

  it("strips Pi no-output placeholders from bash completions", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    harness.translate({
      args: { command: "true", cwd: "/repo" },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    } as AgentSessionEvent);

    const events = harness.translate({
      isError: false,
      result: { content: [{ text: "(no output)", type: "text" }] },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_end",
    } as AgentSessionEvent);

    const completedEvent = events.find(
      (event): event is Extract<ThreadEvent, { type: "item/completed" }> =>
        event.type === "item/completed",
    );

    expect(completedEvent?.item).toMatchObject({
      command: "true",
      cwd: "/repo",
      exitCode: 0,
      status: "completed",
      type: "commandExecution",
    });
    if (completedEvent?.item.type !== "commandExecution") {
      throw new Error("Expected commandExecution completion");
    }
    expect(completedEvent.item.aggregatedOutput).toBeUndefined();
  });

  it("surfaces tool events without an active turn as provider/unhandled", () => {
    const harness = createHarness();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: {
          args: { command: "npm test" },
          toolCallId: "tool-bash-1",
          toolName: "bash",
          type: "tool_execution_start",
        },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        providerId: "pi-subagents",
        rawEvent: expect.objectContaining({ method: "sdk/message" }),
        rawType: "sdk/tool_execution_start",
        scope: threadScope(),
        type: "provider/unhandled",
      }),
    ]);
    expect(harness.openTurnId()).toBe("");
  });

  it("omits noTurnFallback on tool_execution_update deltas while keeping it on tool_execution_start", () => {
    const translator = createPiDeltaTranslator({
      resolveModelContextWindow: builtinCatalogResolver,
    });
    const context = { threadId: THREAD_ID };

    const startDeltas = translator.translate(
      {
        args: { command: "echo hi" },
        toolCallId: "tool-bash-1",
        toolName: "bash",
        type: "tool_execution_start",
      },
      context,
    );
    expect(startDeltas).toEqual([
      expect.objectContaining({
        kind: "item.open",
        noTurnFallback: expect.objectContaining({
          rawType: "sdk/tool_execution_start",
        }),
      }),
    ]);

    const bashUpdateDeltas = translator.translate(
      {
        partialResult: {
          content: [{ text: "hi\n", type: "text" }],
        },
        toolCallId: "tool-bash-1",
        toolName: "bash",
        type: "tool_execution_update",
      },
      context,
    );
    expect(bashUpdateDeltas).toEqual([
      {
        key: { providerItemId: "tool-bash-1" },
        kind: "command.outputSnapshot",
        text: "hi\n",
      },
    ]);

    const readUpdateDeltas = translator.translate(
      {
        partialResult: {
          content: [{ text: "partial output", type: "text" }],
        },
        toolCallId: "tool-read-1",
        toolName: "read",
        type: "tool_execution_update",
      },
      context,
    );
    expect(readUpdateDeltas).toEqual([
      {
        key: { providerItemId: "tool-read-1" },
        kind: "item.progress",
        message: "partial output",
      },
    ]);
  });

  it("ignores auto retry notifications for now", () => {
    const harness = createHarness();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        message: {
          attempt: 1,
          delayMs: 2000,
          maxAttempts: 2,
          type: "auto_retry_start",
        },
        threadId: "pi-thread-1",
      },
    });

    expect(events).toEqual([]);
  });

  it.each([
    [{}, {}],
    [{ cacheRead: 0 }, { cacheReadInputTokens: 0 }],
    [{ cacheWrite: 0 }, { cacheWriteInputTokens: 0 }],
    [{ cacheRead: 31 }, { cacheReadInputTokens: 31 }],
    [{ cacheWrite: 9 }, { cacheWriteInputTokens: 9 }],
  ])("preserves independently omitted Pi cache counts %j", (counts, expected) => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const events = harness.translate({
      messages: [
        {
          content: [],
          role: "assistant",
          usage: { input: 80, output: 20, ...counts },
        },
      ],
      type: "agent_end",
    });
    const event = events.find(
      (candidateEvent) => candidateEvent.type === "thread/tokenUsage/updated",
    );
    expect(event).toBeDefined();
    expect(event?.tokenUsage.last).toMatchObject(expected);
    expect(
      Object.keys(event?.tokenUsage.last ?? {})
        .filter((key) => key === "cacheReadInputTokens" || key === "cacheWriteInputTokens")
        .toSorted(),
    ).toEqual(Object.keys(expected).toSorted());
  });

  it("reports the prompt cache TTL of the latest cache write across turns", () => {
    const harness = createHarness();
    const turns: [Record<string, unknown>, number | undefined][] = [
      [{ cacheWrite: 9 }, undefined],
      [{ cacheWrite: 9, cacheWrite1h: 9 }, 3_600_000],
      [{ cacheWrite: 0, cacheWrite1h: 0 }, 3_600_000],
      [{ cacheWrite: 9, cacheWrite1h: 0 }, 300_000],
      [{ cacheWrite: 9, cacheWrite1h: "invalid" }, 300_000],
    ];

    const reported = turns.map(([cache]) => {
      harness.translate(loadFixture("agent-start.json"));
      const event = harness
        .translate({
          messages: [
            {
              content: [],
              role: "assistant",
              usage: { input: 80, output: 20, ...cache },
            },
          ],
          type: "agent_end",
        })
        .find((candidateEvent) => candidateEvent.type === "thread/tokenUsage/updated");
      expect(event?.tokenUsage.last.inputTokens).toBe(80);
      return event?.tokenUsage.promptCacheTtlMs;
    });

    expect(reported).toEqual(turns.map(([, ttl]) => ttl));
  });

  it.each(["cacheRead", "cacheWrite"])(
    "invalid %s cannot discard Pi completion or valid usage",
    (field) => {
      for (const invalid of [-1, null, "invalid", Infinity, Number.NaN]) {
        const harness = createHarness();
        harness.translate(loadFixture("agent-start.json"));
        const events = harness.translate({
          messages: [
            {
              content: [{ text: "Finished", type: "text" }],
              role: "assistant",
              usage: {
                cacheRead: 31,
                cacheWrite: 9,
                input: 80,
                output: 20,
                [field]: invalid,
              },
            },
          ],
          providerCheckpointId: "checkpoint-cache",
          type: "agent_end",
        });
        expect(events).toContainEqual(
          expect.objectContaining({
            item: expect.objectContaining({ text: "Finished" }),
            type: "item/completed",
          }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            providerCheckpointId: "checkpoint-cache",
            type: "turn/completed",
          }),
        );
        expect(harness.openTurnId()).toBe("");
        const event = events.find(
          (candidateEvent) => candidateEvent.type === "thread/tokenUsage/updated",
        );
        const validCounts =
          field === "cacheRead" ? { cacheWriteInputTokens: 9 } : { cacheReadInputTokens: 31 };
        expect(event?.tokenUsage.last).toEqual({
          cachedInputTokens: field === "cacheRead" ? 9 : 31,
          inputTokens: 80,
          outputTokens: 20,
          reasoningOutputTokens: 0,
          totalTokens: field === "cacheRead" ? 109 : 131,
          ...validCounts,
        });
      }
    },
  );

  it("invalid cache counts in earlier messages cannot discard Pi error settlement", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const events = harness.translate({
      messages: [
        { content: [], role: "assistant", usage: { cacheRead: -1 } },
        {
          content: [],
          errorMessage: "Provider failed",
          role: "assistant",
          stopReason: "error",
          usage: { cacheWrite: -1 },
        },
      ],
      type: "agent_end",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        detail: "Provider failed",
        type: "provider/error",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ status: "failed", type: "turn/completed" }),
    );
    expect(harness.openTurnId()).toBe("");
  });

  it("accumulates Pi token usage across turns", () => {
    const harness = createHarness({
      resolveModelContextWindow: () => 123_456,
    });

    harness.translate(loadFixture("agent-start.json"));
    const firstTurnEvents = harness.translate(loadFixture("agent-end-with-message.json"));

    harness.translate(loadFixture("agent-start.json"));
    const secondTurnEvents = harness.translate(loadFixture("agent-end-with-message.json"));

    const firstTokenUsage = firstTurnEvents.find(
      (event): event is Extract<ThreadEvent, { type: "thread/tokenUsage/updated" }> =>
        event.type === "thread/tokenUsage/updated",
    );
    const secondTokenUsage = secondTurnEvents.find(
      (event): event is Extract<ThreadEvent, { type: "thread/tokenUsage/updated" }> =>
        event.type === "thread/tokenUsage/updated",
    );

    expect(firstTokenUsage?.tokenUsage.last).toMatchObject({
      cacheReadInputTokens: 3100,
      cacheWriteInputTokens: 280,
      cachedInputTokens: 3380,
      inputTokens: 4200,
      outputTokens: 156,
      totalTokens: 7736,
    });
    expect(firstTokenUsage?.tokenUsage.modelContextWindow).toBe(123_456);
    expect(secondTokenUsage?.tokenUsage.total).toMatchObject({
      cacheReadInputTokens: 6200,
      cacheWriteInputTokens: 560,
      cachedInputTokens: 6760,
      inputTokens: 8400,
      outputTokens: 312,
      totalTokens: 15_472,
    });
    expect(secondTokenUsage?.tokenUsage.last).toEqual(firstTokenUsage?.tokenUsage.last);
    expect(secondTokenUsage?.tokenUsage.modelContextWindow).toBe(123_456);
  });

  it("maps bridge context-window usage updates into the meter event", () => {
    const harness = createHarness();

    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();
    harness.translate(loadFixture("agent-end-with-message.json"));

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "thread/contextWindowUsage/updated",
      params: {
        contextWindowUsage: {
          estimated: true,
          modelContextWindow: 123_456,
          usedTokens: 54_321,
        },
        threadId: THREAD_ID,
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        contextWindowUsage: {
          estimated: true,
          modelContextWindow: 123_456,
          usedTokens: 54_321,
        },
        providerThreadId: "",
        scope: turnScope(turnId),
        threadId: "",
        type: "thread/contextWindowUsage/updated",
      }),
    );
  });

  it("clears stale tool state when a turn ends without tool results", () => {
    const harness = createHarness();

    harness.translate(loadFixture("agent-start.json"));
    harness.translate({
      args: { command: "npm test", cwd: "/repo" },
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_start",
    } as AgentSessionEvent);
    harness.translate(loadFixture("agent-end-with-message.json"));

    harness.translate(loadFixture("agent-start.json"));
    const events = harness.translate({
      isError: false,
      result: "late output",
      toolCallId: "tool-bash-1",
      toolName: "bash",
      type: "tool_execution_end",
    } as AgentSessionEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          result: "late output",
          tool: "bash",
          type: "toolCall",
        }),
        type: "item/completed",
      }),
    );
  });

  it("prompt-settled settles only a turn owed to accepted input", () => {
    const harness = createHarness();
    const settled = {
      jsonrpc: "2.0",
      method: "pi/prompt/settled",
      params: { status: "completed" as const, threadId: THREAD_ID },
    };

    expect(harness.translate(settled)).toEqual([]);

    harness.assembler.assemble({
      deltas: [
        {
          clientRequestId: "creq_abcdefghjk" as never,
          kind: "input.accepted",
        },
      ],
      threadId: THREAD_ID,
    });
    const events = harness.translate(settled);
    expect(events.map((event) => event.type)).toEqual([
      "turn/started",
      "turn/input/accepted",
      "turn/completed",
    ]);
  });

  it.each(["aborted", "error"])(
    "structured %s without errorMessage cannot complete successfully",
    (stopReason) => {
      const harness = createHarness();
      harness.translate(loadFixture("agent-start.json"));
      const events = harness.translate(
        sdkMessage({
          messages: [
            { content: [], role: "assistant", stopReason },
            { content: [], role: "toolResult" },
          ],
          type: "agent_end",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ status: "failed", type: "turn/completed" }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          detail: expect.any(String),
          type: "provider/error",
        }),
      );
      expect(
        events.some((event) => event.type === "turn/completed" && event.status === "completed"),
      ).toBe(false);
    },
  );

  it("defers finality across native recovery and does not double-count text or usage at settlement", () => {
    const translator = createPiDeltaTranslator({
      resolveModelContextWindow: builtinCatalogResolver,
    });
    const initial = translator.translate(
      sdkMessage({
        deferSettlement: true,
        messages: [
          {
            content: [{ text: "partial", type: "text" }],
            role: "assistant",
            stopReason: "length",
            usage: { input: 2, output: 3 },
          },
        ],
        type: "agent_end",
      }),
    );
    expect(initial.some((delta) => delta.kind === "turn.boundary")).toBe(false);
    expect(initial.filter((delta) => delta.kind === "usage")).toHaveLength(1);
    const settled = translator.translate(
      sdkMessage({
        messages: [
          {
            content: [{ text: "partial", type: "text" }],
            role: "assistant",
            stopReason: "stop",
            usage: { input: 2, output: 3 },
          },
        ],
        providerCheckpointId: "settled-checkpoint",
        settlementOnly: true,
        type: "agent_end",
      }),
    );
    expect(settled).toEqual([
      expect.objectContaining({
        kind: "turn.boundary",
        providerCheckpointId: "settled-checkpoint",
        status: "completed",
      }),
    ]);
  });

  it("reports a failed run that queued work superseded without ending the turn", () => {
    const translator = createPiDeltaTranslator({
      resolveModelContextWindow: builtinCatalogResolver,
    });
    const failedAttempt = translator.translate(
      sdkMessage({
        deferSettlement: true,
        messages: [
          {
            content: [],
            errorMessage: "original prompt failed",
            role: "assistant",
            stopReason: "error",
            usage: { input: 0, output: 0 },
          },
        ],
        type: "agent_end",
      }),
    );
    expect(failedAttempt).toEqual([]);
    expect(
      translator.translate(
        sdkMessage({
          deferSettlement: true,
          messages: [],
          settlementError: "original prompt failed",
          settlementSuperseded: true,
          type: "agent_end",
        }),
      ),
    ).toEqual([
      {
        detail: "original prompt failed",
        errorInfo: {
          category: "unknown",
          httpStatusCode: null,
          providerCode: null,
        },
        kind: "provider.error",
        message: "Provider error",
      },
    ]);
  });

  it("does not repeat a recovery failure that compaction already reported", () => {
    const translator = createPiDeltaTranslator({
      resolveModelContextWindow: builtinCatalogResolver,
    });
    const compaction = translator.translate(
      sdkMessage({
        aborted: false,
        errorMessage: "overflow recovery exhausted",
        reason: "overflow",
        type: "compaction_end",
        willRetry: false,
      }),
    );
    expect(compaction.filter((delta) => delta.kind === "provider.error")).toEqual([
      expect.objectContaining({ detail: "overflow recovery exhausted" }),
    ]);
    expect(
      translator.translate(
        sdkMessage({
          messages: [],
          providerCheckpointId: "settled-checkpoint",
          settlementError: "overflow recovery exhausted",
          settlementErrorReported: true,
          settlementOnly: true,
          type: "agent_end",
        }),
      ),
    ).toEqual([
      {
        error: { message: "overflow recovery exhausted" },
        kind: "turn.boundary",
        providerCheckpointId: "settled-checkpoint",
        status: "failed",
      },
    ]);
  });

  it.each([true, "false", null, 0])(
    "reports explicit or malformed settlement abort %s as failed",
    (aborted) => {
      const translator = createPiDeltaTranslator({
        resolveModelContextWindow: builtinCatalogResolver,
      });
      const deltas = translator.translate(sdkMessage({ aborted, messages: [], type: "agent_end" }));
      expect(deltas).toContainEqual(
        expect.objectContaining({ kind: "turn.boundary", status: "failed" }),
      );
      expect(
        deltas.some((delta) => delta.kind === "turn.boundary" && delta.status === "completed"),
      ).toBe(false);
    },
  );

  it("session error envelopes settle the open turn as failed", () => {
    const harness = createHarness();
    harness.translate(loadFixture("agent-start.json"));
    const turnId = harness.openTurnId();

    const events = harness.translate({
      jsonrpc: "2.0",
      method: "error",
      params: { message: "pi exploded", threadId: THREAD_ID },
    });

    expect(events).toEqual([
      expect.objectContaining({
        detail: "pi exploded",
        message: "Provider error",
        scope: turnScope(turnId),
        type: "provider/error",
      }),
      expect.objectContaining({
        scope: turnScope(turnId),
        status: "failed",
        type: "turn/completed",
      }),
    ]);
  });
});
