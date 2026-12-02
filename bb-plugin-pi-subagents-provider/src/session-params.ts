import { buildShellEnvOverrides } from "@get-bb/plugin-sdk-runtime/provider-bridge";
import type {
  DynamicTool,
  InstructionMode,
  ReasoningLevel,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";

type PiReasoningLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";

const toPiThinkingLevel = function toPiThinkingLevel(
  reasoningLevel: ReasoningLevel | undefined,
): PiReasoningLevel | undefined {
  switch (reasoningLevel) {
    case "none": {
      return "off";
    }
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max": {
      return reasoningLevel;
    }
    default: {
      return undefined;
    }
  }
};

interface PiSessionOptions {
  model?: string | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  serviceTier?: string | undefined;
  instructions?: string | undefined;
  envVars?: Record<string, string> | undefined;
}

interface BuildPiSessionParamsArgs {
  threadId: string;
  cwd: string;
  options: PiSessionOptions;
  instructionMode: InstructionMode;
  dynamicTools?: readonly DynamicTool[] | undefined;
  additionalSkillPaths?: readonly string[] | undefined;
}

export interface PiSessionParams {
  additionalSkillPaths?: readonly string[];
  appendSystemPrompt?: string;
  baseInstructions?: string;
  cwd: string;
  dynamicTools?: readonly DynamicTool[];
  model?: string;
  shellEnvOverrides: Record<string, string>;
  thinkingLevel?: PiReasoningLevel;
  serviceTier?: string;
}

export interface PiTurnOptions {
  model: string | undefined;
  thinkingLevel: PiReasoningLevel | undefined;
  serviceTier: string;
}

export const buildPiTurnOptions = function buildPiTurnOptions(
  options: PiSessionOptions,
): PiTurnOptions {
  return {
    model: options.model || undefined,
    serviceTier: options.serviceTier ?? "default",
    thinkingLevel: toPiThinkingLevel(options.reasoningLevel),
  };
};

export const buildPiSessionParams = function buildPiSessionParams(
  args: BuildPiSessionParamsArgs,
): PiSessionParams {
  const instructions = args.options.instructions?.trim();
  const instructionField =
    args.instructionMode === "replace" ? "baseInstructions" : "appendSystemPrompt";
  const thinkingLevel = toPiThinkingLevel(args.options.reasoningLevel);
  return {
    cwd: args.cwd,
    serviceTier: args.options.serviceTier ?? "default",
    shellEnvOverrides: {
      BB_THREAD_ID: args.threadId,
      ...buildShellEnvOverrides(args.options.envVars),
    },
    ...(instructions ? { [instructionField]: instructions } : {}),
    ...(args.options.model ? { model: args.options.model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(args.dynamicTools && args.dynamicTools.length > 0
      ? { dynamicTools: args.dynamicTools }
      : {}),
    ...(args.additionalSkillPaths && args.additionalSkillPaths.length > 0
      ? { additionalSkillPaths: [...args.additionalSkillPaths] }
      : {}),
  };
};
