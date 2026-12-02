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
  const disposeNext = async function disposeNext(): Promise<void> {
    if (!hosts.length) {
      return;
    }
    await requireFixtureValue(hosts.pop()).lifecycle.dispose();
    await disposeNext();
  };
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
            { id: "personal", kind: "personal", name: "Personal" },
          ] as never),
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
    const result = await host.harness.behavior.runCli(["show", "--project", "proj_a"]);
    expect(result.stdout).toContain("disabled; prompt: custom");
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    const context = makePluginAgentConfigurationContext({ project: { id: "proj_a" } });
    const result2 = await host.harness.behavior.resolveAgentConfiguration(context);
    expect(result2.instructions).toBe(text);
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
    const result3 = await host.harness.behavior.resolveAgentConfiguration(context);
    expect(result3.instructions).toBe(defaultGuidance("proj_a"));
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
    await Array.from({ length: 2 }).reduce(async (previous) => {
      await previous;
      host = await host.harness.lifecycle.reload(plugin);
      hosts.pop();
      hosts.push(host.harness);
      expect(
        host.bb.storage
          .database()
          .prepare("SELECT * FROM project_settings ORDER BY project_id")
          .all(),
      ).toEqual(rows);
    }, Promise.resolve());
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
    await ["", " \n\t\r", "x".repeat(4097)].reduce(async (previous, prompt) => {
      await previous;
      await expect(
        call("setPrompt", { expectedPrompt: "x".repeat(4096), projectId: "proj_a", prompt }),
      ).rejects.toThrow();
      const result = await host.harness.behavior.runCli([
        "prompt",
        "set",
        "--project",
        "proj_a",
        "--text",
        prompt,
      ]);
      expect(result.exitCode).toBe(1);
    }, Promise.resolve());
    await ["missing", "personal", ""].reduce(async (previous, projectId) => {
      await previous;
      await [null, "valid"].reduce(async (previous, prompt) => {
        await previous;
        await expect(
          call("setPrompt", { expectedPrompt: null, projectId, prompt }),
        ).rejects.toThrow();
      }, Promise.resolve());
    }, Promise.resolve());
    await [
      { projectId: "proj_a" },
      { projectId: "proj_a", prompt: 1 },
      { enabled: true, projectId: "proj_a", prompt: "valid" },
      null,
    ].reduce(async (previous, input) => {
      await previous;
      await expect(call("setPrompt", input)).rejects.toThrow();
    }, Promise.resolve());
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
    await ["Draft\n", null].reduce(async (previous, prompt) => {
      await previous;
      await expect(
        call("setPrompt", { expectedPrompt: "Saved\n", projectId: "proj_a", prompt }),
      ).rejects.toThrow("fixture storage failure");
    }, Promise.resolve());
    expect(db.prepare("SELECT * FROM project_settings").all()).toEqual(before);
  });
});
