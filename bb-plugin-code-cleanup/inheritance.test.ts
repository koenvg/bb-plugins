import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { defaultGuidance } from "./guidance";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
const disposeNext = async function disposeNext(): Promise<void> {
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
afterEach(disposeNext);
const projects = ["enabled", "disabled", "prompt_only", "absent", "new_prompt"].map((id) => ({
  id,
  kind: "standard",
  name: id,
}));
const fixture = function fixture() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: { projects: { list: () => Promise.resolve(projects as never) } },
  });
  hosts.push(host.harness);
  return host;
};
const exact = `  Legacy prompt\r\n\n\`$(literal)\` \${text}\n `;

const context = (id: string) => makePluginAgentConfigurationContext({ project: { id } });

describe("enablement inheritance through the official host", () => {
  it("declares an initially disabled host field and signals only confirmed effective changes", async () => {
    const host = fixture();
    await plugin(host.bb);
    expect(host.harness.inspection.registrations.settingsDescriptors).toEqual({
      enableByDefault: {
        default: false,
        description:
          "Includes new standard projects. Explicit project choices stay unchanged. This does not turn the BB plugin on or off.",
        label: "Enable for projects without an override",
        type: "boolean",
      },
    });
    await host.harness.behavior.setSettings({ enableByDefault: false });
    expect(host.harness.inspection.realtimeSignals).toEqual([]);
    await host.harness.behavior.setSettings({ enableByDefault: true });
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "settings.changed", payload: { kind: "default" } },
    ]);
    await expect(host.harness.behavior.setSettings({ enableByDefault: "true" })).rejects.toThrow();
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "absent" }),
    ).toMatchObject({ enableByDefault: true, enabled: true, enabledOverride: null });
    expect(host.harness.inspection.realtimeSignals).toHaveLength(1);
    await host.harness.behavior.setSettings({ enableByDefault: null });
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "absent" }),
    ).toMatchObject({ enableByDefault: false, enabled: false, enabledOverride: null });
  });

  it("does not report a persisted default as failed when notification delivery fails", async () => {
    const host = fixture();
    // A public API adapter models a transport outage; storage, Settings, RPC and resolution stay real.
    await plugin({
      ...host.bb,
      realtime: {
        publish() {
          throw new Error("Fixture transport failure");
        },
      },
    });
    await expect(
      host.harness.behavior.setSettings({ enableByDefault: true }),
    ).resolves.toBeUndefined();
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "absent" }),
    ).toMatchObject({ enableByDefault: true, enabled: true, enabledOverride: null });
    expect(host.harness.inspection.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message:
          "Configuration saved, but Settings notification failed. Refresh Settings to read the saved value.",
      }),
    );
  });

  it("migrates every legacy choice once and preserves exact prompt bytes across reloads", async () => {
    let host = fixture();
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, [
      `CREATE TABLE IF NOT EXISTS project_settings (
      project_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      prompt TEXT
    )`,
    ]);
    db.prepare("INSERT INTO project_settings (project_id, enabled, prompt) VALUES (?, ?, ?)").run(
      "enabled",
      1,
      exact,
    );
    db.prepare("INSERT INTO project_settings (project_id, enabled, prompt) VALUES (?, ?, ?)").run(
      "disabled",
      0,
      null,
    );
    db.prepare("INSERT INTO project_settings (project_id, prompt) VALUES (?, ?)").run(
      "prompt_only",
      exact,
    );
    await plugin(host.bb);
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "absent" }),
    ).toMatchObject({ enableByDefault: false, enabled: false, enabledOverride: null });
    await runSequentially(
      [
        ["enabled", true],
        ["disabled", false],
        ["prompt_only", false],
      ] as const,
      async ([projectId, enabled]) => {
        expect(await host.harness.behavior.callRpc("getProject", { projectId })).toMatchObject({
          enableByDefault: false,
          enabled,
          enabledOverride: enabled,
        });
      },
    );
    await host.harness.behavior.setSettings({ enableByDefault: true });
    await runSequentially(
      [
        ["enabled", true, exact],
        ["disabled", false, null],
        ["prompt_only", false, exact],
      ] as const,
      async ([projectId, enabled, prompt]) => {
        expect(await host.harness.behavior.callRpc("getProject", { projectId })).toMatchObject({
          enabled,
          enabledOverride: enabled,
          prompt,
        });
      },
    );
    const result = await host.harness.behavior.runCli([
      "enablement",
      "reset",
      "--project",
      "prompt_only",
    ]);
    expect(result.exitCode).toBe(0);
    await runSequentially([0, 1], async () => {
      host = await host.harness.lifecycle.reload(plugin);
      hosts.pop();
      hosts.push(host.harness);
      expect(
        await host.harness.behavior.callRpc("getProject", { projectId: "prompt_only" }),
      ).toMatchObject({ enabled: true, enabledOverride: null, prompt: exact });
      expect(
        await host.harness.behavior.callRpc("getProject", { projectId: "enabled" }),
      ).toMatchObject({ enabled: true, enabledOverride: true, prompt: exact });
      expect(
        await host.harness.behavior.callRpc("getProject", { projectId: "disabled" }),
      ).toMatchObject({ enabled: false, enabledOverride: false, prompt: null });
    });
  });

  it("starts off, keeps prompt writes independent, and shares CLI and RPC resolution", async () => {
    const host = fixture();
    await plugin(host.bb);
    const rpc = host.harness.behavior.callRpc;
    const cli = host.harness.behavior.runCli;
    expect(await rpc("getProject", { projectId: "absent" })).toMatchObject({
      enableByDefault: false,
      enabled: false,
      enabledOverride: null,
    });
    await runSequentially([false, true], async (enableByDefault) => {
      await host.harness.behavior.setSettings({ enableByDefault });
      await rpc("setPrompt", { expectedPrompt: null, projectId: "new_prompt", prompt: exact });
      expect(await rpc("getProject", { projectId: "new_prompt" })).toMatchObject({
        enabled: enableByDefault,
        enabledOverride: null,
        prompt: exact,
      });
      await cli(["prompt", "reset", "--project", "new_prompt"]);
      expect(await rpc("getProject", { projectId: "new_prompt" })).toMatchObject({
        enabled: enableByDefault,
        enabledOverride: null,
        prompt: null,
      });
    });
    await rpc("setPrompt", { expectedPrompt: null, projectId: "absent", prompt: exact });
    await rpc("setEnablement", { enabledOverride: false, projectId: "absent" });
    const result = await cli(["show", "--project", "absent"]);
    expect(result.stdout).toContain("disabled; prompt: custom; enablement: project override");
    await rpc("setEnablement", { enabledOverride: null, projectId: "absent" });
    expect(await rpc("getProject", { projectId: "absent" })).toMatchObject({
      enabled: true,
      enabledOverride: null,
      prompt: exact,
    });
    const result2 = await cli(["show", "--project", "absent"]);
    expect(result2.stdout).toContain("enabled; prompt: custom; enablement: default");
  });

  it("updates fresh sessions without reload, preserves explicit choices and excludes other contexts", async () => {
    let host = fixture();
    await plugin(host.bb);
    const initial = await host.harness.behavior.resolveAgentConfiguration(context("absent"));
    await host.harness.behavior.runCli(["enable", "--project", "enabled"]);
    await host.harness.behavior.runCli(["disable", "--project", "disabled"]);
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "new_prompt",
      "--text",
      exact,
    ]);
    await runSequentially([true, false, true], async (enableByDefault) => {
      await host.harness.behavior.setSettings({ enableByDefault });
      const resolve = host.harness.behavior.resolveAgentConfiguration;
      const resolvedValue = await resolve(context("absent"));
      expect(resolvedValue.instructions).toBe(enableByDefault ? defaultGuidance("absent") : null);
      const resolvedValue2 = await resolve(context("new_prompt"));
      expect(resolvedValue2.instructions).toBe(enableByDefault ? exact : null);
      const resolvedValue3 = await resolve(context("enabled"));
      expect(resolvedValue3.instructions).toBe(defaultGuidance("enabled"));
      const resolvedValue4 = await resolve(context("disabled"));
      expect(resolvedValue4.instructions).toBeNull();
      await runSequentially(
        [
          context(""),
          makePluginAgentConfigurationContext({ project: { id: "absent", kind: "personal" } }),
          makePluginAgentConfigurationContext({
            origin: { kind: "fork", pluginId: "side-chat" },
            project: { id: "absent" },
          }),
        ],
        async (excluded) => {
          const excludedResult = await resolve(excluded);
          expect(excludedResult.instructions).toBeNull();
        },
      );
    });
    expect(initial.instructions).toBeNull();
    // Atomic reload is the official stop/start seam. Stored host settings survive it.
    host = await host.harness.lifecycle.reload(plugin);
    hosts.pop();
    hosts.push(host.harness);
    const result = await host.harness.behavior.resolveAgentConfiguration(context("new_prompt"));
    expect(result.instructions).toBe(exact);
    expect(
      await host.harness.behavior.callRpc("getProject", { projectId: "disabled" }),
    ).toMatchObject({ enableByDefault: true, enabled: false, enabledOverride: false });
  });
});
