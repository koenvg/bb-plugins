import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput, requireFixture } from "../test-fixtures";
import { tasksRpcContract } from "../shared/contract";
import type { Task, TaskDependencyRef } from "../shared/contract";
import "./preview.css";

const params = new URLSearchParams(location.search);
const relations = params.get("relations");
const populated = relations === "mixed" || relations === "task-only";
const hasCreator = relations !== "task-only";
let creatorArchived = false;
const openTask = makeTask({
  id: "01HZZZZZZZZZZZZZZZZZZZZZT2",
  key: "CRT-2",
  number: 2,
  title: "Approve workspace access",
});
const resolvedTask = makeTask({
  id: "01HZZZZZZZZZZZZZZZZZZZZZT3",
  key: "CRT-3",
  number: 3,
  status: "done",
  title: "Confirm rollback coverage",
});
const dependencyRef = function dependencyRef({ id, key, title, status }: Task): TaskDependencyRef {
  return { id, key, status, title };
};
const creatorId = params.has("long")
  ? `thr_creator_${"full_saved_identifier_".repeat(5)}`
  : "thr_creator";
const creatorTitle = params.has("long")
  ? "Release readiness review for the shared workspace permissions migration and rollback checks across existing environments ".repeat(
      3,
    )
  : "Creator review thread";
const app = await loadPluginApp(() => import("../app"));
let task = makeTask({
  blocked: populated,
  blockedBy: populated ? [dependencyRef(openTask), dependencyRef(resolvedTask)] : [],
  createdByThreadId: hasCreator ? creatorId : null,
  key: "CRT-1",
  openBlockerCount: Number(populated),
  status: "backlog",
  title: "Creator-thread follow-up",
});
const child = makeTask({
  blocked: true,
  blockedBy: [dependencyRef(openTask)],
  createdByThreadId: creatorId,
  id: "01HZZZZZZZZZZZZZZZZZZZZZT4",
  key: "CRT-4",
  number: 4,
  openBlockedCount: 1,
  openBlockerCount: 1,
  parentTaskId: task.id,
  status: "backlog",
  title: "Verify workspace permissions before release",
});
const downstreamTask = makeTask({
  blocked: true,
  blockedBy: [dependencyRef(child)],
  id: "01HZZZZZZZZZZZZZZZZZZZZZT5",
  key: "CRT-5",
  number: 5,
  openBlockerCount: 1,
  status: "backlog",
  title: "Publish release checklist",
});
child.blocks = [dependencyRef(downstreamTask)];
openTask.blocks = [dependencyRef(task), dependencyRef(child)];
openTask.openBlockedCount = 2;
resolvedTask.blocks = [dependencyRef(task)];
resolvedTask.openBlockedCount = 0;
const tasks = () => (populated ? [task, openTask, resolvedTask, child, downstreamTask] : [task]);
const project = {
  color: "blue",
  createdAt: task.createdAt,
  folderId: null,
  id: task.projectId,
  linkedBbProjectId: null,
  name: "Creator fixture",
  nextTaskNumber: populated ? 6 : 2,
  prefix: "CRT",
};
let completionAttempts = 0;
const updateStatus = function updateStatus(status: typeof task.status | undefined) {
  if (
    status === "done" &&
    params.has("completion-unavailable") &&
    (completionAttempts += 1) === 1
  ) {
    return {
      error: {
        code: "task_pr_unavailable",
        message: "Could not inspect attached thread pull requests",
      },
      ok: false,
    };
  }
  task = { ...task, status: status ?? task.status };
  requireFixture(
    document.querySelector("#stored-status"),
    'document.getElementById("stored-status")',
  ).textContent = task.status;
  return { ok: true, task };
};
const initialSubPath = (() => {
  if (params.has("board")) {
    return `${project.id}?view=board`;
  }
  if (params.has("list")) {
    return params.has("project") ? project.id : "all";
  }
  return "task/CRT-1";
})();
const slot = renderSlot(
  requireFixture(app.navPanels[0], "app.navPanels[0]"),
  {
    subPath: initialSubPath,
  },
  {
    rpc: {
      boardMove: (raw) => updateStatus(tasksRpcContract.boardMove.input.parse(raw).status),
      getTask: (raw) => ({
        task: tasks().find((entry) => entry.id === rpcInput(raw).taskId) ?? null,
      }),
      getTaskByKey: (raw) => ({
        task: tasks().find((entry) => entry.key === rpcInput(raw).taskKey) ?? null,
      }),
      listAttachments: () => ({ attachments: [] }),
      listBbProjects: () => ({ bbProjects: [] }),
      listFolders: () => ({ folders: [] }),
      listLabels: () => ({ labels: [] }),
      listPresets: () => ({ presets: [] }),
      listProjects: () => ({ projects: [project] }),
      listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
      listTaskThreads: () => ({ taskThreads: [] }),
      listTasks: (raw) => {
        const { parentTaskId } = rpcInput(raw);
        return {
          nextCursor: null,
          tasks: tasks().filter((entry) => !parentTaskId || entry.parentTaskId === parentTaskId),
        };
      },
      updateTask: (raw) => updateStatus(tasksRpcContract.updateTask.input.parse(raw).status),
    },
    sdk: {
      threads: {
        get: (input) =>
          Promise.try(({ threadId }) => {
            if (threadId !== creatorId || params.has("unavailable")) {
              throw new Error("Creator unavailable");
            }
            return {
              activeBackgroundAgentCount: 0,
              archivedAt: creatorArchived ? 1 : null,
              canEditMessages: true,
              canRestoreEnvironment: false,
              canSpawnChild: false,
              createdAt: 1,
              deletedAt: null,
              environmentId: null,
              failedTurn: null,
              id: creatorId,
              lastReadAt: null,
              latestAttentionAt: 1,
              lifecycleOwnerThreadId: null,
              originKind: null,
              originPluginId: null,
              parentNotifications: "auto",
              parentThreadId: null,
              pinnedAt: null,
              projectId: "proj_creator_fixture",
              providerId: "fixture",
              queuedMessageCount: 0,
              runtime: { displayStatus: "idle", failure: null },
              sectionId: null,
              sourceThreadId: null,
              status: "idle",
              title: params.has("fallback") ? " " : creatorTitle,
              titleFallback: params.has("fallback") ? "Creator fallback title" : null,
              updatedAt: 1,
              visibility: "visible",
              workEnvironmentIds: [],
            };
          }, input),
      },
    },
  },
);
const setCreatorArchived = (blocked: boolean) => async () => {
  creatorArchived = !blocked;
  await slot.behavior.emitRealtime("tasks:changed", {
    projectId: task.projectId,
    taskId: task.id,
  });
};
for (const [id, blocked] of [
  ["archive-creator", false],
  ["unarchive-creator", true],
] as const) {
  requireFixture(document.querySelector(`#${id}`), "document.getElementById(id)").addEventListener(
    "click",
    setCreatorArchived(blocked),
  );
}
document.addEventListener("click", () => {
  requireFixture(
    document.querySelector("#host-navigation"),
    'document.getElementById("host-navigation")',
  ).textContent = JSON.stringify(slot.inspection.navigateCalls);
});
