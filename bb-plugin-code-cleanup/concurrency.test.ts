import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import type { ProjectState } from "./rpc";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
const disposeNext = async (): Promise<void> => {
  if (!hosts.length) {
    return;
  }
  await requireFixtureValue(hosts.pop()).lifecycle.dispose();
  await disposeNext();
};
const runSequentially = async <T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
  index = 0,
): Promise<void> => {
  if (index >= items.length) {
    return;
  }
  await run(items[index]);
  await runSequentially(items, run, index + 1);
};
afterEach(async () => {
  vi.restoreAllMocks();
  await disposeNext();
});
const setup = async function setup() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: {
        list: () =>
          Promise.resolve([
            { id: "proj_a", kind: "standard", name: "Alpha" },
            { id: "proj_b", kind: "standard", name: "Beta" },
          ] as never),
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
};

describe("concurrent public configuration writes", () => {
  it("compares two UI saves atomically and rejects stale Save and Reset after a CLI write", async () => {
    const host = await setup();
    const rpc = host.harness.behavior.callRpc;
    const cli = host.harness.behavior.runCli;
    const loaded = (await rpc("getProject", { projectId: "proj_a" })) as ProjectState;
    const results = await Promise.all(
      ["First\n", "Second\n"].map((prompt) =>
        rpc("setPrompt", { expectedPrompt: loaded.prompt, projectId: "proj_a", prompt }),
      ),
    );
    expect(new Set(results.map((r) => (r as { status: string }).status))).toEqual(
      new Set(["conflict", "saved"]),
    );
    await cli(["enable", "--project", "proj_a"]);
    const before = (await rpc("getProject", { projectId: "proj_a" })) as ProjectState;
    const exact = `  # CLI\r\n\n\`$(name)\` and \${HOME}\n `;
    await cli(["prompt", "set", "--project", "proj_a", "--text", exact]);
    const signals = host.harness.inspection.realtimeSignals.length;
    await runSequentially(["Stale save", null], async (prompt) => {
      expect(
        await rpc("setPrompt", { expectedPrompt: before.prompt, projectId: "proj_a", prompt }),
      ).toEqual({
        state: { ...before, effectivePrompt: exact, prompt: exact },
        status: "conflict",
      });
    });
    expect(host.harness.inspection.realtimeSignals).toHaveLength(signals);
    expect(await rpc("getProject", { projectId: "proj_b" })).toMatchObject({
      enabledOverride: null,
      prompt: null,
    });
    expect(
      await rpc("setPrompt", { expectedPrompt: exact, projectId: "proj_a", prompt: null }),
    ).toMatchObject({ state: { enabledOverride: true, prompt: null }, status: "saved" });
  });

  it("requires an exact nullable precondition, preserves inheritance, and emits only confirmed changes", async () => {
    const host = await setup();
    const rpc = host.harness.behavior.callRpc;
    await runSequentially([undefined, false, 1], async (expectedPrompt) => {
      await expect(
        rpc("setPrompt", { expectedPrompt, projectId: "proj_a", prompt: "Draft" }),
      ).rejects.toThrow();
    });
    await host.harness.behavior.setSettings({ enableByDefault: true });
    await rpc("setPrompt", { expectedPrompt: null, projectId: "proj_a", prompt: "Exact\n " });
    await rpc("setEnablement", { enabledOverride: false, projectId: "proj_b" });
    expect(host.harness.inspection.realtimeSignals.map((s) => s.payload)).toEqual([
      { kind: "default" },
      { kind: "project", projectId: "proj_a" },
      { kind: "project", projectId: "proj_b" },
    ]);
    expect(await rpc("getProject", { projectId: "proj_a" })).toMatchObject({
      enabled: true,
      enabledOverride: null,
    });
    expect(
      await rpc("setPrompt", { expectedPrompt: "Exact\n", projectId: "proj_a", prompt: "Wrong" }),
    ).toMatchObject({ status: "conflict" });
    const context = makePluginAgentConfigurationContext({ project: { id: "proj_a" } });
    const result = await host.harness.behavior.resolveAgentConfiguration(context);
    expect(result.instructions).toBe("Exact\n ");
  });

  it("notification failure does not turn persisted UI, CLI, or default writes into failures", async () => {
    const host = await setup();
    vi.spyOn(host.bb.realtime, "publish").mockImplementation(() => {
      throw new Error("delivery failed");
    });
    const rpc = host.harness.behavior.callRpc;
    expect(
      await rpc("setPrompt", { expectedPrompt: null, projectId: "proj_a", prompt: "Saved" }),
    ).toMatchObject({ state: { prompt: "Saved" }, status: "saved" });
    const result = await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    expect(result.exitCode).toBe(0);
    await host.harness.behavior.setSettings({ enableByDefault: true });
    expect(await rpc("getProject", { projectId: "proj_a" })).toMatchObject({
      enableByDefault: true,
      enabled: true,
      prompt: "Saved",
    });
    const replacement = await host.harness.lifecycle.reload(plugin);
    hosts.pop();
    hosts.push(replacement.harness);
    expect(
      await replacement.harness.behavior.callRpc("getProject", { projectId: "proj_a" }),
    ).toMatchObject({ enableByDefault: true, enabled: true, prompt: "Saved" });
  });
});
