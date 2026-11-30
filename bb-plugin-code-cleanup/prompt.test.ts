import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { defaultGuidance } from "./guidance";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

const hosts: ReturnType<typeof createFakePluginHost>["harness"][] = [];
afterEach(async () => {
  while (hosts.length) {
    await requireFixtureValue(hosts.pop()).lifecycle.dispose();
  }
});
const setup = async function setup() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: {
        list: async () =>
          [
            { id: "proj_a", kind: "standard", name: "Alpha" },
            { id: "proj_b", kind: "standard", name: "Beta" },
            { id: "personal", kind: "personal", name: "Personal" },
          ] as never,
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
};

describe("prompt Settings through public RPC and real storage", () => {
  it("saves exact Markdown and shell text while disabled, resets only text, and delivers the factory once", async () => {
    const host = await setup();
    const call = host.harness.behavior.callRpc;
    await host.harness.behavior.runCli(["enable", "--project", "proj_b"]);
    await call("setPrompt", {
      expectedPrompt: null,
      projectId: "proj_b",
      prompt: "Other project\n",
    });
    const db = host.bb.storage.database();
    const other = db.prepare("SELECT * FROM project_settings WHERE project_id = ?").get("proj_b");
    const text = `  # Guidance\r\n\n- \`$(name)\` and \${HOME} <script>literal</script>\n\`\`\`sh\necho "$HOME"\n\`\`\`\n\n `;
    expect(
      await call("setPrompt", { expectedPrompt: null, projectId: "proj_a", prompt: text }),
    ).toEqual({
      state: {
        effectivePrompt: text,
        enableByDefault: false,
        enabled: false,
        enabledOverride: null,
        projectId: "proj_a",
        prompt: text,
      },
      status: "saved",
    });
    expect((await host.harness.behavior.runCli(["show", "--project", "proj_a"])).stdout).toContain(
      "disabled; prompt: custom",
    );
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    const context = makePluginAgentConfigurationContext({ project: { id: "proj_a" } });
    expect((await host.harness.behavior.resolveAgentConfiguration(context)).instructions).toBe(
      text,
    );
    expect(
      await call("setPrompt", { expectedPrompt: text, projectId: "proj_a", prompt: null }),
    ).toEqual({
      state: {
        effectivePrompt: defaultGuidance("proj_a"),
        enableByDefault: false,
        enabled: true,
        enabledOverride: true,
        projectId: "proj_a",
        prompt: null,
      },
      status: "saved",
    });
    expect((await host.harness.behavior.resolveAgentConfiguration(context)).instructions).toBe(
      defaultGuidance("proj_a"),
    );
    await host.harness.behavior.runCli(["disable", "--project", "proj_a"]);
    await call("setPrompt", { expectedPrompt: null, projectId: "proj_a", prompt: null });
    expect(await call("getProject", { projectId: "proj_a" })).toEqual({
      effectivePrompt: defaultGuidance("proj_a"),
      enableByDefault: false,
      enabled: false,
      enabledOverride: false,
      projectId: "proj_a",
      prompt: null,
    });
    expect(db.prepare("SELECT * FROM project_settings WHERE project_id = ?").get("proj_b")).toEqual(
      other,
    );
  });

  it("repeated reload preserves every explicit choice and exact custom source", async () => {
    let host = await setup();
    const db = host.bb.storage.database();
    db.prepare(
      "INSERT INTO project_settings (project_id, enabled, prompt, enabled_override) VALUES (?, ?, ?, ?)",
    ).run("proj_a", 1, "  Legacy\r\n\n`$literal`\n ", 1);
    db.prepare(
      "INSERT INTO project_settings (project_id, enabled, prompt, enabled_override) VALUES (?, ?, ?, ?)",
    ).run("proj_b", 0, "Disabled\n", 0);
    const rows = db.prepare("SELECT * FROM project_settings ORDER BY project_id").all();
    for (let n = 0; n < 2; n += 1) {
      host = await host.harness.lifecycle.reload(plugin);
      hosts.pop();
      hosts.push(host.harness);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT * FROM project_settings ORDER BY project_id")
          .all(),
      ).toEqual(rows);
    }
  });

  it("rejects invalid text, malformed requests, and invalid targets without changing rows", async () => {
    const host = await setup();
    const call = host.harness.behavior.callRpc;
    await call("setPrompt", {
      expectedPrompt: null,
      projectId: "proj_a",
      prompt: "x".repeat(4096),
    });
    const db = host.bb.storage.database();
    const before = db.prepare("SELECT * FROM project_settings").all();
    for (const prompt of ["", " \n\t\r", "x".repeat(4097)]) {
      await expect(
        call("setPrompt", { expectedPrompt: "x".repeat(4096), projectId: "proj_a", prompt }),
      ).rejects.toThrow();
      expect(
        (
          await host.harness.behavior.runCli([
            "prompt",
            "set",
            "--project",
            "proj_a",
            "--text",
            prompt,
          ])
        ).exitCode,
      ).toBe(1);
    }
    for (const projectId of ["missing", "personal", ""]) {
      for (const prompt of [null, "valid"]) {
        await expect(
          call("setPrompt", { expectedPrompt: null, projectId, prompt }),
        ).rejects.toThrow();
      }
    }
    for (const input of [
      { projectId: "proj_a" },
      { projectId: "proj_a", prompt: 1 },
      { enabled: true, projectId: "proj_a", prompt: "valid" },
      null,
    ]) {
      await expect(call("setPrompt", input)).rejects.toThrow();
    }
    expect(db.prepare("SELECT * FROM project_settings").all()).toEqual(before);
  });

  it("failed Save and Reset retain exact stored source and enablement", async () => {
    const host = await setup();
    const call = host.harness.behavior.callRpc;
    await call("setPrompt", { expectedPrompt: null, projectId: "proj_a", prompt: "Saved\n" });
    await call("setEnablement", { enabledOverride: true, projectId: "proj_a" });
    const db = host.bb.storage.database();
    const before = db.prepare("SELECT * FROM project_settings").all();
    db.exec(
      "CREATE TRIGGER reject_prompt_write BEFORE UPDATE ON project_settings BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END",
    );
    for (const prompt of ["Draft\n", null]) {
      await expect(
        call("setPrompt", { expectedPrompt: "Saved\n", projectId: "proj_a", prompt }),
      ).rejects.toThrow("fixture storage failure");
    }
    expect(db.prepare("SELECT * FROM project_settings").all()).toEqual(before);
  });
});
