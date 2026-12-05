import { describe, expect, it } from "vitest";
import { piVisibilityMetadata } from "./visibility.js";

describe("provider visibility raw events", () => {
  it("classifies shared handled non-sdk envelopes as normalized", () => {
    expect(
      piVisibilityMetadata.describeRawEvent({
        jsonrpc: "2.0",
        method: "thread/contextWindowUsage/updated",
        params: {
          contextWindowUsage: {
            estimated: false,
            modelContextWindow: 100,
            usedTokens: 12,
          },
          threadId: "t1",
        },
      }),
    ).toEqual({
      coverage: "normalized",
      kind: "thread/contextWindowUsage/updated",
    });

    expect(
      piVisibilityMetadata.describeRawEvent({
        jsonrpc: "2.0",
        method: "error",
        params: {
          message: "provider failed",
        },
      }),
    ).toEqual({
      coverage: "normalized",
      kind: "error",
    });
  });

  it.each([
    "queue_update",
    "session_info_changed",
    "summarization_retry_attempt_start",
    "summarization_retry_finished",
    "summarization_retry_scheduled",
    "thinking_level_changed",
  ])("classifies undisplayed Pi session event %s as noise", (type) => {
    expect(
      piVisibilityMetadata.describeRawEvent({
        jsonrpc: "2.0",
        method: "sdk/message",
        params: {
          message: { type },
          threadId: "t1",
        },
      }),
    ).toEqual({
      coverage: "noise",
      kind: `sdk/${type}`,
    });
  });
});
