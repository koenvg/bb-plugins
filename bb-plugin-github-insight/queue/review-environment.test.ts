import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { isSharedEnvironment } from "./review-environment";

type Environment = NewThreadRequest["environment"];

const provider = (environmentProviderId: string): Environment => ({
  environmentProviderId,
  inputs: {},
  type: "provider",
});

describe("isSharedEnvironment", () => {
  it.each<[string, Environment]>([
    ["reuse", { environmentId: "env_1", type: "reuse" }],
    ["project-default", { type: "project-default" }],
    ["host unmanaged", { type: "host", workspace: { path: null, type: "unmanaged" } }],
    ["host personal", { type: "host", workspace: { type: "personal" } }],
    ["project-checkout provider", provider("project-checkout")],
    ["personal-workspace provider", provider("personal-workspace")],
  ])("is shared for %s", (_, environment) => {
    expect(isSharedEnvironment(environment)).toBe(true);
  });

  it.each<[string, Environment]>([
    [
      "host managed-worktree",
      { type: "host", workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" } },
    ],
    ["git-worktree provider", provider("git-worktree")],
    ["unknown provider", provider("remote-sandbox")],
  ])("is not shared for %s", (_, environment) => {
    expect(isSharedEnvironment(environment)).toBe(false);
  });
});
