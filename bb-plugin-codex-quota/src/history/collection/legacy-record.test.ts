import { expect, it } from "vitest";
import { parseCompact } from "./usage-record.js";

const usage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  capturedCost: 0.03,
  claimedThreadId: null,
  eventId: "12345678-1234-4234-8234-123456789abc",
  inputTokens: 200,
  model: "synthetic",
  occurredAt: "2026-09-16T12:00:00.000Z",
  outputTokens: 100,
  provenance: "observed",
  provider: "openai-codex",
  providerSessionKey: null,
  reasoningTokens: 0,
  sessionId: "session",
  totalTokens: 300,
  version: 1,
  workspace: "/synthetic",
};

it("reads v1 scalar usage and strips only legacy serviceTier from v2 metadata", () => {
  expect(parseCompact(JSON.stringify(usage), false)).toEqual(usage);
  for (const serviceTier of ["fast", "ultrafast", { malformed: true }, null]) {
    expect(
      parseCompact(
        JSON.stringify({ metadata: { responseId: "resp_one", serviceTier }, usage, version: 2 }),
        false,
      ),
    ).toEqual({ ...usage, metadata: { responseId: "resp_one" } });
  }
  expect(
    parseCompact(
      JSON.stringify({ metadata: { responseId: "resp_one", unexpected: true }, usage, version: 2 }),
      false,
    ),
  ).toBeNull();
  expect(parseCompact(JSON.stringify({ ...usage, totalTokens: -1 }), false)).toBeNull();
});
