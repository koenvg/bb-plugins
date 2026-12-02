import type { NewThreadRequest } from "@get-bb/plugin-sdk";

const SHARED_ENVIRONMENT_PROVIDERS: ReadonlySet<string> = new Set([
  "project-checkout",
  "personal-workspace",
]);

export const isSharedEnvironment = function isSharedEnvironment(
  environment: NewThreadRequest["environment"],
): boolean {
  if (environment.type === "reuse" || environment.type === "project-default") {
    return true;
  }
  if (environment.type === "host") {
    return environment.workspace.type !== "managed-worktree";
  }
  return SHARED_ENVIRONMENT_PROVIDERS.has(environment.environmentProviderId);
};
