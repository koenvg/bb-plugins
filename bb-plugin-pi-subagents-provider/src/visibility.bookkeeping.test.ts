import { describe, expect, it } from "vitest";
import { piVisibilityMetadata } from "./visibility.js";

const sdkMessage = function sdkMessage(message: unknown) {
  return {
    jsonrpc: "2.0" as const,
    method: "sdk/message",
    params: { message, threadId: "pi-thread-1" },
  };
};

const customEntry = function customEntry(overrides: Record<string, unknown> = {}) {
  return {
    customType: "codemode-store",
    data: { stored: "retained in Pi" },
    id: "c0de1234",
    parentId: "abcd1234",
    timestamp: "2026-06-29T10:00:00.000Z",
    type: "custom",
    ...overrides,
  };
};

const reviewedCustomTypes = [
  "codemode-store",
  "token-audit:report",
  "token-audit:usage",
  "token-audit:watch",
  "com.openforge.codex-usage.confirmation.v2",
];

const malformedEntries = [
  null,
  [],
  "codemode-store",
  {},
  { customType: "codemode-store", type: "custom" },
  customEntry({ type: null }),
  customEntry({ id: null }),
  customEntry({ id: "" }),
  customEntry({ id: " " }),
  customEntry({ id: 42 }),
  customEntry({ parentId: "" }),
  customEntry({ parentId: " " }),
  customEntry({ parentId: 42 }),
  customEntry({ timestamp: null }),
  customEntry({ timestamp: 1_782_727_200_000 }),
  customEntry({ timestamp: "" }),
  customEntry({ timestamp: "not-a-date" }),
  customEntry({ timestamp: "2026-02-30T10:00:00.000Z" }),
  customEntry({ customType: null }),
  customEntry({ customType: ["codemode-store"] }),
];

const preservedCustomTypes = [
  "token-audit:command",
  "subagent-watchdog:warning",
  "intercom:supervisor-reply",
  "pending-completion",
  "future-extension:state",
  "codemode-store:visible",
  "token-audit:usage-extra",
  "codemode-store ",
  "CODEMODE-STORE",
  "com.openforge.codex-usage.confirmation.v3",
];

const preservedEntryTypes = ["custom_message", "message", "compaction", "context_edit"];

describe("reviewed bookkeeping visibility", () => {
  it.each(reviewedCustomTypes)("classifies only reviewed %s appends as noise", (customType) => {
    for (const parentId of ["abcd1234", null]) {
      expect(
        piVisibilityMetadata.describeRawEvent(
          sdkMessage({ entry: customEntry({ customType, parentId }), type: "entry_appended" }),
        ),
      ).toEqual({ coverage: "noise", kind: "sdk/entry_appended:bookkeeping" });
    }
    expect(
      piVisibilityMetadata.describeRawEvent(
        sdkMessage({ entry: customEntry({ customType: "visible-state" }), type: "entry_appended" }),
      ),
    ).toEqual({ coverage: "unknown", kind: "sdk/unknown" });
  });

  it.each(malformedEntries)("preserves malformed entry %#", (entry) => {
    expect(
      piVisibilityMetadata.describeRawEvent(sdkMessage({ entry, type: "entry_appended" })),
    ).toEqual({ coverage: "unknown", kind: "sdk/unknown" });
  });

  it.each([
    { type: "entry_appended" },
    { entry: customEntry({ parent: "abcd1234", parentId: false }), type: "entry_appended" },
    { customType: "codemode-store", entry: { type: "custom" }, type: "entry_appended" },
    { entry: customEntry(), type: "future_entry_appended" },
    { entry: customEntry() },
    null,
    [],
  ])("preserves malformed or different SDK envelope %#", (message) => {
    expect(piVisibilityMetadata.describeRawEvent(sdkMessage(message))).toEqual({
      coverage: "unknown",
      kind: "sdk/unknown",
    });
  });

  it.each(preservedCustomTypes)("preserves unreviewed %s", (customType) => {
    expect(
      piVisibilityMetadata.describeRawEvent(
        sdkMessage({ entry: customEntry({ customType }), type: "entry_appended" }),
      ),
    ).toEqual({ coverage: "unknown", kind: "sdk/unknown" });
  });

  it.each(preservedEntryTypes)("preserves %s appends even with a reviewed customType", (type) => {
    expect(
      piVisibilityMetadata.describeRawEvent(
        sdkMessage({
          entry: customEntry({ content: "Visible result", type }),
          type: "entry_appended",
        }),
      ),
    ).toEqual({ coverage: "unknown", kind: "sdk/unknown" });
  });

  it("preserves missing persisted fields", () => {
    const { id, parentId, timestamp, ...entry } = customEntry();
    for (const incomplete of [
      { ...entry, parentId, timestamp },
      { ...entry, id, timestamp },
      { ...entry, id, parentId },
    ]) {
      expect(
        piVisibilityMetadata.describeRawEvent(
          sdkMessage({ entry: incomplete, type: "entry_appended" }),
        ),
      ).toEqual({ coverage: "unknown", kind: "sdk/unknown" });
    }
  });
});
