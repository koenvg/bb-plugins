import { createContext, useContext, useMemo } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { useTasksSession } from "../views/detail/task-session.js";

export const PANEL_PATH = "tasks";

export type TaskViewMode = "list" | "board";

export type TasksRoute =
  | { kind: "entry" }
  | { kind: "all"; taskKey?: string }
  | { kind: "active"; taskKey?: string }
  | { kind: "manage" }
  | { kind: "stats"; projectId?: string }
  | {
      kind: "project";
      projectId: string;
      view: TaskViewMode | null;
      taskKey?: string;
    }
  | { kind: "task"; taskKey: string };

export type ResolvedTasksRoute =
  | Exclude<TasksRoute, { kind: "project" }>
  | {
      kind: "project";
      projectId: string;
      view: TaskViewMode;
      taskKey?: string;
    };

export const isBrowseRoute = function isBrowseRoute(
  route: ResolvedTasksRoute,
): route is Extract<ResolvedTasksRoute, { kind: "all" | "active" | "project" }> {
  return route.kind === "all" || route.kind === "active" || route.kind === "project";
};

const decodeSegment = function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const parseTasksRoute = function parseTasksRoute(rawSubPath: string): TasksRoute {
  const subPath = rawSubPath.split("/").map(decodeSegment).join("/");
  const queryIndex = subPath.indexOf("?");
  const path = queryIndex === -1 ? subPath : subPath.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : subPath.slice(queryIndex + 1);
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const [head] = segments;
  if (head === undefined) {
    return { kind: "entry" };
  }
  const params = new URLSearchParams(query);
  const taskKey = params.get("task")?.trim().toUpperCase();
  const selection = taskKey ? { taskKey } : {};
  if (head === "all") {
    return { kind: "all", ...selection };
  }
  if (head === "active") {
    return { kind: "active", ...selection };
  }
  if (head === "manage") {
    return { kind: "manage" };
  }
  if (head === "stats") {
    const projectId = params.get("project")?.trim();
    return { kind: "stats", ...(projectId ? { projectId } : {}) };
  }
  if (head === "task") {
    const [, routeTaskKey] = segments;
    if (routeTaskKey !== undefined) {
      return { kind: "task", taskKey: routeTaskKey };
    }
    return { kind: "all" };
  }
  const view = new URLSearchParams(query).get("view");
  return {
    kind: "project",
    projectId: head,
    view: view === "board" || view === "list" ? view : null,
    ...(view === "board" ? {} : selection),
  };
};

export const tasksRouteToSubPath = function tasksRouteToSubPath(route: TasksRoute): string {
  if (route.kind === "entry") {
    return "";
  }
  if (route.kind === "manage") {
    return "manage";
  }
  if (route.kind === "task") {
    return `task/${route.taskKey}`;
  }
  if (route.kind === "stats") {
    const query = new URLSearchParams();
    if (route.projectId) {
      query.set("project", route.projectId);
    }
    return query.size ? `stats?${query}` : "stats";
  }
  const query = new URLSearchParams();
  if (route.kind === "project" && route.view !== null) {
    query.set("view", route.view);
  }
  if (route.taskKey && !(route.kind === "project" && route.view === "board")) {
    query.set("task", route.taskKey);
  }
  const path = route.kind === "project" ? route.projectId : route.kind;
  return query.size ? `${path}?${query}` : path;
};

/** Only embedded task links are adapted; every other destination keeps host navigation. */
export const TaskLinkNavigationContext = createContext<((taskKey: string) => void) | null>(null);

export interface TasksNavigation {
  go: (route: TasksRoute, options?: { replace?: boolean }) => void;
}

export const useTasksNavigation = function useTasksNavigation(): TasksNavigation {
  const navigate = useBbNavigate();
  const transition = useTasksSession();
  const openTask = useContext(TaskLinkNavigationContext);
  return useMemo(
    () => ({
      go: (route, options) => {
        if (route.kind === "task" && openTask) {
          openTask(route.taskKey);
          return;
        }
        const commit = () =>
          navigate.toPluginPanel(PANEL_PATH, {
            subPath: tasksRouteToSubPath(route),
            ...(options?.replace ? { replace: true } : {}),
          });
        if (transition) {
          void transition.request(commit);
        } else {
          commit();
        }
      },
    }),
    [navigate, transition, openTask],
  );
};

export const openTaskInSidePanel = function openTaskInSidePanel(
  navigate: ReturnType<typeof useBbNavigate>,
  panel: ExperimentalPanelController,
  taskKey: string,
): void {
  const opened = panel.openTab({
    params: { taskKey },
    tab: { availability: "action", context: { kind: "thread" }, id: "task" },
    title: taskKey,
  });
  if (opened === false) {
    navigate.toPluginPanel(PANEL_PATH, {
      subPath: tasksRouteToSubPath({ kind: "task", taskKey }),
    });
  }
};
