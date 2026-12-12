import { afterEach, beforeEach, expect, it } from "vitest";
import {
  experimental_formatConformanceReport as formatConformanceReport,
  experimental_runBridgeConformance as runBridgeConformance,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { handleLine } from "./bridge.js";
import { startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const CONFORMANCE_WAIT_TIMEOUT_MS = 30_000;

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: false,
    prefix: "bb-pi-conformance-ws-",
  });
});

afterEach(async () => {
  await harness.teardown();
});

it("declares unsupported command listing and HTTP MCP servers during initialization", async () => {
  const response = await harness.request(1, "initialize", {
    client: { name: "test", version: "0" },
    grammarVersions: [3, 3],
    protocolVersion: 2,
  });
  expect(response.result).toMatchObject({
    capabilities: { commands: { list: false }, mcpServers: { http: false } },
  });
});

it("passes the canonical protocol suite against a scripted pi rpc child", async () => {
  const report = await runBridgeConformance({
    providerId: "pi-subagents",
    session: {
      cwd: harness.workspaceDir,
      interruptiblePromptInput: [{ mentions: [], text: "/hold", type: "text" }],
      promptInput: [{ mentions: [], text: "say hello", type: "text" }],
    },
    timeoutMs: CONFORMANCE_WAIT_TIMEOUT_MS,
    transport: { send: handleLine, takeMessages: harness.takeMessages },
  });

  console.info(`pi bridge conformance:\n${formatConformanceReport(report)}`);

  const statusById = Object.fromEntries(report.results.map((result) => [result.id, result.status]));
  expect(statusById).toMatchObject({
    "events/schema-valid": "pass",
    "handshake/initialize": "pass",
    "item/opens-before-delta": "pass",
    "rpc/invalid-params": "pass",
    "rpc/non-json-ignored": "pass",
    "rpc/response-not-request": "pass",
    "rpc/unknown-method": "pass",
    "session/fork-identity": "pass",
    "session/fork-identity-announced": "pass",
    "session/resume-id-uniqueness": "pass",
    "session/resume-identity": "pass",
    "session/start-identity": "pass",
    "session/start-identity-announced": "pass",
    "session/threads-independent": "pass",
    "stop/interrupt-settles-before-result": "pass",
    "stop/release-not-interrupted": "pass",
    "turn/lifecycle": "pass",
  });
  expect(report.results.filter((result) => result.status !== "pass").map((r) => r.id)).toEqual([]);
}, 60_000);
