import { fail as missingValue } from "node:assert/strict";
import nodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleLine } from "./bridge.js";
import { PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = nodePath;

let harness: FakePiBridgeHarness;
let nextId = 1000;

const waitWhile = async function waitWhile(
  deadline: number,
  ms: number,
  pending: () => boolean,
): Promise<void> {
  if (Date.now() >= deadline || !pending()) {
    return;
  }
  await delay(ms);
  await waitWhile(deadline, ms, pending);
};
beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-round2-",
    processLog: true,
  });
});

afterEach(async () => {
  await harness.teardown();
});

const providerThreadIdFor = function providerThreadIdFor(threadId: string): string {
  let identity: (typeof harness.messages)[number] | undefined;
  for (const message of harness.messages) {
    if (
      message.method === "thread/identity" &&
      (message.params as { threadId?: unknown }).threadId === threadId
    ) {
      identity = message;
    }
  }
  const providerThreadId = (identity?.params as { providerThreadId?: unknown } | undefined)
    ?.providerThreadId;
  expect(typeof providerThreadId).toBe("string");
  if (typeof providerThreadId !== "string") {
    throw new TypeError("missing provider thread identity");
  }
  return providerThreadId;
};

const turnStart = function turnStart(
  threadId: string,
  text: string,
  clientRequestId: string,
): void {
  handleLine(
    JSON.stringify({
      id: (nextId += 1),
      jsonrpc: "2.0",
      method: "turn/start",
      params: {
        clientRequestId,
        input: [{ mentions: [], text, type: "text" }],
        options: FULL_PERMISSION_OPTIONS,
        providerThreadId: providerThreadIdFor(threadId),
        threadId,
      },
    }),
  );
};

