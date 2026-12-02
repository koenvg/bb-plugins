import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packagedCollectorAsset, readCollectorCompatibility } from "./collector-compatibility.js";
import { requireFixtureValue } from "../../require-fixture-value.test-support.js";

const { join } = nodePath;

const roots: string[] = [];
const fixture = async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bbp17-collector-"));
  roots.push(root);
  return root;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("self-contained collector compatibility", () => {
  it("rejects unsafe configuration and missing/incompatible loader support", async () => {
    for (const path of ["relative", "/x\u0000", "/x\n", `/${"x".repeat(16_384)}`]) {
      expect(() => packagedCollectorAsset(path)).toThrow();
    }
    expect(await readCollectorCompatibility("/tmp", "/tmp", false)).toBe("incompatible");
  });
  it("keeps the configuration bytes recognized by installed protocol 2 collectors", () => {
    expect(packagedCollectorAsset("/fixture")).toContain(
      'export const configuration = Object.freeze({"protocol":2,"dataDir":"/fixture"});',
    );
  });
  it("checks only the bounded plugin-owned asset and does not follow extension symlinks", async () => {
    const root = await fixture();
    const agent = join(root, "agent");
    const extension = join(agent, "extensions/bb-codex-usage");
    await mkdir(extension, { recursive: true });
    const asset = join(extension, "index.js");
    await writeFile(asset, packagedCollectorAsset(root));
    expect(await readCollectorCompatibility(agent, root, true)).toBe("compatible-v1");
    await writeFile(asset, "x".repeat(64 * 1024 + 1));
    expect(await readCollectorCompatibility(agent, root, true)).toBe("incompatible");
    await rm(asset);
    await symlink(join(root, "private"), asset);
    expect(await readCollectorCompatibility(agent, root, true)).toBe("incompatible");
  });
  it("loads actual capture handlers but stays inert without explicit compatible control metadata", async () => {
    const root = await fixture();
    const timestamp = Date.UTC(2026, 9, 3);
    const log = join(root, "history/events-v1-2026-10-03.jsonl");
    vi.spyOn(Date, "now").mockReturnValue(timestamp);
    const handlers = new Map<string, (event?: unknown, context?: unknown) => Promise<void>>();
    const module = await import(
      /* @vite-ignore */
      `data:text/javascript;base64,${Buffer.from(packagedCollectorAsset(root)).toString("base64")}`
    );
    module.default({
      on: (event: string, handler: (event?: unknown, context?: unknown) => Promise<void>) =>
        handlers.set(event, handler),
    });
    expect(handlers.has("message_end")).toBe(true);
    const context = {
      cwd: "/synthetic/workspace",
      sessionManager: {
        getSessionFile: () => "/isolated/provider-session.jsonl",
        getSessionId: () => "session-fixture",
      },
    };
    const message = {
      content: "SENTINEL-private-prompt",
      model: "synthetic",
      provider: "openai-codex",
      role: "assistant",
      timestamp,
      toolArgs: "SENTINEL-credential",
      usage: {
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0 },
        input: 1,
        output: 2,
        totalTokens: 3,
      },
    };
    await requireFixtureValue(handlers.get("message_end"))({ message }, context);
    await requireFixtureValue(handlers.get("session_shutdown"))();
    expect(await readdir(root)).toEqual([]);
    await mkdir(join(root, "history"));
    await writeFile(
      join(root, "history/collector-control-v1.json"),
      JSON.stringify({
        enabled: true,
        protocol: 2,
        revision: "00000000-0000-4000-8000-000000000001",
      }),
    );
    await requireFixtureValue(handlers.get("message_end"))({ message }, context);
    await requireFixtureValue(handlers.get("session_shutdown"))();
    const text = await readFile(log, "utf-8");
    const event = JSON.parse(text.trim());
    expect(event).toMatchObject({
      capturedCost: null,
      provider: "openai-codex",
      sessionId: "session-fixture",
      totalTokens: 3,
      version: 1,
      workspace: context.cwd,
    });
    expect(text).not.toContain("SENTINEL");
    expect(text).not.toContain("content");
    expect(text).not.toContain("toolArgs");
    await requireFixtureValue(handlers.get("message_end"))(
      { message: { ...message, provider: "another-provider" } },
      context,
    );
    await requireFixtureValue(handlers.get("session_shutdown"))();
    expect(await readFile(log, "utf-8")).toBe(text);
    await writeFile(
      join(root, "history/collector-control-v1.json"),
      JSON.stringify({
        enabled: false,
        protocol: 2,
        revision: "00000000-0000-4000-8000-000000000001",
      }),
    );
    await requireFixtureValue(handlers.get("message_end"))({ message }, context);
    await requireFixtureValue(handlers.get("session_shutdown"))();
    expect(await readFile(log, "utf-8")).toBe(text);
    await writeFile(
      join(root, "history/collector-control-v1.json"),
      JSON.stringify({ enabled: true, protocol: 99 }),
    );
    await requireFixtureValue(handlers.get("message_end"))({ message }, context);
    await requireFixtureValue(handlers.get("session_shutdown"))();
    expect(await readFile(log, "utf-8")).toBe(text);
  });
});
