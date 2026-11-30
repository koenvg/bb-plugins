import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const projectInput = z.strictObject({ projectId: z.string().min(1) });
const projectState = z.strictObject({
  effectivePrompt: z.string(),
  enableByDefault: z.boolean(),
  enabled: z.boolean(),
  enabledOverride: z.boolean().nullable(),
  projectId: z.string().min(1),
  prompt: z.string().nullable(),
});
const projectSummary = z.strictObject({
  enabled: z.boolean(),
  enabledOverride: z.boolean().nullable(),
  id: z.string().min(1),
  name: z.string(),
  promptSource: z.enum(["custom", "default"]),
});
export const settingsContract = defineRpcContract({
  getProject: { input: projectInput, output: projectState },
  listProjectSummaries: {
    input: z.strictObject({}),
    output: z.array(projectSummary),
  },
  listProjects: {
    input: z.strictObject({}),
    output: z.array(z.strictObject({ id: z.string().min(1), name: z.string() })),
  },
  setEnablement: {
    input: z.strictObject({
      enabledOverride: z.boolean().nullable(),
      projectId: z.string().min(1),
    }),
    output: projectState,
  },
  setPrompt: {
    input: z.strictObject({
      expectedPrompt: z.string().nullable(),
      projectId: z.string().min(1),
      prompt: z
        .string()
        .max(4096)
        .refine((text) => text.trim() !== "", "Prompt must be nonblank")
        .nullable(),
    }),
    output: z.discriminatedUnion("status", [
      z.strictObject({ state: projectState, status: z.literal("saved") }),
      z.strictObject({ state: projectState, status: z.literal("conflict") }),
    ]),
  },
});
export type SettingsContract = typeof settingsContract;
export type ProjectState = z.infer<typeof projectState>;
export type ProjectSummary = z.infer<typeof projectSummary>;
export interface ProjectChoice {
  id: string;
  name: string;
}
export type PromptResult = z.infer<typeof settingsContract.setPrompt.output>;
