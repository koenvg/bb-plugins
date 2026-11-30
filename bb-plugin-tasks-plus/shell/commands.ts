import type { PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
import { canRunTasksCommand, openTasksPanel, sendPanelIntent } from "./command-bridge.js";
import { canRunTaskDetailAction, runTaskDetailAction } from "./task-detail-commands.js";
import type { TaskDetailAction } from "./task-detail-commands.js";

export const TASK_DETAIL_COMMANDS = [
  { action: "status", id: "task-change-status", title: "Tasks: Change status" },
  { action: "priority", id: "task-set-priority", title: "Tasks: Set priority" },
  { action: "dueDate", id: "task-set-due-date", title: "Tasks: Set due date" },
  { action: "labels", id: "task-edit-labels", title: "Tasks: Edit labels" },
  {
    action: "linkedProject",
    id: "task-change-linked-bb-project",
    title: "Tasks: Change linked BB project",
  },
  { action: "dispatch", id: "task-dispatch", title: "Tasks: Dispatch task..." },
  { action: "previous", id: "task-previous", title: "Tasks: Previous task" },
  { action: "next", id: "task-next", title: "Tasks: Next task" },
  { action: "back", id: "task-back", title: "Tasks: Back" },
] as const satisfies readonly { id: string; title: string; action: TaskDetailAction }[];

export const TASKS_COMMANDS: readonly PluginCommandRegistration[] = [
  {
    id: "new-task",
    isAvailable: canRunTasksCommand,
    run: () => sendPanelIntent("new-task"),
    title: "Tasks: New task",
  },
  {
    id: "go-all",
    isAvailable: canRunTasksCommand,
    run: () => openTasksPanel("all"),
    title: "Tasks: Go to All tasks",
  },
  {
    id: "go-active",
    isAvailable: canRunTasksCommand,
    run: () => openTasksPanel("active"),
    title: "Tasks: Go to Active tasks",
  },
  {
    id: "go-manage",
    isAvailable: canRunTasksCommand,
    run: () => openTasksPanel("manage"),
    title: "Tasks: Go to Manage",
  },
  {
    id: "show-shortcuts",
    isAvailable: canRunTasksCommand,
    run: () => sendPanelIntent("help"),
    title: "Tasks: Show keyboard shortcuts",
  },
  {
    id: "switch-project",
    isAvailable: canRunTasksCommand,
    run: () => sendPanelIntent("switch-project"),
    title: "Tasks: Switch project",
  },
  ...TASK_DETAIL_COMMANDS.map(({ id, title, action }) => ({
    id,
    isAvailable: () => canRunTaskDetailAction(action),
    run: () => runTaskDetailAction(action),
    title,
  })),
];
