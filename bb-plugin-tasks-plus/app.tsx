import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TasksAppShell } from "./shell/app-shell.js";
import { useTasksBadge } from "./shell/sidebar-accessory.js";
import { ticketTab } from "./shell/ticket-panel.js";
import { TaskDirectiveCard, TaskEmbedPanel } from "./views/embed/index.js";
import { TASKS_COMMANDS } from "./shell/commands.js";
import { threadTaskAction } from "./views/thread-header/index.js";
import { WebhookSettingsSection } from "./webhooks/settings-section.js";

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "webhooks", component: WebhookSettingsSection });
  app.slots.navPanel({
    id: "tasks",
    title: "Tasks",
    icon: "ListTodo",
    path: "tasks",
    component: TasksAppShell,
    experimental_useBadge: useTasksBadge,
  });
  app.slots.experimental_tab(ticketTab);
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "task",
    title: "Task",
    icon: "ListTodo",
    component: TaskEmbedPanel,
  });
  app.slots.experimental_threadAction(threadTaskAction);
  app.slots.messageDirective({ id: "task", component: TaskDirectiveCard });
  for (const command of TASKS_COMMANDS) {
    app.commands.register(command);
  }
});
