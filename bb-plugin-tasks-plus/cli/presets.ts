import { cliCommand } from "@get-bb/plugin-sdk";
import {
  tasksRpcContract,
  presetReasoningLevelSchema,
  PRESET_PERMISSION_MODES,
} from "../shared/contract";
import type { Preset } from "../shared/contract";
import { orderedCliFields, JSON_OPTION, CliError, guard, groupCommand } from "./common";
import type { TasksDomain } from "./common";
import { listPresets, resolvePreset, resolveMachineId } from "./boundary";
import { detail, table } from "./format";

const PRESET_ENVIRONMENTS = ["project-default", "worktree"] as const;

const presetEnvironmentLabel = function presetEnvironmentLabel(preset: Preset): string {
  return preset.environmentKind === "new-worktree" ? "worktree" : "project-default";
};

const presetEnvironmentKind = function presetEnvironmentKind(
  value: (typeof PRESET_ENVIRONMENTS)[number] | undefined,
  fallback: Preset["environmentKind"],
): Preset["environmentKind"] {
  if (value === undefined) {
    return fallback;
  }
  return value === "worktree" ? "new-worktree" : "project-default";
};

const presetServiceTier = function presetServiceTier(
  value: string | undefined,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value === "none" ? null : value;
};

const validatePresetTargetOptions = function validatePresetTargetOptions(input: {
  environmentKind: Preset["environmentKind"];
  baseBranch: string | undefined;
  machine: string | undefined;
}): void {
  if (input.environmentKind === "new-worktree") {
    return;
  }
  if (input.baseBranch !== undefined) {
    throw new CliError("--base-branch requires --environment worktree");
  }
  if (input.machine !== undefined) {
    throw new CliError("--machine requires --environment worktree");
  }
};

