import { describe, expect, it } from "vitest";
import { createPiDeltaTranslator } from "./delta-translation.js";

const sdkMessage = function sdkMessage(message: unknown) {
  return {
    jsonrpc: "2.0" as const,
    method: "sdk/message",
    params: { message, parent_tool_use_id: "parent-tool-1", threadId: "pi-thread-1" },
  };
};

const customEntry = function customEntry(overrides: Record<string, unknown> = {}) {
  return {
    customType: "codemode-store",
    data: { nested: [1, "useful raw body"], stored: "retained in Pi" },
    id: "c0de1234",
    parentId: "abcd1234",
    timestamp: "2026-06-29T10:00:00.000Z",
    type: "custom",
    ...overrides,
  };
};

const createTranslator = function createTranslator() {
  return createPiDeltaTranslator({ resolveModelContextWindow: () => null });
};

const reviewedCustomTypes = [
  "codemode-store",
  "token-audit:report",
  "token-audit:usage",
  "token-audit:watch",
  "com.openforge.codex-usage.confirmation.v2",
];

describe("reviewed bookkeeping translation", () => {
  it.each(reviewedCustomTypes)("does not resurrect bare or wrapped %s appends", (customType) => {
    const translator = createTranslator();
    for (const parentId of ["abcd1234", null]) {
      const message = { entry: customEntry({ customType, parentId }), type: "entry_appended" };
      const before = JSON.stringify(message);
      expect(translator.translate(message)).toEqual([]);
      expect(translator.translate(sdkMessage(message))).toEqual([]);
      expect(JSON.stringify(message)).toBe(before);
    }
    const unreviewed = sdkMessage({
      entry: customEntry({ customType: "future-extension:state" }),
      type: "entry_appended",
    });
    expect(translator.translate(unreviewed)).toEqual([
      {
        kind: "unhandled",
        parentRef: "parent-tool-1",
        raw: unreviewed,
        rawType: "sdk/unknown",
        vouchedTurn: true,
      },
    ]);
  });

  it.each([
    null,
    [],
    "codemode-store",
    {},
    { customType: "codemode-store", type: "custom" },
    customEntry({ id: null }),
    customEntry({ id: "" }),
    customEntry({ parentId: false }),
    customEntry({ parentId: "" }),
    customEntry({ timestamp: 1_782_727_200_000 }),
    customEntry({ timestamp: "not-a-date" }),
    customEntry({ timestamp: "2026-02-30T10:00:00.000Z" }),
    customEntry({ customType: null }),
  ])("retains the full raw body for malformed entry %#", (entry) => {
    const event = sdkMessage({ entry, type: "entry_appended" });
    expect(createTranslator().translate(event)).toEqual([
      {
        kind: "unhandled",
        parentRef: "parent-tool-1",
        raw: event,
        rawType: "sdk/unknown",
        vouchedTurn: true,
      },
    ]);
  });

  it.each([
    { type: "entry_appended" },
    { entry: customEntry(), type: "future_event", useful: { result: "Do not lose me" } },
    { entry: customEntry({ customType: "token-audit:command" }), type: "entry_appended" },
    { entry: customEntry({ customType: "codemode-store:visible" }), type: "entry_appended" },
    { entry: customEntry({ customType: "token-audit:usage-extra" }), type: "entry_appended" },
    { entry: customEntry({ customType: "codemode-store " }), type: "entry_appended" },
    { entry: customEntry({ customType: "CODEMODE-STORE" }), type: "entry_appended" },
    { entry: customEntry({ customType: "subagent-watchdog:warning" }), type: "entry_appended" },
    { entry: customEntry({ customType: "intercom:supervisor-reply" }), type: "entry_appended" },
    { entry: customEntry({ customType: "pending-completion" }), type: "entry_appended" },
    {
      entry: customEntry({ customType: "com.openforge.codex-usage.confirmation.v3" }),
      type: "entry_appended",
    },
    {
      entry: customEntry({
        content: "Visible command result",
        display: true,
        type: "custom_message",
      }),
      type: "entry_appended",
    },
    {
      entry: customEntry({ message: { content: "Result", role: "assistant" }, type: "message" }),
      type: "entry_appended",
    },
    {
      entry: customEntry({
        message: { content: "Tool result", role: "toolResult" },
        type: "message",
      }),
      type: "entry_appended",
    },
    { entry: customEntry({ summary: "Keep summary", type: "compaction" }), type: "entry_appended" },
    { entry: customEntry({ details: "Keep edit", type: "context_edit" }), type: "entry_appended" },
  ])("retains unknown, unreviewed and noncustom appends with raw body %#", (message) => {
    const event = sdkMessage(message);
    expect(createTranslator().translate(event)).toEqual([
      {
        kind: "unhandled",
        parentRef: "parent-tool-1",
        raw: event,
        rawType: "sdk/unknown",
        vouchedTurn: true,
      },
    ]);
  });

  it("still translates visible custom messages even with a reviewed customType", () => {
    expect(
      createTranslator().translate(
        sdkMessage({
          message: {
            content: "Visible token audit result",
            customType: "token-audit:report",
            display: true,
            role: "custom",
          },
          type: "message_start",
        }),
      ),
    ).toEqual([
      { kind: "input.provider", parentRef: "parent-tool-1", text: "Visible token audit result" },
    ]);
  });
});
