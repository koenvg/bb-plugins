import { cliCommand, defineCli } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { openProjectSettings } from "./project-settings";
import { defaultGuidance } from "./guidance";
import { projectConfiguration, notifySettings } from "./configuration";
import { settingsContract } from "./rpc";

const projectOption = {
  project: { description: "Standard BB project ID", required: true, type: "string" },
} as const;

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const defaults = bb.settings.define({
    enableByDefault: {
      default: false,
      description:
        "Includes new standard projects. Explicit project choices stay unchanged. This does not turn the BB plugin on or off.",
      label: "Enable for projects without an override",
      type: "boolean",
    },
  });
  let enableByDefault = (await defaults.get()).enableByDefault;
  defaults.onChange((next) => {
    enableByDefault = next.enableByDefault;
    notifySettings(bb, { kind: "default" });
  });
  const settings = openProjectSettings(bb);

  bb.agents.configure(({ project, origin }) => {
    if (project.kind !== "standard" || !project.id || origin.pluginId === "side-chat") {
      return { skills: [], tools: [] };
    }
    const state = settings.get(project.id, enableByDefault);
    if (!state.enabled) {
      return { skills: [], tools: [] };
    }
    return { instructions: state.prompt ?? defaultGuidance(project.id), skills: [], tools: [] };
  });

  const configuration = projectConfiguration(bb, settings, () => enableByDefault);
  bb.rpc.register(settingsContract, {
    getProject: ({ projectId }) => configuration.getProject(projectId),
    listProjectSummaries: () => configuration.listProjectSummaries(),
    listProjects: () => configuration.listProjects(),
    setEnablement: ({ projectId, enabledOverride }) =>
      configuration.setEnablement(projectId, enabledOverride),
    setPrompt: ({ projectId, prompt, expectedPrompt }) =>
      configuration.setPrompt(projectId, prompt, { prompt: expectedPrompt }),
  });

  bb.cli.register(
    defineCli({
      commands: Object.fromEntries([
        [
          "enable",
          cliCommand({
            options: projectOption,
            async run({ options }) {
              await configuration.setEnablement(options.project, true);
              return { exitCode: 0, stdout: `Enabled Code Cleanup for ${options.project}.` };
            },
            summary: "Enable guidance for one project",
          }),
        ],
        [
          "disable",
          cliCommand({
            options: projectOption,
            async run({ options }) {
              await configuration.setEnablement(options.project, false);
              return { exitCode: 0, stdout: `Disabled Code Cleanup for ${options.project}.` };
            },
            summary: "Disable guidance for one project (keep its prompt override)",
          }),
        ],
        [
          "enablement reset",
          cliCommand({
            options: projectOption,
            async run({ options }) {
              await configuration.setEnablement(options.project, null);
              return {
                exitCode: 0,
                stdout: `Code Cleanup for ${options.project} now follows the default.`,
              };
            },
            summary: "Use the saved default for one project (keep its custom prompt)",
          }),
        ],
        [
          "show",
          cliCommand({
            options: projectOption,
            async run({ options }) {
              const state = await configuration.getProject(options.project);
              return {
                exitCode: 0,
                stdout: `${options.project}: ${state.enabled ? "enabled" : "disabled"}; prompt: ${state.prompt === null ? "default" : "custom"}; enablement: ${state.enabledOverride === null ? "default" : "project override"}`,
              };
            },
            summary: "Show project enablement and prompt source",
          }),
        ],
        [
          "prompt set",
          cliCommand({
            options: {
              ...projectOption,
              text: {
                description: "Nonblank instruction text (up to 4096 characters)",
                required: true,
                stdin: true,
                type: "string",
              },
            },
            async run({ options }) {
              await configuration.setPrompt(options.project, options.text);
              return { exitCode: 0, stdout: `Saved custom guidance for ${options.project}.` };
            },
            summary: "Replace this project's guidance with custom text",
          }),
        ],
        [
          "prompt reset",
          cliCommand({
            options: projectOption,
            async run({ options }) {
              await configuration.setPrompt(options.project, null);
              return { exitCode: 0, stdout: `Restored default guidance for ${options.project}.` };
            },
            summary: "Restore the default guidance for one project",
          }),
        ],
      ]),
      name: "code-cleanup",
      summary: "Manage project-scoped Code Cleanup guidance",
    }),
  );
}
