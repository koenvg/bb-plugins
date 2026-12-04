import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { defaultGuidance } from "./guidance";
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
  await disposeNext();
});
const setup = async function setup() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: {
        list: () =>
          Promise.resolve([
            { id: "proj_a", kind: "standard", name: "A" },
            { id: "proj_b", kind: "standard", name: "B" },
            { id: "personal", kind: "personal", name: "Personal" },
          ] as never),
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
};

describe("Settings public operations", () => {
  it("lists only standard projects and reads without creating saved rows", async () => {
    const host = await setup();
    expect(await host.harness.behavior.callRpc("listProjects", {})).toEqual([
      { id: "proj_a", name: "A" },
      { id: "proj_b", name: "B" },
    ]);
    expect(await host.harness.behavior.callRpc("getProject", { projectId: "proj_a" })).toEqual({
      effectivePrompt: defaultGuidance("proj_a"),
      enableByDefault: false,
      enabled: false,
      enabledOverride: null,
      projectId: "proj_a",
      prompt: null,
    });
    expect(host.bb.storage.database().prepare("SELECT * FROM project_settings").all()).toEqual([]);
  });

  it("shares explicit choices with CLI, preserves other rows and prompts, and survives reload", async () => {
    let host = await setup();
    const text = "  Exact custom policy\r\nSecond line\n\n ";
    const db = host.bb.storage.database();
    db.prepare(
      "INSERT INTO project_settings (project_id, enabled, prompt, enabled_override) VALUES (?, ?, ?, ?)",
    ).run("proj_a", 0, text, 0);
    db.prepare(
      "INSERT INTO project_settings (project_id, enabled, prompt, enabled_override) VALUES (?, ?, ?, ?)",
    ).run("proj_b", 1, "B policy", 1);
    const before = db.prepare("SELECT * FROM project_settings WHERE project_id = ?").get("proj_b");
    const rpc = host.harness.behavior.callRpc;
    expect(await rpc("setEnablement", { enabledOverride: true, projectId: "proj_a" })).toEqual({
      effectivePrompt: text,
      enableByDefault: false,
      enabled: true,
      enabledOverride: true,
      projectId: "proj_a",
      prompt: text,
    });
    const result = await host.harness.behavior.runCli(["show", "--project", "proj_a"]);
    expect(result.stdout).toContain("enabled; prompt: custom");
    const result2 = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ project: { id: "proj_a" } }),
    );
    expect(result2.instructions).toBe(text);
    expect(db.prepare("SELECT * FROM project_settings WHERE project_id = ?").get("proj_b")).toEqual(
      before,
    );
    await rpc("setEnablement", { enabledOverride: false, projectId: "proj_a" });
    const result3 = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ project: { id: "proj_a" } }),
    );
    expect(result3.instructions).toBeNull();
    const replacement = await host.harness.lifecycle.reload(plugin);
    hosts.pop();
    hosts.push(replacement.harness);
    host = replacement;
    expect(await host.harness.behavior.callRpc("getProject", { projectId: "proj_a" })).toEqual({
      effectivePrompt: text,
      enableByDefault: false,
      enabled: false,
      enabledOverride: false,
      projectId: "proj_a",
      prompt: text,
    });
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    const result4 = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ project: { id: "proj_a" } }),
    );
    expect(result4.instructions).toBe(text);
    await runSequentially(
      [
        makePluginAgentConfigurationContext({ project: { id: "proj_a", kind: "personal" } }),
        makePluginAgentConfigurationContext({ project: { id: "" } }),
        makePluginAgentConfigurationContext({
          origin: { kind: "fork", pluginId: "side-chat" },
          project: { id: "proj_a" },
        }),
      ],
      async (context) => {
        const excludedResult = await host.harness.behavior.resolveAgentConfiguration(context);
        expect(excludedResult.instructions).toBeNull();
      },
    );
  });

  it("reports a failed SQLite write without changing saved choices", async () => {
    const host = await setup();
    const db = host.bb.storage.database();
    db.prepare(
      "INSERT INTO project_settings (project_id, enabled, prompt, enabled_override) VALUES (?, ?, ?, ?)",
    ).run("proj_a", 0, "Exact saved text\n", 0);
    db.exec(
      "CREATE TRIGGER reject_fixture_write BEFORE UPDATE ON project_settings BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END",
    );
    await expect(
      host.harness.behavior.callRpc("setEnablement", {
        enabledOverride: true,
        projectId: "proj_a",
      }),
    ).rejects.toThrow("fixture storage failure");
    const result = await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    expect(result.exitCode).toBe(1);
    expect(await host.harness.behavior.callRpc("getProject", { projectId: "proj_a" })).toEqual({
      effectivePrompt: "Exact saved text\n",
      enableByDefault: false,
      enabled: false,
      enabledOverride: false,
      projectId: "proj_a",
      prompt: "Exact saved text\n",
    });
  });
  it("rejects invalid targets and malformed inputs without writes", async () => {
    const host = await setup();
    await runSequentially(["missing", "personal", ""], async (projectId) => {
      await expect(host.harness.behavior.callRpc("getProject", { projectId })).rejects.toThrow();
      await runSequentially([true, false, null], async (enabledOverride) => {
        await expect(
          host.harness.behavior.callRpc("setEnablement", { enabledOverride, projectId }),
        ).rejects.toThrow();
      });
      const result = await host.harness.behavior.runCli(["disable", "--project", projectId]);
      expect(result.exitCode).toBe(1);
    });
    await runSequentially(
      [
        { enabledOverride: "true", projectId: "proj_a" },
        { enabledOverride: true, projectId: "proj_a", prompt: "bad" },
        { enabledOverride: true },
        { enabled: true, projectId: "proj_a" },
        null,
      ],
      async (input) => {
        await expect(host.harness.behavior.callRpc("setEnablement", input)).rejects.toThrow();
      },
    );
    expect(host.bb.storage.database().prepare("SELECT * FROM project_settings").all()).toEqual([]);
  });
});
