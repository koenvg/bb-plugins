import { useMemo } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PullRequestRef } from "../core/pr-ref";

export const PANEL_PATH = "pull-requests";

export type PullRequestsRoute =
  | { kind: "list"; selected: PullRequestRef | null }
  | { kind: "review"; repo: string; number: number }
  | { kind: "prompts" }
  | { kind: "prompt"; projectId: string };

export const LIST_ROUTE: PullRequestsRoute = { kind: "list", selected: null };

const decodeSegment = function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const parsePullRequestsRoute = function parsePullRequestsRoute(
  subPath: string,
): PullRequestsRoute {
  const segments = subPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeSegment);
  const [head, owner, repo, number] = segments;
  if (head === "prompts" && segments.length === 1) {
    return { kind: "prompts" };
  }
  const [, projectId] = segments;
  if (head === "prompts" && segments.length === 2 && projectId !== undefined) {
    return { kind: "prompt", projectId };
  }
  if (
    segments.length === 4 &&
    owner !== undefined &&
    repo !== undefined &&
    number !== undefined &&
    /^[1-9]\d*$/u.test(number)
  ) {
    if (head === "review") {
      return { kind: "review", number: Number(number), repo: `${owner}/${repo}` };
    }
    if (head === "pr") {
      return { kind: "list", selected: { number: Number(number), owner, repo } };
    }
  }
  return LIST_ROUTE;
};

const prSubPath = function prSubPath(
  head: string,
  { owner, repo, number }: PullRequestRef,
): string {
  return `${head}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;
};

export const pullRequestsRouteToSubPath = function pullRequestsRouteToSubPath(
  route: PullRequestsRoute,
): string {
  if (route.kind === "list") {
    return route.selected === null ? "" : prSubPath("pr", route.selected);
  }
  if (route.kind === "prompts") {
    return "prompts";
  }
  if (route.kind === "prompt") {
    return `prompts/${encodeURIComponent(route.projectId)}`;
  }
  const [owner = "", repo = ""] = route.repo.split("/");
  return prSubPath("review", { number: route.number, owner, repo });
};

export const usePullRequestsNavigation = function usePullRequestsNavigation() {
  const navigate = useBbNavigate();
  return useMemo(
    () => ({
      go: (route: PullRequestsRoute) =>
        navigate.toPluginPanel(PANEL_PATH, { subPath: pullRequestsRouteToSubPath(route) }),
      toThread: (threadId: string) => navigate.toThread(threadId),
    }),
    [navigate],
  );
};
