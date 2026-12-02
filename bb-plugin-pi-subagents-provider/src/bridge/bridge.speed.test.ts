import { fail as missingValue } from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path2 from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const { join } = path2;

let harness: FakePiBridgeHarness;
let stateFile: string;
let commandLog: string;
let id = 700;
const threadId = "thr_speed";
const options = (serviceTier = "fast") => ({
  ...FULL_PERMISSION_OPTIONS,
  model: "openai-codex/gpt-5.5",
  reasoningLevel: "high",
  serviceTier,
});
const setState = (value: object) => writeFileSync(stateFile, JSON.stringify(value));
const currentProviderId = () => {
  const identity = [...harness.messages]
    .toReversed()
    .find((message) => message.method === "thread/identity");
  if (!identity?.params) {
    throw new Error("Missing provider identity in fixture");
  }
  return (identity.params as { providerThreadId: string }).providerThreadId;
};
const prompts = () =>
  existsSync(commandLog)
    ? readFileSync(commandLog, "utf-8")
        .trim()
        .split("\n")
        .filter((line) => line === "prompt")
    : [];
const turn = (serviceTier = "fast", text = "hello", reasoningLevel = "high") =>
  harness.request((id += 1), "turn/start", {
    clientRequestId: `creq_abcdefghi${"23456789"[id % 8]}`,
    input: [{ text, type: "text" }],
    options: { ...options(serviceTier), reasoningLevel },
    providerThreadId: currentProviderId(),
    threadId,
  });

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-speed-",
    processLog: false,
  });
  stateFile = join(harness.workspaceDir, "speed-state.json");
  commandLog = join(harness.workspaceDir, "commands.log");
  setState({ tiers: ["priority"] });
  vi.stubEnv("FAKE_PI_SPEED_STATE", stateFile);
  vi.stubEnv("FAKE_PI_COMMAND_LOG", commandLog);
  const catalog = await harness.request((id += 1), "model/list", { cwd: harness.workspaceDir });
  expect(catalog.error).toBeUndefined();
  vi.stubEnv("FAKE_PI_PROCESS_LOG", join(harness.workspaceDir, "process.log"));
});
afterEach(async () => {
  await harness.teardown();
  vi.unstubAllEnvs();
});

const probe = () => harness.request((id += 1), "model/list", { cwd: harness.workspaceDir });

