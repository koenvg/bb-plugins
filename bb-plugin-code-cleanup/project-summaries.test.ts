import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { projectConfiguration } from "./configuration";
import { openProjectSettings } from "./project-settings";
import { settingsContract } from "./rpc";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
afterEach(async () => {
  while (hosts.length) {
    await requireFixtureValue(hosts.pop()).lifecycle.dispose();
  }
});
const projects = [
  { id: "proj_z", kind: "standard", name: "Zulu" },
  { id: "proj_b", kind: "standard", name: "Alpha" },
  { id: "proj_a", kind: "standard", name: "Alpha" },
  { id: "proj_c", kind: "standard", name: "Custom disabled" },
  { id: "proj_d", kind: "standard", name: "Default custom" },
  { id: "personal", kind: "personal", name: "Personal" },
];
const setup = async function setup() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: { list: async () => projects as never },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
};

describe("read-only project summaries", () => {
  it.each([false, true])(
    "resolves all saved sources with default %s through the registered endpoint",
    async (enableByDefault) => {
      const host = await setup();
      const rpc = host.harness.behavior.callRpc;
      await host.harness.behavior.setSettings({ enableByDefault });
      await rpc("setEnablement", { enabledOverride: true, projectId: "proj_a" });
      await rpc("setEnablement", { enabledOverride: false, projectId: "proj_b" });
      await rpc("setEnablement", { enabledOverride: false, projectId: "proj_c" });
      await rpc("setPrompt", {
        expectedPrompt: null,
        projectId: "proj_c",
        prompt: "  Exact\ncustom ",
      });
      await rpc("setPrompt", {
        expectedPrompt: null,
        projectId: "proj_d",
        prompt: "Inherited custom",
      });
      const db = host.bb.storage.database();
      const before = db.prepare("SELECT * FROM project_settings ORDER BY project_id").all();
      const notifications = host.harness.inspection.realtimeSignals.length;
      const expected = [
        {
          enabled: true,
          enabledOverride: true,
          id: "proj_a",
          name: "Alpha",
          promptSource: "default",
        },
        {
          enabled: false,
          enabledOverride: false,
          id: "proj_b",
          name: "Alpha",
          promptSource: "default",
        },
        {
          enabled: false,
          enabledOverride: false,
          id: "proj_c",
          name: "Custom disabled",
          promptSource: "custom",
        },
        {
          enabled: enableByDefault,
          enabledOverride: null,
          id: "proj_d",
          name: "Default custom",
          promptSource: "custom",
        },
        {
          enabled: enableByDefault,
          enabledOverride: null,
          id: "proj_z",
          name: "Zulu",
          promptSource: "default",
        },
      ];
      expect(await rpc("listProjectSummaries", {})).toEqual(expected);
      expect(await rpc("listProjectSummaries", {})).toEqual(expected);
      expect(db.prepare("SELECT * FROM project_settings ORDER BY project_id").all()).toEqual(
        before,
      );
      expect(host.harness.inspection.realtimeSignals).toHaveLength(notifications);
      expect(await rpc("listProjects", {})).toEqual(
        projects.filter((p) => p.kind === "standard").map(({ id, name }) => ({ id, name })),
      );
    },
  );
  it("captures the default once and does not insert unconfigured projects", async () => {
    const host = await setup();
    let defaults = 0;
    const config = projectConfiguration(
      host.bb,
      openProjectSettings(host.bb),
      () => (defaults += 1) === 1,
    );
    const rows = await config.listProjectSummaries();
    expect(defaults).toBe(1);
    expect(rows.every((row) => row.enabled && row.enabledOverride === null)).toBe(true);
    expect(host.bb.storage.database().prepare("SELECT * FROM project_settings").all()).toEqual([]);
  });
  it("rejects extra input and prompt text in summary output", async () => {
    const host = await setup();
    await expect(
      host.harness.behavior.callRpc("listProjectSummaries", { extra: true }),
    ).rejects.toThrow();
    const rows = (await host.harness.behavior.callRpc("listProjectSummaries", {})) as object[];
    expect(settingsContract.listProjectSummaries.output.safeParse(rows).success).toBe(true);
    expect(
      settingsContract.listProjectSummaries.output.safeParse([{ ...rows[0], prompt: "private" }])
        .success,
    ).toBe(false);
  });
});