it("a child that dies mid-run does not take the bridge down: the next write is answered, not thrown", async () => {
  const threadId = "thr_r2_epipe";
  const result2 = await harness.startThread(threadId);
  expect(result2.result).toMatchObject({
    providerThreadId: expect.stringMatching(/^pi_/u),
  });
  turnStart(threadId, "/die", "creq_ab23456789");
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary" && d.status === "failed");
  const steer = await harness.request((nextId += 1), "turn/steer", {
    clientRequestId: "creq_cd23456789",
    expectedTurnId: "turn-1",
    input: [{ mentions: [], text: "still there?", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: providerThreadIdFor(threadId),
    threadId,
  });
  expect(steer.error).toMatchObject({
    message: expect.stringMatching(/No active Pi session|pi exited/u),
  });
  const nextStarted = await harness.startThread("thr_r2_epipe_next");
  expect(nextStarted.result).toMatchObject({
    providerThreadId: expect.stringMatching(/^pi_[0-9a-f-]{36}$/u),
  });
}, 90_000);

it("a missing executable fails thread/start fast with the spawn error", async () => {
  vi.stubEnv(PI_BRIDGE_COMMAND_ENV, join(harness.workspaceDir, "no-such-pi"));
  vi.stubEnv(PI_BRIDGE_ARGS_ENV, "[]");
  const startedAt = Date.now();
  const response = await harness.startThread("thr_r2_enoent");
  expect(Date.now() - startedAt).toBeLessThan(5000);
  expect(response.error).toMatchObject({
    message: expect.stringMatching(/ENOENT/u),
  });
}, 90_000);

it("refuses a manual compaction while pi reports a run still streaming", async () => {
  vi.stubEnv("FAKE_PI_STREAMING_AFTER_END", "1");
  const threadId = "thr_r2_compact";
  await harness.startThread(threadId);
  turnStart(threadId, "/hold", "creq_ab23456789");
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.open");
  await harness.request((nextId += 1), "turn/steer", {
    clientRequestId: "creq_cd23456789",
    expectedTurnId: "turn-1",
    input: [{ mentions: [], text: "go", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: providerThreadIdFor(threadId),
    threadId,
  });
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary");
  const before = harness.deltasOf(threadId).length;
  handleLine(
    JSON.stringify({
      id: (nextId += 1),
      jsonrpc: "2.0",
      method: "turn/start",
      params: {
        clientRequestId: "creq_ef23456789",
        input: [
          {
            mentions: [
              {
                end: 8,
                resource: {
                  argumentHint: null,
                  kind: "command",
                  label: "compact",
                  name: "compact",
                  origin: "builtin",
                  source: "command",
                  trigger: "/",
                },
                start: 0,
              },
            ],
            text: "/compact",
            type: "text",
          },
        ],
        options: FULL_PERMISSION_OPTIONS,
        providerThreadId: providerThreadIdFor(threadId),
        threadId,
      },
    }),
  );
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary", before);
  const boundary = harness
    .deltasOf(threadId)
    .slice(before)
    .find((d) => d.kind === "turn.boundary");
  expect(boundary).toMatchObject({
    error: {
      message: expect.stringContaining("Cannot compact context while Pi is processing a turn"),
    },
    status: "failed",
  });
  expect(
    harness
      .deltasOf(threadId)
      .slice(before)
      .some((d) => d.kind === "item.open"),
  ).toBe(false);
}, 90_000);

it("a steer consumed by the run is reported accepted and named in the reply", async () => {
  const threadId = "thr_r2_steer_ok";
  const filePath = join(harness.workspaceDir, "notes.md");
  await harness.startThread(threadId);
  turnStart(threadId, "/hold", "creq_ab23456789");
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.open");
  const steer = await harness.request((nextId += 1), "turn/steer", {
    clientRequestId: "creq_cd23456789",
    expectedTurnId: "turn-1",
    input: [
      { mentions: [], text: "take the left path", type: "text" },
      { path: filePath, type: "localFile" },
    ],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: providerThreadIdFor(threadId),
    threadId,
  });
  expect(steer.result).toMatchObject({ threadId });
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary");
  expect(
    harness
      .deltasOf(threadId)
      .some((d) => d.kind === "input.accepted" && d.clientRequestId === "creq_cd23456789"),
  ).toBe(true);
  expect(
    harness
      .deltasOf(threadId)
      .some(
        (d) =>
          d.kind === "item.textDelta" &&
          String(d.text).includes(`Steered: take the left path\n[Attached file: ${filePath}]`),
      ),
  ).toBe(true);
  expect(harness.messages.some((m) => m.method === "error")).toBe(false);
}, 90_000);

const queueUpdateSteering = function queueUpdateSteering(
  delta: Record<string, unknown>,
): unknown[] | null {
  if (delta.kind !== "unhandled") {
    return null;
  }
  const raw = delta.raw as
    | { params?: { message?: { type?: unknown; steering?: unknown } } }
    | undefined;
  const message = raw?.params?.message;
  if (message?.type !== "queue_update" || !Array.isArray(message.steering)) {
    return null;
  }
  return message.steering;
};

it("a steer's ack precedes the event pi wrote in the same chunk as the prompt response", async () => {
  vi.stubEnv("FAKE_PI_BATCH_STEER_REPLY", "1");
  const threadId = "thr_r2_steer_batch";
  await harness.startThread(threadId);
  turnStart(threadId, "/hold", "creq_ab23456789");
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.open");
  const steer = await harness.request((nextId += 1), "turn/steer", {
    clientRequestId: "creq_cd23456789",
    expectedTurnId: "turn-1",
    input: [{ mentions: [], text: "take the left path", type: "text" }],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: providerThreadIdFor(threadId),
    threadId,
  });
  expect(steer.result).toMatchObject({ threadId });
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary");
  const deltas = harness.deltasOf(threadId);
  const queued = deltas.findIndex(
    (d) => queueUpdateSteering(d)?.includes("take the left path") === true,
  );
  const accepted = deltas.findIndex(
    (d) => d.kind === "input.accepted" && d.clientRequestId === "creq_cd23456789",
  );
  const consumed = deltas.findIndex(
    (d, index) => index > queued && queueUpdateSteering(d)?.length === 0,
  );
  expect(queued).toBeGreaterThan(-1);
  expect(accepted).toBeGreaterThan(queued);
  expect(consumed).toBeGreaterThan(accepted);
}, 90_000);

it("a steer still queued when the run ends is reported dropped through the delivery barrier, not a timer", async () => {
  vi.stubEnv("FAKE_PI_DROP_STEER_AT_END", "1");
  const threadId = "thr_r2_steer_drop";
  await harness.startThread(threadId);
  turnStart(threadId, "/hold", "creq_ab23456789");
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.open");
  handleLine(
    JSON.stringify({
      id: (nextId += 1),
      jsonrpc: "2.0",
      method: "turn/steer",
      params: {
        clientRequestId: "creq_cd23456789",
        expectedTurnId: "turn-1",
        input: [{ mentions: [], text: "never consumed", type: "text" }],
        options: FULL_PERMISSION_OPTIONS,
        providerThreadId: providerThreadIdFor(threadId),
        threadId,
      },
    }),
  );
  await harness.waitForDelta(threadId, (d) => d.kind === "turn.boundary");
  const deadline = Date.now() + 10_000;
  await waitWhile(deadline, 10, () => !harness.messages.some((m) => m.method === "error"));
  const error = harness.messages.find((m) => m.method === "error");
  expect(error?.params).toMatchObject({
    message: expect.stringContaining("Pi turn ended before steer was consumed"),
    threadId,
  });
  expect(
    harness
      .deltasOf(threadId)
      .some((d) => d.kind === "item.textDelta" && String(d.text).includes("Steered:")),
  ).toBe(false);
}, 90_000);

it("recovers from one transient model mismatch by respawning", async () => {
  const catalog = await harness.request((nextId += 1), "model/list", {
    cwd: harness.workspaceDir,
  });
  expect(catalog.error).toBeUndefined();
  const catalogPids = new Set(harness.readProcessLog().spawned);
  vi.stubEnv("FAKE_PI_SPAWN_COUNTER_FILE", join(harness.workspaceDir, "spawns"));
  vi.stubEnv("FAKE_PI_MISMATCH_FIRST_SPAWN", "1");
  const threadId = "thr_r2_mismatch";
  const response = await harness.startThread(threadId, {
    options: { ...FULL_PERMISSION_OPTIONS, model: "fake-provider/fake-mini" },
  });
  expect(response.result).toMatchObject({
    providerThreadId: expect.stringMatching(/^pi_/u),
  });
  const spawned = harness.readProcessLog().spawned.filter((pid) => !catalogPids.has(pid));
  expect(spawned).toHaveLength(2);
  const deadline = Date.now() + 10_000;
  await waitWhile(
    deadline,
    25,
    () => !spawned.slice(0, 1).every((pid) => harness.readProcessLog().exited.includes(pid)),
  );
  expect(harness.readProcessLog().exited).toContain(spawned[0]);
  expect(harness.messages.some((m) => m.method === "error")).toBe(false);
  expect(harness.messages.some((m) => m.method === "session/ended")).toBe(false);
}, 90_000);

it("a child whose extension never reports ready is a construction error, not a hung tool call", async () => {
  vi.stubEnv("FAKE_PI_NO_SESSION_START", "1");
  vi.stubEnv("BB_PI_BRIDGE_READINESS_TIMEOUT_MS", "1500");
  const response = await harness.startThread("thr_r2_noready");
  expect(response.error).toMatchObject({
    message: expect.stringContaining("did not report ready"),
  });
  const deadline = Date.now() + 10_000;
  await waitWhile(deadline, 25, () => {
    const log = harness.readProcessLog();
    return !(log.spawned.length > 0 && log.spawned.every((pid) => log.exited.includes(pid)));
  });
  const log = harness.readProcessLog();
  expect(log.spawned.every((pid) => log.exited.includes(pid))).toBe(true);
}, 60_000);

it("evicts an idle catalog child", async () => {
  vi.stubEnv("BB_PI_CATALOG_IDLE_MS", "300");
  const models = await harness.request((nextId += 1), "model/list", {
    cwd: harness.workspaceDir,
  });
  expect(models.error, JSON.stringify(models)).toBeUndefined();
  expect(models.result).toMatchObject({ models: expect.any(Array) });
  const { spawned } = harness.readProcessLog();
  expect(spawned).toHaveLength(1);
  const deadline = Date.now() + 10_000;
  await waitWhile(
    deadline,
    25,
    () =>
      !harness.readProcessLog().exited.includes(spawned[0] ?? missingValue("Expected spawned[0]")),
  );
  expect(harness.readProcessLog().exited).toContain(spawned[0]);
  await harness.request((nextId += 1), "model/list", {
    cwd: harness.workspaceDir,
  });
  expect(harness.readProcessLog().spawned).toHaveLength(2);
}, 90_000);

it("reports a bash call's cwd as the thread's working directory, never an empty string", async () => {
  const threadId = "thr-bash-cwd";
  await harness.startThread(threadId);
  turnStart(threadId, '/tool bash {"command":"ls"}', "creq_cwd2345678");
  await harness.waitForDelta(threadId, (d) => d.kind === "item.close");
  const opened = harness.deltasOf(threadId).find((d) => d.kind === "item.open");
  expect(opened?.item).toMatchObject({
    command: "ls",
    cwd: harness.workspaceDir,
    type: "command",
  });
  expect(JSON.stringify(harness.deltasOf(threadId))).not.toContain('"cwd":""');
}, 90_000);
