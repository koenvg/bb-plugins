import nodePath from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handleLine } from "./bridge.js";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

const LINE_SEPARATOR = "\u2028";
const PARAGRAPH_SEPARATOR = "\u2029";

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-framing-",
    sessionDir: (workspaceDir) => join(workspaceDir, `sessions${LINE_SEPARATOR}dir`),
  });
});

afterEach(async () => {
  await harness.teardown();
});

it("carries U+2028/U+2029 through stdout events, RPC responses, and both channel directions", async () => {
  const threadId = "thr_framing";
  const start = await harness.request(1, "thread/start", {
    cwd: harness.workspaceDir,
    dynamicTools: [
      {
        description: "A bb tool.",
        inputSchema: {
          properties: { value: { type: "string" } },
          type: "object",
        },
        name: "bb_probe",
      },
    ],
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    threadId,
  });
  const providerThreadId = String(
    (start.result as { providerThreadId?: unknown }).providerThreadId,
  );
  expect(providerThreadId).toMatch(/^pi_/u);

  const text = `alpha${LINE_SEPARATOR}beta${PARAGRAPH_SEPARATOR}gamma`;
  await harness.request(2, "turn/start", {
    clientRequestId: "creq_ab23456789",
    input: [{ mentions: [], text, type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId,
    threadId,
  });
  await harness.waitForMessage(
    (m) =>
      m.method === "thread/delta" &&
      harness.deltasOf(threadId).some((d) => d.kind === "turn.boundary"),
    "first turn boundary",
  );
  expect(
    harness
      .deltasOf(threadId)
      .some((d) => d.kind === "item.textDelta" && String(d.text).includes(`Response to: ${text}`)),
  ).toBe(true);

  const before = harness.deltasOf(threadId).length;
  const argValue = `arg${LINE_SEPARATOR}value`;
  const resultText = `result${PARAGRAPH_SEPARATOR}text`;
  handleLine(
    JSON.stringify({
      id: 3,
      jsonrpc: "2.0",
      method: "turn/start",
      params: {
        clientRequestId: "creq_cd23456789",
        input: [
          {
            mentions: [],
            text: `/tool bb_probe ${JSON.stringify({ value: argValue })}`,
            type: "text",
          },
        ],
        options: FULL_PERMISSION_OPTIONS,
        providerThreadId,
        threadId,
      },
    }),
  );
  const toolCall = await harness.waitForMessage((m) => m.method === "item/tool/call", "tool call");
  expect((toolCall.params as { arguments: unknown }).arguments).toEqual({
    value: argValue,
  });
  handleLine(
    JSON.stringify({
      id: toolCall.id,
      jsonrpc: "2.0",
      result: {
        contentItems: [{ text: resultText, type: "inputText" }],
        success: true,
      },
    }),
  );
  await harness.waitForMessage(
    () =>
      harness
        .deltasOf(threadId)
        .slice(before)
        .some((d) => d.kind === "turn.boundary"),
    "second turn boundary",
  );
  expect(
    harness
      .deltasOf(threadId)
      .some(
        (d) => d.kind === "item.textDelta" && String(d.text).includes(`Tool said: ${resultText}`),
      ),
  ).toBe(true);
}, 30_000);
