import { defineCli } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { registerHandlers } from "../api";
import type { TasksApiStore } from "../api";
import { attachmentCommands } from "./attachments";
import type { PluginStatus } from "./common";
import { delegationCommands } from "./delegation";
import { labelCommands } from "./labels";
import { presetCommands } from "./presets";
import { projectCommands } from "./projects";
import { pullRequestCommands } from "./pull-requests";
import { taskCommands } from "./tasks";
import { workspaceCommands } from "./workspace";
import type { Webhooks } from "../webhooks";
import { webhookCommands } from "./webhooks";

export const registerTasksCli = function registerTasksCli(
  bb: BbPluginApi,
  store: TasksApiStore,
  status: PluginStatus,
  webhooks?: Webhooks,
): void {
  const domain = registerHandlers(bb, store, webhooks);
  const workspace = workspaceCommands(domain, status);
  bb.cli.register(
    defineCli({
      commands: {
        status: workspace.status,
        ...projectCommands(bb, store, domain),
        ...taskCommands(bb, store, domain),
        ...labelCommands(domain),
        ...attachmentCommands(bb, store, domain),
        ...presetCommands(domain),
        ...delegationCommands(bb, store, domain),
        ...pullRequestCommands(domain),
        ...(webhooks ? webhookCommands(bb, domain, webhooks) : {}),
        "seed-demo": workspace["seed-demo"],
      },
      description:
        "Tasks are addressed by key (ABC-12) or ULID. --project takes a tracker project prefix or id, never a bb project id (proj_...).",
      name: "tasks",
      summary: "Create and manage task-tracker projects, tasks, labels",
    }),
  );
};
