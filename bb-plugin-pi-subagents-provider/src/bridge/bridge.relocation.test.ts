import { fail as missingValue } from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { PiRpcChild, PI_BRIDGE_ARGS_ENV } from "./rpc-child.js";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

let harness: FakePiBridgeHarness | undefined;

afterEach(async () => {
  await harness?.teardown();
  vi.unstubAllEnvs();
});

it.each(["retained", "removed before relocation", "removed after relocation"])(
  "relocates a real Pi session with the previous directory %s",
  async (previousState) => {
    harness = await startFakePiBridge({
      initialize: true,
      prefix: "bb-pi-relocation-",
    });
    const target = realpathSync(harness.workspaceDir);
    const previous = join(target, "previous");
    mkdirSync(previous);
    mkdirSync(harness.sessionDir, { recursive: true });
    const sessionFile = join(harness.sessionDir, "pi_relocation.jsonl");
    const header = {
      cwd: previous,
      id: "relocation",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "session",
      version: 3,
    };
    const history = `${JSON.stringify({ id: "user1", message: { content: "Keep this conversation", role: "user", timestamp: 1 }, parentId: null, timestamp: header.timestamp, type: "message" })}\n`;
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n${history}`, {
      mode: 0o600,
    });
    if (previousState === "removed before relocation") {
      rmSync(previous, { recursive: true });
    }
    const cli = join(
      dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
      "cli.js",
    );
    const lifecycleFile = join(target, "lifecycle.jsonl");
    const lifecycleExtension = join(target, "lifecycle.mjs");
    writeFileSync(
      lifecycleExtension,
      `import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
const record = (event) => appendFileSync(${JSON.stringify(lifecycleFile)}, JSON.stringify({ event, pid: process.pid }) + "\\n");
export default function (pi) {
  pi.on("session_start", () => record("start"));
  pi.on("session_shutdown", async () => {
    await setTimeout(100);
    record("shutdown");
  });
}
`,
    );
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify([cli, "--extension", lifecycleExtension]));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(target, "agent"));
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "unused-local-rpc-test-key");
    const resumed = await harness.request(200, "thread/resume", {
      cwd: target,
      instructionMode: "append",
      options: FULL_PERMISSION_OPTIONS,
      providerThreadId: "pi_relocation",
      threadId: "thr_relocation",
    });
    expect(resumed.error).toBeUndefined();
    const lifecycle = z.array(z.object({ event: z.string(), pid: z.number() })).parse(
      readFileSync(lifecycleFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
    expect(lifecycle).toEqual([
      { event: "start", pid: expect.any(Number) },
      { event: "shutdown", pid: lifecycle[0]?.pid },
      { event: "start", pid: expect.any(Number) },
    ]);
    const { providerThreadId } = z.object({ providerThreadId: z.string() }).parse(resumed.result);
    expect(providerThreadId).not.toBe("pi_relocation");
    expect(harness.messages).toContainEqual(
      expect.objectContaining({
        method: "thread/identity",
        params: expect.objectContaining({
          providerThreadId,
          threadId: "thr_relocation",
        }),
      }),
    );
    const relocatedFile = join(harness.sessionDir, `${providerThreadId}.jsonl`);
    const stopped = await harness.request(201, "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId,
      threadId: "thr_relocation",
    });
    expect(stopped.error).toBeUndefined();
    const relocatedBytes = readFileSync(relocatedFile, "utf8");
    expect(relocatedBytes.slice(relocatedBytes.indexOf("\n") + 1).startsWith(history)).toBe(true);
    if (previousState === "removed after relocation") {
      rmSync(previous, { recursive: true });
    }
    const resumedAgain = await harness.request(202, "thread/resume", {
      cwd: target,
      instructionMode: "append",
      options: FULL_PERMISSION_OPTIONS,
      providerThreadId,
      threadId: "thr_relocation",
    });
    expect(resumedAgain.error).toBeUndefined();
    expect(resumedAgain.result).toMatchObject({ providerThreadId });
    await harness.request(203, "thread/stop", {
      activeTurnId: null,
      intent: "release",
      providerThreadId,
      threadId: "thr_relocation",
    });
    const child = new PiRpcChild({
      args: ["--mode", "rpc", "--session", relocatedFile, "--session-dir", harness.sessionDir],
      cwd: target,
      env: process.env,
      onChannelMessage: () => undefined,
      onEvent: () => undefined,
      onExit: () => undefined,
      recordThreadId: null,
    });
    try {
      const result = await child.request({
        command: process.platform === "win32" ? 'cygpath -w "$PWD"' : "pwd",
        type: "bash",
      });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ exitCode: 0, output: `${target}\n` });
      const bytes = readFileSync(relocatedFile, "utf8");
      const forkHeader = z
        .object({ cwd: z.string(), id: z.string(), parentSession: z.string() })
        .parse(JSON.parse(bytes.split("\n")[0] ?? missingValue('Expected bytes.split("\\n")[0]')));
      expect(forkHeader.id).not.toBe(header.id);
      expect(forkHeader.cwd).toBe(target);
      expect(realpathSync(forkHeader.parentSession)).toBe(realpathSync(sessionFile));
      const messages = await child.request({ type: "get_messages" });
      expect(JSON.stringify(messages.data)).toContain("Keep this conversation");
      expect(readFileSync(sessionFile, "utf8")).toBe(`${JSON.stringify(header)}\n${history}`);
      expect(bytes.slice(bytes.indexOf("\n") + 1)).toContain(history);
    } finally {
      child.kill();
      await child.waitForExit();
    }
  },
  90_000,
);

it("keeps the original session and discards an unsuccessful relocation before retrying", async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-relocation-retry-",
  });
  mkdirSync(harness.sessionDir, { recursive: true });
  const sessionFile = join(harness.sessionDir, "pi_original.jsonl");
  const contents =
    JSON.stringify({
      cwd: join(harness.workspaceDir, "removed"),
      id: "original",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "session",
      version: 3,
    }) + "\n";
  writeFileSync(sessionFile, contents);
  const params = {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: { ...FULL_PERMISSION_OPTIONS, model: "missing-model" },
    providerThreadId: "pi_original",
    threadId: "thr_relocation_retry",
  };
  const failed = await harness.request(200, "thread/resume", params);
  expect(failed.error).toMatchObject({
    message: expect.stringContaining("Failed to resolve Pi model"),
  });
  expect(readFileSync(sessionFile, "utf8")).toBe(contents);
  expect(readdirSync(harness.sessionDir)).toEqual(["pi_original.jsonl"]);
  expect(harness.messages.some((message) => message.method === "thread/identity")).toBe(false);
  const retried = await harness.request(201, "thread/resume", {
    ...params,
    options: FULL_PERMISSION_OPTIONS,
  });
  expect(retried.error).toBeUndefined();
  expect(retried.result).toMatchObject({
    providerThreadId: expect.stringMatching(/^pi_/),
  });
  expect(readFileSync(sessionFile, "utf8")).toBe(contents);
  expect(readdirSync(harness.sessionDir)).toHaveLength(2);
}, 90_000);
