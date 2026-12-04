import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import type { Task } from "../../shared/contract.js";
import { makeTask } from "../../test-fixtures.js";

const noop = function noop() {
  // ResizeObserver stub for jsdom tests.
};

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  };
}

export const app = await loadPluginApp(() => import("../../app"));

export const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
export const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT1";

export const project = {
  color: "blue",
  createdAt: "2026-07-15T00:00:00.000Z",
  folderId: null,
  id: PROJECT_ID,
  linkedBbProjectId: null,
  name: "Tasks Plugin",
  nextTaskNumber: 5,
  prefix: "TSK",
};

export const createdTask = function createdTask(input: Record<string, unknown>): Task {
  return makeTask({
    description: String(input.description ?? ""),
    dueDate: (input.dueDate as string | null) ?? null,
    id: TASK_ID,
    key: "TSK-5",
    labelIds: (input.labelIds as string[]) ?? [],
    number: 5,
    parentTaskId: (input.parentTaskId as string | null) ?? null,
    position: 1,
    priority: (input.priority as Task["priority"]) ?? "none",
    projectId: PROJECT_ID,
    status: (input.status as Task["status"]) ?? "backlog",
    title: String(input.title),
  });
};
