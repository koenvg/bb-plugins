import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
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
            { id: "proj_personal", kind: "personal", name: "Personal" },
          ] as never),
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return host;
};

describe("project management CLI", () => {
  it("opts in only one standard project, preserves its override across disable and reload", async () => {
    const host = await setup();
    const cli = host.harness.behavior.runCli;
    const result = await cli(["show", "--project", "proj_a"]);
    expect(result.stdout).toContain("disabled");
    const result2 = await cli(["enable", "--project", "proj_a"]);
    expect(result2.exitCode).toBe(0);
    const result3 = await cli(["prompt", "set", "--project", "proj_a", "--text", "Custom policy"]);
    expect(result3.exitCode).toBe(0);
    const result4 = await cli(["show", "--project", "proj_a"]);
    expect(result4.stdout).toMatch(/enabled.*custom|custom.*enabled/su);
    const result5 = await cli(["show", "--project", "proj_b"]);
    expect(result5.stdout).toContain("disabled");
    const result6 = await cli(["disable", "--project", "proj_a"]);
    expect(result6.exitCode).toBe(0);
    const replacement = await host.harness.lifecycle.reload(plugin);
    hosts.pop();
    hosts.push(replacement.harness);
    const result7 = await replacement.harness.behavior.runCli(["show", "--project", "proj_a"]);
    expect(result7.stdout).toMatch(/disabled.*custom|custom.*disabled/su);
    const result8 = await replacement.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    expect(result8.exitCode).toBe(0);
    const result9 = await replacement.harness.behavior.runCli([
      "prompt",
      "reset",
      "--project",
      "proj_a",
    ]);
    expect(result9.exitCode).toBe(0);
    const result10 = await replacement.harness.behavior.runCli(["show", "--project", "proj_a"]);
    expect(result10.stdout).toMatch(/enabled.*default|default.*enabled/su);
  });

  it("rejects unknown and personal projects and does not modify saved state", async () => {
    const host = await setup();
    const cli = host.harness.behavior.runCli;
    await runSequentially(["missing", "proj_personal"], async (id) => {
      const result = await cli(["enable", "--project", id]);
      expect(result.exitCode).toBe(1);
      const result2 = await cli(["prompt", "set", "--project", id, "--text", "bad"]);
      expect(result2.exitCode).toBe(1);
    });
    const result = await cli(["show", "--project", "proj_a"]);
    expect(result.stdout).toContain("disabled");
  });

  it("rejects blank, oversized, or malformed input without replacing a valid override", async () => {
    const host = await setup();
    const cli = host.harness.behavior.runCli;
    const result = await cli(["prompt", "set", "--project", "proj_a", "--text", "Good"]);
    expect(result.exitCode).toBe(0);
    await runSequentially(["  \n  ", "x".repeat(4097)], async (text) => {
      const invalidResult = await cli(["prompt", "set", "--project", "proj_a", "--text", text]);
      expect(invalidResult.exitCode).toBe(1);
    });
    const result2 = await cli(["prompt", "set", "--project", "proj_a"]);
    expect(result2.exitCode).toBe(1);
    const result3 = await cli(["enable", "--project", "proj_a", "--garbage"]);
    expect(result3.exitCode).toBe(1);
    const result4 = await cli(["show", "--project", "proj_a"]);
    expect(result4.stdout).toMatch(/custom/u);
    // The original exact value remains in the host database.
    const row = host.bb.storage
      .database()
      .prepare("SELECT prompt FROM project_settings WHERE project_id = ?")
      .get("proj_a");
    expect(row).toEqual({ prompt: "Good" });
  });

  it("renders help for all supported subcommands", async () => {
    const host = await setup();
    const root = await host.harness.behavior.runCli(["--help"]);
    expect(root.exitCode).toBe(0);
    expect(root.stdout).toContain("prompt set");
    expect(root.stdout).toContain("enablement reset");
    expect(root.stdout?.match(/(?<=^\s*bb code-cleanup )\S+(?: \S+)?(?= {2,})/gmu)).toEqual([
      "enable",
      "disable",
      "enablement reset",
      "show",
      "prompt set",
      "prompt reset",
    ]);
    await runSequentially(
      [
        ["prompt", "set", "--help"],
        ["show", "--help"],
        ["enablement", "reset", "--help"],
      ],
      async (args) => {
        const result = await host.harness.behavior.runCli(args);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("--project");
      },
    );
  });
});
