import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TasksAppShell } from "./shell/app-shell.js";
import { useTasksBadge } from "./shell/sidebar-accessory.js";
import { ticketTab } from "./shell/ticket-panel.js";
import { TaskDirectiveCard, TaskEmbedPanel } from "./views/embed/index.js";
import { TASKS_COMMANDS } from "./shell/commands.js";
import { threadTaskAction } from "./views/thread-header/index.js";
import { WebhookSettingsSection } from "./webhooks/settings-section.js";

export default definePluginApp((app) => {
  app.slots.settingsSection({ component: WebhookSettingsSection, id: "webhooks" });
  app.slots.navPanel({
    component: TasksAppShell,
    experimental_useBadge: useTasksBadge,
    icon: "ListTodo",
    id: "tasks",
    path: "tasks",
    title: "Tasks",
  });
  app.slots.experimental_tab(ticketTab);
  app.slots.experimental_tab({
    availability: "action",
    component: TaskEmbedPanel,
    context: { kind: "thread" },
    icon: "ListTodo",
    id: "task",
    title: "Task",
  });
  app.slots.experimental_threadAction(threadTaskAction);
  app.slots.messageDirective({ component: TaskDirectiveCard, id: "task" });
  for (const command of TASKS_COMMANDS) {
    app.commands.register(command);
  }
});
