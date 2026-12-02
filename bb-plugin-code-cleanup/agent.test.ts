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
afterEach(disposeNext);

const projectContext = (id: string, kind: "standard" | "personal" = "standard") =>
  makePluginAgentConfigurationContext({ project: { id, kind } });

const setup = async function setup() {
  const host = createFakePluginHost({
    pluginId: "code-cleanup",
    sdk: {
      projects: {
        list: () =>
          Promise.resolve([
            { id: "proj_a", kind: "standard", name: "A" },
            { id: "proj_b", kind: "standard", name: "B" },
          ] as never),
      },
    },
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  return { context: projectContext, host };
};

describe("conditional guidance", () => {
  it("contributes once only to an opted-in standard project", async () => {
    const { host, context } = await setup();
    const resolve = host.harness.behavior.resolveAgentConfiguration;
    expect(await resolve(context("proj_a"))).toEqual({ instructions: null, skills: [], tools: [] });
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    expect(await resolve(context("proj_a"))).toEqual({
      instructions: defaultGuidance("proj_a"),
      skills: [],
      tools: [],
    });
    expect(await resolve(context("proj_b"))).toEqual({ instructions: null, skills: [], tools: [] });
    expect(await resolve(context("proj_a", "personal"))).toEqual({
      instructions: null,
      skills: [],
      tools: [],
    });
    const sideChat = makePluginAgentConfigurationContext({
      origin: { kind: "fork", pluginId: "side-chat" },
      project: { id: "proj_a" },
    });
    expect(await resolve(sideChat)).toEqual({ instructions: null, skills: [], tools: [] });
    await host.harness.behavior.runCli(["disable", "--project", "proj_a"]);
    expect(await resolve(context("proj_a"))).toEqual({ instructions: null, skills: [], tools: [] });
  });

  it("uses the replacement instruction and emits exactly one section after reload", async () => {
    const { host, context } = await setup();
    await host.harness.behavior.runCli(["enable", "--project", "proj_a"]);
    await host.harness.behavior.runCli([
      "prompt",
      "set",
      "--project",
      "proj_a",
      "--text",
      "Custom cleanup policy",
    ]);
    const result = await host.harness.behavior.resolveAgentConfiguration(context("proj_a"));
    expect(result.instructions).toBe("Custom cleanup policy");
    const replacement = await host.harness.lifecycle.reload(plugin);
    hosts.pop();
    hosts.push(replacement.harness);
    const resolved = await replacement.harness.behavior.resolveAgentConfiguration(
      context("proj_a"),
    );
    expect(resolved).toEqual({ instructions: "Custom cleanup policy", skills: [], tools: [] });
    await replacement.harness.behavior.runCli(["prompt", "reset", "--project", "proj_a"]);
    const result2 = await replacement.harness.behavior.resolveAgentConfiguration(context("proj_a"));
    const defaultText = result2.instructions ?? "";
    expect(defaultText).toBe(defaultGuidance("proj_a"));
    expect(defaultText.match(/Code Cleanup for BB project/gu)).toHaveLength(1);
  });
});
