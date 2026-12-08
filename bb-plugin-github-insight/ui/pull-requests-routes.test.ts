import { describe, expect, it } from "vitest";
import { parsePullRequestsRoute, pullRequestsRouteToSubPath } from "./pull-requests-routes";
import type { PullRequestsRoute } from "./pull-requests-routes";

describe("Pull Requests routes", () => {
  it.each<[string, PullRequestsRoute]>([
    ["", { kind: "list", selected: null }],
    ["pr/acme/api/15", { kind: "list", selected: { number: 15, owner: "acme", repo: "api" } }],
    ["review/acme/api/15", { kind: "review", number: 15, repo: "acme/api" }],
    ["prompts", { kind: "prompts" }],
    ["prompts/prj_api", { kind: "prompt", projectId: "prj_api" }],
    [
      "pr/acme/my%20repo/3",
      { kind: "list", selected: { number: 3, owner: "acme", repo: "my repo" } },
    ],
  ])("round-trips %j", (subPath, route) => {
    expect(parsePullRequestsRoute(subPath)).toEqual(route);
    expect(pullRequestsRouteToSubPath(route)).toBe(subPath);
  });

  it.each([
    "pr/acme/api",
    "pr/acme/api/0",
    "pr/acme/api/x",
    "pr/acme/api/15/extra",
    "other/a/b/1",
    "prompts/a/b",
  ])("falls back to the plain list for %j", (subPath) => {
    expect(parsePullRequestsRoute(subPath)).toEqual({ kind: "list", selected: null });
  });
});