export const presetCommands = function presetCommands(domain: TasksDomain) {
  return orderedCliFields([
    [
      "preset",
      groupCommand("preset", "List, show, create, update, or delete dispatch presets", [
        ["list", "List dispatch presets"],
        ["show", "Show one preset"],
        ["create", "Create a preset"],
        ["update", "Update a preset"],
        ["delete", "Delete a preset"],
      ]),
    ],
    [
      "preset list",
      cliCommand({
        options: { json: JSON_OPTION },
        run(input) {
          return guard(async () => {
            const presets = await listPresets(domain);
            return input.options.json
              ? JSON.stringify({ presets })
              : table(
                  [
                    "NAME",
                    "PROVIDER",
                    "MODEL",
                    "REASONING",
                    "SERVICE TIER",
                    "PERMISSION",
                    "ENVIRONMENT",
                    "BASE BRANCH",
                    "MACHINE",
                    "BUILTIN",
                    "ID",
                  ],
                  presets.map((preset) => [
                    preset.name,
                    preset.providerId,
                    preset.modelId,
                    preset.reasoningLevel,
                    preset.serviceTier ?? "-",
                    preset.permissionMode,
                    presetEnvironmentLabel(preset),
                    preset.baseBranch ?? "-",
                    preset.machineId ?? "-",
                    preset.builtin ? "yes" : "no",
                    preset.id,
                  ]),
                  "No presets.",
                );
          });
        },
        summary: "List dispatch presets",
      }),
    ],
    [
      "preset show",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [
          {
            description: "Preset name (case-insensitive) or its ULID",
            name: "name-or-id",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const preset = resolvePreset(
              await listPresets(domain),
              input.positionals["name-or-id"],
            );
            return input.options.json
              ? JSON.stringify({ preset })
              : detail([
                  ["Name", preset.name],
                  ["Provider", preset.providerId],
                  ["Model", preset.modelId],
                  ["Reasoning", preset.reasoningLevel],
                  ["Service tier", preset.serviceTier ?? "-"],
                  ["Permission", preset.permissionMode],
                  ["Environment", presetEnvironmentLabel(preset)],
                  ["Base branch", preset.baseBranch ?? "-"],
                  ["Machine", preset.machineId ?? "-"],
                  ["Instructions", preset.instructions || "-"],
                  ["Built in", preset.builtin ? "yes" : "no"],
                  ["ID", preset.id],
                ]);
          });
        },
        summary: "Show one dispatch preset",
      }),
    ],
    [
      "preset create",
      cliCommand({
        options: orderedCliFields([
          [
            "name",
            {
              description: "Preset name shown in dispatch menus",
              required: true,
              type: "string",
            },
          ],
          [
            "provider",
            {
              description: "Provider id such as codex or claude-code",
              placeholder: "id",
              required: true,
              type: "string",
            },
          ],
          [
            "model",
            {
              description: "Model id as the provider spells it",
              placeholder: "id",
              required: true,
              type: "string",
            },
          ],
          [
            "reasoning",
            {
              description: "Reasoning level the provider supports",
              required: true,
              type: "enum",
              values: presetReasoningLevelSchema.options,
            },
          ],
          [
            "permission",
            {
              description: "Permission mode for the dispatched thread",
              required: true,
              type: "enum",
              values: PRESET_PERMISSION_MODES,
            },
          ],
          [
            "service-tier",
            {
              description: "Provider service tier id; none clears it",
              placeholder: "id",
              type: "string",
            },
          ],
          [
            "environment",
            {
              default: "project-default",
              description: "Where the thread runs; --base-branch and --machine require worktree",
              type: "enum",
              values: PRESET_ENVIRONMENTS,
            },
          ],
          [
            "base-branch",
            {
              description: "Branch new worktrees start from",
              placeholder: "branch",
              type: "string",
            },
          ],
          [
            "machine",
            {
              description: "Enrolled machine that hosts the worktree",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          [
            "instructions",
            {
              description: "Extra instructions prepended to every dispatch",
              placeholder: "text",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        run(input) {
          return guard(async () => {
            const environmentKind = presetEnvironmentKind(
              input.options.environment,
              "project-default",
            );
            const baseBranch = input.options["base-branch"];
            const { machine } = input.options;
            validatePresetTargetOptions({
              baseBranch,
              environmentKind,
              machine,
            });
            const result = tasksRpcContract.createPreset.output.parse(
              await domain.createPreset(
                tasksRpcContract.createPreset.input.parse({
                  baseBranch: baseBranch ?? null,
                  environmentKind,
                  instructions: input.options.instructions ?? "",
                  machineId: machine === undefined ? null : await resolveMachineId(domain, machine),
                  modelId: input.options.model,
                  name: input.options.name,
                  permissionMode: input.options.permission,
                  providerId: input.options.provider,
                  reasoningLevel: input.options.reasoning,
                  serviceTier: presetServiceTier(input.options["service-tier"]) ?? null,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify(result)
              : `Created preset ${result.preset.name}  ${result.preset.id}`;
          });
        },
        summary: "Create a dispatch preset",
      }),
    ],
    [
      "preset update",
      cliCommand({
        options: orderedCliFields([
          ["name", { description: "New preset name", type: "string" }],
          [
            "provider",
            {
              description: "Provider id such as codex or claude-code",
              placeholder: "id",
              type: "string",
            },
          ],
          [
            "model",
            {
              description: "Model id as the provider spells it",
              placeholder: "id",
              type: "string",
            },
          ],
          [
            "reasoning",
            {
              description: "Reasoning level the provider supports",
              type: "enum",
              values: presetReasoningLevelSchema.options,
            },
          ],
          [
            "permission",
            {
              description: "Permission mode for the dispatched thread",
              type: "enum",
              values: PRESET_PERMISSION_MODES,
            },
          ],
          [
            "service-tier",
            {
              description: "Provider service tier id; none clears it",
              placeholder: "id",
              type: "string",
            },
          ],
          [
            "environment",
            {
              description:
                "Where the thread runs; switching to project-default clears --base-branch and --machine",
              type: "enum",
              values: PRESET_ENVIRONMENTS,
            },
          ],
          [
            "base-branch",
            {
              description: "Branch new worktrees start from",
              placeholder: "branch",
              type: "string",
            },
          ],
          [
            "machine",
            {
              description: "Enrolled machine that hosts the worktree",
              placeholder: "id-or-name",
              type: "string",
            },
          ],
          [
            "instructions",
            {
              description: "Extra instructions prepended to every dispatch",
              placeholder: "text",
              type: "string",
            },
          ],
          ["json", JSON_OPTION],
        ]),
        positionals: [
          {
            description: "Preset name (case-insensitive) or its ULID",
            name: "name-or-id",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const preset = resolvePreset(
              await listPresets(domain),
              input.positionals["name-or-id"],
            );
            const environmentOption = input.options.environment;
            const environmentKind = presetEnvironmentKind(
              environmentOption,
              preset.environmentKind,
            );
            const baseBranch = input.options["base-branch"];
            const { machine } = input.options;
            validatePresetTargetOptions({
              baseBranch,
              environmentKind,
              machine,
            });
            let machineId: string | null | undefined;
            if (environmentOption !== undefined && environmentKind === "project-default") {
              machineId = null;
            } else if (machine !== undefined) {
              machineId = await resolveMachineId(domain, machine);
            }
            const result = tasksRpcContract.updatePreset.output.parse(
              await domain.updatePreset(
                tasksRpcContract.updatePreset.input.parse({
                  baseBranch:
                    environmentOption !== undefined && environmentKind === "project-default"
                      ? null
                      : baseBranch,
                  environmentKind: environmentOption === undefined ? undefined : environmentKind,
                  instructions: input.options.instructions,
                  machineId,
                  modelId: input.options.model,
                  name: input.options.name,
                  permissionMode: input.options.permission,
                  presetId: preset.id,
                  providerId: input.options.provider,
                  reasoningLevel: input.options.reasoning,
                  serviceTier: presetServiceTier(input.options["service-tier"]),
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify(result)
              : `Updated preset ${result.preset.name}  ${result.preset.id}`;
          });
        },
        summary: "Update a dispatch preset",
      }),
    ],
    [
      "preset delete",
      cliCommand({
        options: { json: JSON_OPTION },
        positionals: [
          {
            description: "Preset name (case-insensitive) or its ULID",
            name: "name-or-id",
            required: true,
          },
        ],
        run(input) {
          return guard(async () => {
            const preset = resolvePreset(
              await listPresets(domain),
              input.positionals["name-or-id"],
            );
            const result = tasksRpcContract.deletePreset.output.parse(
              await domain.deletePreset(
                tasksRpcContract.deletePreset.input.parse({
                  presetId: preset.id,
                }),
              ),
            );
            return input.options.json
              ? JSON.stringify({ ...result, preset })
              : `Deleted preset ${preset.name}`;
          });
        },
        summary: "Delete a dispatch preset",
      }),
    ],
  ]);
};
