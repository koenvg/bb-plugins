import { fail as missingValue } from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";
import type { PiRpcChild } from "./rpc-child.js";
import type { PiRpcSessionOptions } from "./rpc-session.js";
import { spawnPiSessionChild } from "./session-launch.js";

let dir: string;
let options: PiRpcSessionOptions;
let child: PiRpcChild | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bb-pi-session-launch-"));
  options = {
    additionalSkillPaths: [join(dir, "skill")],
    appendSystemPrompt: "append prompt",
    cwd: dir,
    dynamicTools: [{ description: "A probe", inputSchema: { type: "object" }, name: "probe" }],
    extensionPath: join(dir, "extension.mjs"),
    model: { id: "model", provider: "test" },
    recordThreadId: "thr_launch_test",
    scratchDir: join(dir, "scratch"),
    sessionDir: join(dir, "sessions"),
    sessionFilePath: join(dir, "sessions", "session.jsonl"),
    shellEnvOverrides: { LAUNCH_TEST_VALUE: "present" },
    systemPrompt: "system prompt",
    thinkingLevel: "high",
  };
  vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
});

afterEach(async () => {
  child?.kill();
  await child?.waitForExit();
  child = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { force: true, recursive: true });
});

it.each([false, true])(
  "materializes launch inputs until child exit, noSession=%s",
  async (noSession) => {
    const script = `
    const fs = require("node:fs");
    const readline = require("node:readline");
    const args = process.argv.slice(1);
    const readPrompt = (flag) => fs.readFileSync(args[args.indexOf(flag) + 1], "utf8");
    const input = readline.createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({ type: "response", id: request.id, success: true, data: {
        args, systemPrompt: readPrompt("--system-prompt"), appendPrompt: readPrompt("--append-system-prompt"),
        tools: JSON.parse(fs.readFileSync(process.env.PI_BB_TOOLS_FILE, "utf8")),
        env: process.env.LAUNCH_TEST_VALUE,
      } }) + "\\n");
    });
    input.on("close", () => process.exit(0));
  `;
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", script, "--"]));
    const onExit = vi.fn(() => expect(readdirSync(options.scratchDir)).toEqual([]));
    child = spawnPiSessionChild(
      { ...options, noSession },
      {
        onChannelMessage: () => undefined,
        onEvent: () => undefined,
        onExit,
      },
    );
    const result = (await child.requestOk({ type: "get_state" })) as { args: string[] };
    const files = readdirSync(options.scratchDir);
    expect(files).toHaveLength(3);
    const systemFile =
      files.find((file) => file.startsWith("pi-system-")) ??
      missingValue("Expected a non-null value");
    const appendFile =
      files.find((file) => file.startsWith("pi-append-")) ??
      missingValue("Expected a non-null value");
    expect(result).toEqual({
      appendPrompt: options.appendSystemPrompt,
      args: [
        "--mode",
        "rpc",
        ...(noSession ? ["--no-session"] : ["--session", options.sessionFilePath]),
        "--session-dir",
        options.sessionDir,
        "--extension",
        options.extensionPath,
        "--system-prompt",
        join(options.scratchDir, systemFile),
        "--append-system-prompt",
        join(options.scratchDir, appendFile),
        "--skill",
        (options.additionalSkillPaths ?? missingValue("Expected options.additionalSkillPaths"))[0],
        "--provider",
        "test",
        "--model",
        "model",
        "--thinking",
        "high",
      ],
      env: "present",
      systemPrompt: options.systemPrompt,
      tools: options.dynamicTools,
    });
    child.closeGracefully();
    await child.waitForExit();
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(readdirSync(options.scratchDir)).toEqual([]);
  },
);

it("removes launch files when child construction throws synchronously", () => {
  vi.stubEnv(PI_BRIDGE_ARGS_ENV, "not-json");
  expect(() =>
    spawnPiSessionChild(options, {
      onChannelMessage: () => undefined,
      onEvent: () => undefined,
      onExit: () => undefined,
    }),
  ).toThrow();
  expect(readdirSync(options.scratchDir)).toEqual([]);
});