describe("shared speed module through the BB bridge", () => {
  it("publishes Fast-only capability narrowing, including catalog refresh failures", async () => {
    const initial = await probe();
    expect(initial.error).toBeUndefined();
    const { models } = initial.result as {
      models: { id: string; supportedServiceTiers: unknown[] }[];
    };
    expect(models.find((m) => m.id === "openai-codex/gpt-5.5")?.supportedServiceTiers).toEqual([
      { description: "Priority processing. Uses 2x usage.", id: "fast", label: "Fast" },
    ]);
    expect(
      models
        .filter((m) => !m.id.startsWith("openai-codex/"))
        .every((m) => m.supportedServiceTiers.length === 0),
    ).toBe(true);
    expect(JSON.stringify(initial)).not.toMatch(
      /fixture-account|signature|Authorization|private fixture/u,
    );

    setState({ fail: true });
    const failed = await probe();
    expect(failed.error).toBeUndefined();
    expect(
      (failed.result as { models: { supportedServiceTiers: unknown[] }[] }).models.every(
        (m) => m.supportedServiceTiers.length === 0,
      ),
    ).toBe(true);
    expect(JSON.stringify(failed)).not.toContain("private fixture");
    setState({ tiers: [] });
    expect(JSON.stringify(await probe())).not.toContain('"id":"fast"');
  });

  it("uses saved Fast without rebuilding the session or synthetic speed prompts", async () => {
    const result2 = await harness.startThread(threadId, { options: options() });
    expect(result2.error).toBeUndefined();
    const result3 = await turn();
    expect(result3.error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId);
    const result4 = await turn("default");
    expect(result4.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(prompts()).toHaveLength(2);
    expect(harness.messages.filter((m) => m.method === "session/replaced")).toHaveLength(0);
    expect(harness.readProcessLog().spawned).toHaveLength(1);
  });

  it("renews expired successful evidence between Fast turns through JSON-RPC", async () => {
    setState({ now: 1_700_000_000_000, tiers: ["priority"] });
    await harness.startThread(threadId, { options: options() });
    const result5 = await turn("fast", "before expiry");
    expect(result5.error).toBeUndefined();
    const firstEnd = await harness.waitForTurnBoundary(threadId);
    setState({ now: 1_700_000_300_001, tiers: ["priority"] });
    const result6 = await turn("fast", "after expiry");
    expect(result6.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, firstEnd);
    expect(
      harness
        .deltasOf(threadId)
        .filter((delta) => delta.kind === "item.textDelta")
        .map((delta) => delta.text),
    ).toEqual(["Response to: before expiry", "Response to: after expiry"]);
    expect(prompts()).toHaveLength(2);
    expect(harness.readProcessLog().spawned).toHaveLength(1);
  });

  it.each(["ultrafast", "unrecognized"])(
    "blocks %s before prompt or steer dispatch",
    async (tier) => {
      const result7 = await harness.startThread(threadId, { options: options(tier) });
      expect(result7.error).toBeUndefined();
      const result8 = await turn(tier);
      expect(result8.error).toBeDefined();
      const steer = await harness.request((id += 1), "turn/steer", {
        clientRequestId: "creq_abcdefghij",
        expectedTurnId: "active-turn",
        input: [{ text: "steer", type: "text" }],
        options: options(tier),
        providerThreadId: currentProviderId(),
        threadId,
      });
      expect(steer.error).toBeDefined();
      expect(prompts()).toHaveLength(0);
    },
  );

  it("does not trust the separate catalog when the active account has changed", async () => {
    const result9 = await harness.request((id += 1), "model/list", { cwd: harness.workspaceDir });
    expect(result9.error).toBeUndefined();
    const result10 = await harness.startThread(threadId, { options: options() });
    expect(result10.error).toBeUndefined();
    const result11 = await turn();
    expect(result11.error).toBeUndefined();
    const firstEnd = await harness.waitForTurnBoundary(threadId);
    setState({ account: "different-account", tiers: [] });
    const result12 = await turn();
    expect(result12.error).toBeDefined();
    expect(prompts()).toHaveLength(1);
    const result13 = await turn("default");
    expect(result13.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, firstEnd);
    expect(prompts()).toHaveLength(2);
  });

  it("keeps Default usable when discovery or authentication fails", async () => {
    setState({ fail: true, missingAuth: true });
    await harness.startThread(threadId, { options: options("default") });
    const result14 = await turn("default");
    expect(result14.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    const failure = await turn("fast");
    expect(failure.error?.message).toContain("BB speed selector");
    expect(failure.error?.message).not.toContain("/speed default");
    expect(prompts()).toHaveLength(1);
  });
  it("formats late native speed errors before translation and settlement", async () => {
    const networkCallsFile = join(harness.workspaceDir, "native-dispatch.log");
    setState({ nativeGuardFailure: "account-changed", networkCallsFile, tiers: ["priority"] });
    await harness.startThread(threadId, { options: options() });
    const result15 = await turn();
    expect(result15.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    const failures = harness.deltasOf(threadId).filter((delta) => delta.kind === "provider.error");
    expect(failures).not.toHaveLength(0);
    const details = JSON.stringify(failures);
    expect(details).toContain("Speed: account-changed.");
    expect(details).toContain("Select Default in the BB speed selector or use /speed refresh.");
    expect(details).not.toContain("/speed default");
    const boundary = harness
      .deltasOf(threadId)
      .find((delta) => delta.kind === "turn.boundary" && delta.status === "failed");
    expect(boundary).toBeDefined();
    expect(JSON.stringify(boundary)).toContain("Speed: account-changed.");
    expect(JSON.stringify(boundary)).toContain("BB speed selector");
    expect(JSON.stringify(boundary)).not.toContain("/speed default");
    expect(existsSync(networkCallsFile)).toBe(false);
    expect(prompts()).toHaveLength(1);
  });

  it("does not rewrite unrelated native provider errors", async () => {
    const networkCallsFile = join(harness.workspaceDir, "native-dispatch.log");
    setState({ nativeGuardFailure: "provider-error", networkCallsFile, tiers: ["priority"] });
    await harness.startThread(threadId, { options: options() });
    const result16 = await turn();
    expect(result16.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    const failures = harness.deltasOf(threadId).filter((delta) => delta.kind === "provider.error");
    expect(JSON.stringify(failures)).toContain("Unrelated provider error: Select /speed default.");
    expect(existsSync(networkCallsFile)).toBe(false);
  });

  it("permits Default but blocks Fast on non-Codex models", async () => {
    const catalog = await harness.request((id += 1), "model/list", { cwd: harness.workspaceDir });
    const model = (
      (catalog.result as { models: { id: string }[] }).models.find(
        (entry) => !entry.id.startsWith("openai-codex/"),
      ) ?? missingValue("Expected a non-null value")
    ).id;
    await harness.startThread(threadId, { options: { ...options(), model } });
    const dispatch = (serviceTier: string) =>
      harness.request((id += 1), "turn/start", {
        clientRequestId: "creq_abcdefghij",
        input: [{ text: "hello", type: "text" }],
        options: { ...options(serviceTier), model },
        providerThreadId: currentProviderId(),
        threadId,
      });
    const result17 = await dispatch("fast");
    expect(result17.error?.message).toMatch(/unsupported|openai-codex/iu);
    expect(prompts()).toHaveLength(0);
    const result18 = await dispatch("default");
    expect(result18.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    expect(prompts()).toHaveLength(1);
  });

  it("does not settle a new active turn when delayed idle refresh finishes", async () => {
    const discoveryStartedFile = join(harness.workspaceDir, "discovery-started");
    const releaseDiscoveryFile = join(harness.workspaceDir, "discovery-release");
    setState({ discoveryStartedFile, releaseDiscoveryFile, tiers: ["priority"] });
    await harness.startThread(threadId, { options: options("default") });
    const refresh = turn("default", "/speed refresh");
    await vi.waitFor(() => expect(existsSync(discoveryStartedFile)).toBe(true));
    const result19 = await turn("default", "/hold");
    expect(result19.error).toBeUndefined();
    writeFileSync(releaseDiscoveryFile, "release");
    const result20 = await refresh;
    expect(result20.error).toBeUndefined();
    await harness.request((id += 1), "model/list", { cwd: harness.workspaceDir });
    expect(
      harness.messages.some(
        (message) =>
          message.method === "thread/delta" &&
          JSON.stringify(message.params).includes("turn.boundary"),
      ),
    ).toBe(false);
    const released = await harness.request((id += 1), "turn/steer", {
      clientRequestId: "creq_abcdefghij",
      expectedTurnId: "active-turn",
      input: [{ text: "release", type: "text" }],
      options: options("default"),
      providerThreadId: currentProviderId(),
      threadId,
    });
    expect(released.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    expect(prompts()).toHaveLength(2);
  });

  it("guards follow-ups and refresh while a turn is running", async () => {
    await harness.startThread(threadId, { options: options() });
    const result21 = await turn("fast", "/hold");
    expect(result21.error).toBeUndefined();
    const followUp = turn("fast", "queued follow-up");
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    const result22 = await turn("ultrafast", "blocked follow-up");
    expect(result22.error).toBeDefined();
    const result23 = await turn("fast", "/speed refresh");
    expect(result23.error).toBeUndefined();
    const steer = (text: string, tier = "fast") =>
      harness.request((id += 1), "turn/steer", {
        clientRequestId: "creq_abcdefghij",
        expectedTurnId: "active-turn",
        input: [{ text, type: "text" }],
        options: options(tier),
        providerThreadId: currentProviderId(),
        threadId,
      });
    const result24 = await steer("blocked steer", "ultrafast");
    expect(result24.error).toBeDefined();
    const result25 = await steer("/speed refresh");
    expect(result25.error).toBeUndefined();
    expect(prompts()).toHaveLength(2);
    expect(
      harness.messages.some(
        (message) =>
          message.method === "thread/delta" &&
          JSON.stringify(message.params).includes("turn.boundary"),
      ),
    ).toBe(false);
    const result26 = await steer("release held run");
    expect(result26.error).toBeUndefined();
    const result27 = await followUp;
    expect(result27.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    expect(prompts()).toHaveLength(3);
  });
  it("refreshes explicitly without sending a prompt to Pi", async () => {
    await harness.startThread(threadId, { options: options("default") });
    const result28 = await turn("default", "/speed refresh");
    expect(result28.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId);
    expect(prompts()).toHaveLength(0);
    setState({ fail: true });
    const result29 = await turn("default", "/speed refresh");
    expect(result29.error?.message).toContain("Speed discovery failed");
    expect(prompts()).toHaveLength(0);
  });

  it.each([{ tiers: [] }, { fail: true }])(
    "restores Fast on resume and rejects unconfirmed saved selection %j",
    async (revoked) => {
      await harness.startThread(threadId, { options: options() });
      const result30 = await turn();
      expect(result30.error).toBeUndefined();
      const firstTurnEnd = await harness.waitForTurnBoundary(threadId);
      const result31 = await harness.request((id += 1), "thread/stop", {
        activeTurnId: null,
        intent: "release",
        providerThreadId: currentProviderId(),
        threadId,
      });
      expect(result31.error).toBeUndefined();
      const resume = () =>
        harness.request((id += 1), "thread/resume", {
          cwd: harness.workspaceDir,
          instructionMode: "append",
          options: options(),
          providerThreadId: currentProviderId(),
          threadId,
        });
      const result32 = await resume();
      expect(result32.error).toBeUndefined();
      const result33 = await turn();
      expect(result33.error).toBeUndefined();
      const resumedTurnEnd = await harness.waitForTurnBoundary(threadId, firstTurnEnd);
      await harness.request((id += 1), "thread/stop", {
        activeTurnId: null,
        intent: "release",
        providerThreadId: currentProviderId(),
        threadId,
      });
      setState(revoked);
      const result34 = await resume();
      expect(result34.error).toBeUndefined();
      const result35 = await turn("fast", "reasoning-only change", "low");
      expect(result35.error).toBeDefined();
      expect(prompts()).toHaveLength(2);
      const result36 = await turn("default", "explicit speed recovery", "low");
      expect(result36.error).toBeUndefined();
      await harness.waitForTurnBoundary(threadId, resumedTurnEnd);
      expect(prompts()).toHaveLength(3);
    },
    15_000,
  );

  it("starts without publishing or reopening native history before the first model prompt", async () => {
    setState({ realSessionManager: true, tiers: ["priority"], unflushedSessionManager: true });
    const result37 = await harness.startThread(threadId, { options: options("default") });
    expect(result37.error).toBeUndefined();
    expect(readFileSync(commandLog, "utf-8")).not.toContain("switch_session");
    const files = () => readdirSync(harness.sessionDir, { encoding: "utf-8", recursive: true });
    expect(files().filter((file) => file.endsWith(".jsonl"))).toEqual([]);
    const result38 = await turn("default", "/speed refresh");
    expect(result38.error).toBeUndefined();
    const refreshEnd = await harness.waitForTurnBoundary(threadId);
    expect(prompts()).toHaveLength(0);
    expect(files().filter((file) => file.endsWith(".jsonl"))).toEqual([]);
    const result39 = await turn("fast", "first native user message");
    expect(result39.error).toBeUndefined();
    const firstTurnEnd = await harness.waitForTurnBoundary(threadId, refreshEnd);
    const nativeFile = join(
      harness.sessionDir,
      files().find((file) => file.endsWith(".jsonl")) ?? missingValue("Expected a non-null value"),
    );
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const persisted = SessionManager.open(nativeFile);
    const nativeId = persisted.getSessionId();
    expect(
      persisted
        .getEntries()
        .some(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes("first native user message"),
        ),
    ).toBe(true);
    expect(files().some((file) => file.includes(".bb-codex-speed"))).toBe(false);
    const providerThreadId = currentProviderId();
    const result40 = await harness.request((id += 1), "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId,
      threadId,
    });
    expect(result40.error).toBeUndefined();
    const result41 = await harness.request((id += 1), "thread/resume", {
      cwd: harness.workspaceDir,
      instructionMode: "append",
      options: options("fast"),
      providerThreadId,
      threadId,
    });
    expect(result41.error).toBeUndefined();
    const result42 = await turn("fast", "resumed native user message");
    expect(result42.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, firstTurnEnd);
    const resumed = SessionManager.open(nativeFile);
    expect(resumed.getSessionId()).toBe(nativeId);
    for (const message of ["first native user message", "resumed native user message"]) {
      expect(
        resumed
          .getEntries()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "user" &&
              JSON.stringify(entry.message.content).includes(message),
          ),
      ).toBe(true);
    }
    expect(readFileSync(commandLog, "utf-8")).not.toContain("switch_session");
    expect(prompts()).toHaveLength(2);
  }, 15_000);

  it("accepts BBP-201 fallback Default after failed discovery and a reasoning edit", async () => {
    await harness.startThread(threadId, { options: options("fast") });
    const result43 = await turn("fast");
    expect(result43.error).toBeUndefined();
    const firstEnd = await harness.waitForTurnBoundary(threadId);
    setState({ fail: true });
    const result44 = await turn("fast", "unconfirmed Fast", "low");
    expect(result44.error).toBeDefined();
    expect(prompts()).toHaveLength(1);
    const result45 = await turn("default", "BB fallback Default", "low");
    expect(result45.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, firstEnd);
    expect(prompts()).toHaveLength(2);
  });

  it.each(["file-first", "text-first", "image-first"])(
    "rejects speed attachments before reading or dispatch: %s",
    async (order) => {
      await harness.startThread(threadId, { options: options("default") });
      const attachment = {
        path: join(harness.workspaceDir, "must-not-read"),
        type: order === "image-first" ? "localImage" : "localFile",
      };
      const text = { text: "/speed refresh", type: "text" };
      const input = order === "text-first" ? [text, attachment] : [attachment, text];
      await Array.fromAsync(["turn/start", "turn/steer"], async (method) => {
        const response = await harness.request((id += 1), method, {
          clientRequestId: "creq_abcdefghij",
          input,
          options: options("default"),
          providerThreadId: currentProviderId(),
          threadId,
          ...(method === "turn/steer" ? { expectedTurnId: "active-turn" } : {}),
        });
        expect(response.error?.message).toContain("attachments");
      });
      expect(prompts()).toHaveLength(0);
    },
  );

  it.each(["/speed refresh", "/speed", "/speed fast", "/speed default", "/speed invalid"])(
    "routes or rejects speed controls without changing a held child: %s",
    async (command) => {
      await harness.startThread(threadId, { options: options("default") });
      const result46 = await turn("default", "/hold");
      expect(result46.error).toBeUndefined();
      const before = harness.deltasOf(threadId).length;
      const response = await harness.request((id += 1), "turn/start", {
        clientRequestId: "creq_abcdefghij",
        input: [{ text: command, type: "text" }],
        options: { ...options("fast"), model: "fake-provider/fake-model", reasoningLevel: "low" },
        providerThreadId: currentProviderId(),
        threadId,
      });
      if (command === "/speed refresh") {
        expect(response.error).toBeUndefined();
      } else {
        expect(response.error?.message).toContain("BB speed selector");
      }
      expect(harness.readProcessLog().spawned).toHaveLength(1);
      expect(
        harness
          .deltasOf(threadId)
          .slice(before)
          .some((delta) => delta.kind === "session.reset" || delta.kind === "turn.boundary"),
      ).toBe(false);
      expect(prompts()).toHaveLength(1);
      const result47 = await harness.request((id += 1), "turn/steer", {
        clientRequestId: "creq_abcdefghij",
        expectedTurnId: "active-turn",
        input: [{ text: "release held run", type: "text" }],
        options: options("default"),
        providerThreadId: currentProviderId(),
        threadId,
      });
      expect(result47.error).toBeUndefined();
      await harness.waitForTurnBoundary(threadId);
    },
  );

  it("ignores and preserves old private preferences when native Default is authoritative", async () => {
    setState({ realSessionManager: true, tiers: ["priority"], unflushedSessionManager: true });
    const result48 = await harness.startThread(threadId, { options: options("default") });
    expect(result48.error).toBeUndefined();
    const result49 = await turn("default", "history before native restore");
    expect(result49.error).toBeUndefined();
    const firstEnd = await harness.waitForTurnBoundary(threadId);
    const relative = readdirSync(harness.sessionDir, { encoding: "utf-8", recursive: true }).find(
      (file) => file.endsWith(".jsonl"),
    );
    expect(relative).toBeDefined();
    const preference = `${join(
      harness.sessionDir,
      relative ?? missingValue("Expected relative"),
    )}.bb-codex-speed.json`;
    const contents = JSON.stringify({ speed: "fast", version: 1 });
    writeFileSync(preference, contents, { mode: 0o600 });
    const providerThreadId = currentProviderId();
    const result50 = await harness.request((id += 1), "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId,
      threadId,
    });
    expect(result50.error).toBeUndefined();
    setState({ fail: true, realSessionManager: true, unflushedSessionManager: true });
    const result51 = await harness.request((id += 1), "thread/resume", {
      cwd: harness.workspaceDir,
      instructionMode: "append",
      options: options("default"),
      providerThreadId,
      threadId,
    });
    expect(result51.error).toBeUndefined();
    const result52 = await turn("default", "native Default remains usable");
    expect(result52.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, firstEnd);
    expect(readFileSync(preference, "utf-8")).toBe(contents);
    expect(prompts()).toHaveLength(2);
  }, 15_000);
});
