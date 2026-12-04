import { fail as missingValue } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { Type } from "typebox";
import { BB_PI_EXTENSION_SOURCE } from "./bb-pi-extension.js";
import { PiBridgeChannel } from "./bridge-channel.js";
import { CODEX_SPEED_SOURCE } from "./codex-speed-source.js";

const { join } = nodePath;

const cli = join(
  fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
  "..",
  "cli.js",
);
const children: ChildProcess[] = [];
const roots: string[] = [];
const channels: PiBridgeChannel[] = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map((child) =>
      (() => {
        const {
          promise: pendingPromise,
          resolve,
          reject: fail2,
        } = Promise.withResolvers<undefined>();
        try {
          (() => {
            if (child.exitCode !== null || child.signalCode !== null) {
              return resolve(undefined);
            }
            child.once("exit", () => resolve(undefined));
            child.kill("SIGKILL");
          })();
        } catch (error) {
          fail2(error);
        }
        return pendingPromise;
      })(),
    ),
  );
  for (const channel of channels.splice(0)) {
    channel.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const startPi = async function startPi(projectTrust = false, runtime = process.execPath) {
  const root = mkdtempSync(join(tmpdir(), "bb-pi-context-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: [] }));
  const extensionRoot = mkdtempSync(
    fileURLToPath(new URL("../../node_modules/.bb-pi-context-extension-", import.meta.url)),
  );
  roots.push(extensionRoot);
  const extension = join(extensionRoot, "bb-extension.mjs");
  writeFileSync(extension, BB_PI_EXTENSION_SOURCE);
  const controls = join(root, "controls.mjs");
  writeFileSync(
    controls,
    `export default function(pi) {
    pi.on("project_trust", () => ({ trusted: true }));
    pi.registerCommand("bb-test-reload", { handler: async (_, ctx) => { await ctx.reload(); } });
  }`,
  );
  if (projectTrust) {
    mkdirSync(join(root, ".pi"));
    writeFileSync(join(root, ".pi", "settings.json"), "{}");
    mkdirSync(join(root, ".pi", "extensions"));
    writeFileSync(join(root, ".pi", "extensions", "project.mjs"), "export default function() {}");
  }
  const messages: Record<string, unknown>[] = [];
  const bridgeChannel = new PiBridgeChannel({
    onError: (error) => {
      throw error;
    },
    onLine: (line) => messages.push(JSON.parse(line)),
    onOverflow: () => {
      throw new Error("Unexpected channel overflow");
    },
  });
  channels.push(bridgeChannel);
  const env = {
    ...bridgeChannel.env,
    ...process.env,
    NODE_PATH: "",
    PI_BB_TOOLS_FILE: "",
    PI_CODING_AGENT_DIR: agentDir,
  };
  const child = spawn(
    runtime,
    [
      ...(runtime === "bun" ? ["--no-install"] : []),
      cli,
      "--mode",
      "rpc",
      "--no-session",
      ...(projectTrust ? [] : ["-ne"]),
      "--extension",
      extension,
      "--extension",
      controls,
    ],
    {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  let stderr = "";
  (child.stderr ?? missingValue("Expected child.stderr")).on("data", (chunk) => {
    stderr += String(chunk);
  });
  for (const stream of [child.stdout ?? missingValue("Expected child.stdout")]) {
    let pending = "";
    stream.on("data", (chunk) => {
      pending += String(chunk);
      let index;
      while ((index = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (line) {
          messages.push(JSON.parse(line));
        }
      }
    });
  }
  let nextId = 0;
  const waitFor = function waitFor(predicate: (message: Record<string, unknown>) => boolean) {
    const checkMessages = async (attempts: number): Promise<Record<string, unknown>> => {
      if (attempts === 0) {
        throw new Error(`Pi response timeout: ${stderr}; ${JSON.stringify(messages)}`);
      }
      const index = messages.findIndex(predicate);
      if (index !== -1) {
        return (
          messages.splice(index, 1)[0] ?? missingValue("Expected messages.splice(index, 1)[0]")
        );
      }
      if (child.exitCode !== null) {
        throw new Error(`Pi exited: ${stderr}`);
      }
      await delay(20);
      return checkMessages(attempts - 1);
    };
    return checkMessages(500);
  };
  const rpc = async function rpc(type: string, fields: Record<string, unknown> = {}) {
    const id = `rpc-${(nextId += 1)}`;
    (child.stdin ?? missingValue("Expected child.stdin")).write(
      `${JSON.stringify({ id, type, ...fields })}\n`,
    );
    const reply = await waitFor((message) => message.type === "response" && message.id === id);
    expect(reply.success, JSON.stringify(reply)).toBe(true);
    return reply.data as Record<string, unknown>;
  };
  const channel = async function channel(method: string) {
    const id = `channel-${(nextId += 1)}`;
    bridgeChannel.write(`${JSON.stringify({ id, kind: "request", method })}\n`);
    const reply = await waitFor((message) => message.kind === "reply" && message.id === id);
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
    return reply.result;
  };
  await rpc("get_state");
  await waitFor((message) => message.kind === "ready");
  const sessionPath = join(root, "switched.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(
    sessionPath,
    `${[
      {
        cwd: root,
        id: "11111111-1111-4111-8111-111111111111",
        timestamp,
        type: "session",
        version: 3,
      },
      {
        customType: "probe",
        data: {},
        id: "switched-leaf",
        parentId: null,
        timestamp,
        type: "custom",
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );
  return { channel, env, extension, root, rpc, sessionPath };
};

it("reads the active context after project-trust resource replacement", async () => {
  const pi = await startPi(true);
  expect(await pi.channel("leaf")).toHaveProperty("leafId");
  expect(await pi.channel("model-scope")).toHaveProperty("scopedModelIds");
}, 20_000);

it("keeps the bridge channel usable after session replacement and reload", async () => {
  const pi = await startPi();
  await pi.rpc("new_session");
  expect(await pi.channel("leaf")).toHaveProperty("leafId");
  await pi.rpc("prompt", { message: "/bb-test-reload" });
  expect(await pi.channel("model-scope")).toHaveProperty("scopedModelIds");
  await pi.rpc("new_session");
  expect(await pi.channel("leaf")).toHaveProperty("leafId");
  await pi.rpc("switch_session", { sessionPath: pi.sessionPath });
  expect(await pi.channel("subagent-inspection-context")).toMatchObject({
    sessionFile: pi.sessionPath,
    sessionId: "11111111-1111-4111-8111-111111111111",
  });
  expect(await pi.channel("leaf")).toHaveProperty("leafId");
}, 30_000);

it("keeps the Bun channel usable after session replacement and reload", async () => {
  const pi = await startPi(false, "bun");
  const load = spawnSync("bun", ["--no-install", pi.extension], {
    cwd: pi.root,
    encoding: "utf-8",
    env: pi.env,
    timeout: 10_000,
  });
  expect(load.error).toBeUndefined();
  expect(load.status, load.stderr).toBe(0);
  await pi.rpc("new_session");
  expect(await pi.channel("leaf")).toHaveProperty("leafId");
  await pi.rpc("prompt", { message: "/bb-test-reload" });
  expect(await pi.channel("model-scope")).toHaveProperty("scopedModelIds");
}, 30_000);

it("ignores late tool results from a replaced session", async () => {
  const replies: Record<string, unknown>[] = [];
  const readers: Socket[] = [];
  const writeLine = (line: string) => {
    if (line.startsWith("{")) {
      replies.push(JSON.parse(line));
    }
  };
  expect(BB_PI_EXTENSION_SOURCE.startsWith(CODEX_SPEED_SOURCE)).toBe(true);
  const source = BB_PI_EXTENSION_SOURCE.slice(CODEX_SPEED_SOURCE.length)
    .replaceAll(/^import .+;$/gmu, "")
    .replace("export default async function bbExtension", "async function bbExtension");
  const { StringDecoder } = await import("node:string_decoder");
  const factory = runInNewContext(`${source}\nbbExtension;`, {
    Buffer,
    PiRuntime: { VERSION: "1.1.0" },
    StringDecoder,
    Symbol,
    Type,
    clearTimeout,
    connect: () => {
      const socket = new Socket();
      vi.spyOn(socket, "write").mockImplementation((chunk) => {
        if (typeof chunk !== "string") {
          throw new TypeError("Expected the fixture bridge to write text");
        }
        writeLine(chunk);
        return true;
      });
      readers.push(socket);
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
    process: {
      env: {
        BB_PI_BRIDGE_CHANNEL: "fixture",
        BB_PI_BRIDGE_CHANNEL_TOKEN: "fixture-token",
        PI_BB_TOOLS_FILE: "tools.json",
      },
    },
    randomUUID,
    readFileSync: () => JSON.stringify([{ description: "probe", inputSchema: {}, name: "probe" }]),
    setTimeout,
  }) as (pi: {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
    registerTool: (tool: { execute: () => Promise<{ content: unknown }> }) => void;
  }) => Promise<void>;
  const start = async function start() {
    const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
    let tool!: { execute: () => Promise<{ content: unknown }> };
    await factory({
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerTool(value) {
        tool = value;
      },
    });
    const emit = async (event: string) => {
      await Array.fromAsync(handlers.get(event) ?? [], async (handler) => {
        await handler({}, {});
      });
    };
    await emit("session_start");
    return { shutdown: () => emit("session_shutdown"), tool };
  };
  const old = await start();
  const oldResult = old.tool.execute();
  const shutdownError = expect(oldResult).rejects.toThrow("Pi session shut down");
  const oldId = (
    replies.find((message) => message.kind === "tool-call") ??
    missingValue("Expected a non-null value")
  ).id;
  await old.shutdown();
  await shutdownError;
  replies.length = 0;
  const current = await start();
  const currentResult = current.tool.execute();
  const currentId = (
    replies.find((message) => message.kind === "tool-call") ??
    missingValue("Expected a non-null value")
  ).id;
  expect(readers).toHaveLength(1);
  const sendResult = (id: unknown, text: string) =>
    (readers[0] ?? missingValue("Expected readers[0]")).emit(
      "data",
      Buffer.from(
        `${JSON.stringify({ content: [{ text, type: "text" }], id, kind: "tool-result" })}\n`,
      ),
    );
  sendResult(oldId, "OLD SESSION RESULT");
  sendResult(currentId, "CURRENT SESSION RESULT");
  expect(await currentResult).toEqual({
    content: [{ text: "CURRENT SESSION RESULT", type: "text" }],
    details: {},
  });
  expect(currentId).not.toBe(oldId);
  await current.shutdown();
});
