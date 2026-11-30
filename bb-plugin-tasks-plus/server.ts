import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { createStore, registerTasksApi } from "./api";
import { registerAttachments } from "./attachments";
import { registerTasksCli } from "./cli";
import { registerDelegation } from "./delegate";
import { registerLifecycle } from "./lifecycle";
import { registerMentions } from "./mentions";
import { createWebhooks } from "./webhooks";
import { registerWebhookSettings } from "./webhooks/settings-rpc";

const TASKS_PLUGIN_NAME = "Tasks";
export const TASKS_PLUGIN_VERSION = "0.1.2";

const tasksRpcContract = defineRpcContract({
  ping: {
    input: z.null(),
    output: z.object({ ok: z.literal(true), version: z.string() }),
  },
});

const statusPayload = function statusPayload() {
  return { name: TASKS_PLUGIN_NAME, version: TASKS_PLUGIN_VERSION };
};

export const registerTasks = async function registerTasks(bb: BbPluginApi) {
  bb.log.info(`${TASKS_PLUGIN_NAME} ${TASKS_PLUGIN_VERSION} loaded`);

  const store = createStore(bb);
  const webhooks = await createWebhooks(bb);
  bb.onDispose(webhooks.dispose);
  registerWebhookSettings(bb, store, webhooks);
  registerTasksApi(bb, store, webhooks);
  registerAttachments(bb, store.tasks);
  registerTasksCli(bb, store, statusPayload(), webhooks);
  registerDelegation(bb, store);
  registerMentions(bb, store);
  await registerLifecycle(bb, store);

  bb.rpc.register(tasksRpcContract, {
    ping(): { ok: true; version: string } {
      return { ok: true, version: TASKS_PLUGIN_VERSION };
    },
  });
};

export default function plugin(bb: BbPluginApi) {
  return Promise.try(() => {
    return registerTasks(bb);
  });
}
