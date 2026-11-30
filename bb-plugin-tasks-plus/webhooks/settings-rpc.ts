import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { WebhookError } from "./index";
import type { Webhooks } from "./index";
import { addInput, byId, renameInput, webhookRpcContract } from "./contract";
import type { WebhookActionError, WebhookSettings } from "./contract";

const failure = function failure(code: WebhookActionError) {
  return { code, ok: false } as const;
};

const action = async function action<T>(run: () => Promise<T>) {
  try {
    return { ok: true, ...(await run()) } as const;
  } catch (error) {
    return failure(error instanceof WebhookError ? error.code : "storage_error");
  }
};

export const registerWebhookSettings = function registerWebhookSettings(
  bb: BbPluginApi,
  store: TasksApiStore,
  webhooks: Webhooks,
) {
  bb.rpc.register(webhookRpcContract, {
    async addWebhook(input) {
      const parsed = addInput.safeParse(input);
      if (!parsed.success || !/^[Hh][Tt][Tt][Pp][Ss]:\/\//u.test(parsed.data.url)) {
        return failure("invalid_input");
      }
      const { scope, ...secret } = parsed.data;
      try {
        if (scope.kind === "tracker" && !store.tasks.getProject(scope.projectId)) {
          await webhooks.list();
          return failure("tracker_not_found");
        }
      } catch (error) {
        return failure(error instanceof WebhookError ? error.code : "storage_error");
      }
      return action(async () => ({
        endpoint: await webhooks.create(scope, JSON.stringify(secret)),
      }));
    },
    deleteWebhook(input) {
      return Promise.try(() => {
        const parsed = byId.safeParse(input);
        if (!parsed.success) {
          return failure("invalid_input");
        }
        return action(async () => ({ endpoint: await webhooks.delete(parsed.data.id) }));
      });
    },
    async listWebhooks(): Promise<WebhookSettings> {
      try {
        const endpoints = await webhooks.list();
        const trackers = store.tasks
          .listProjects()
          .map(({ id, prefix, name }) => ({ id, name, prefix }));
        return { endpoints, state: "healthy", trackers };
      } catch (error) {
        if (error instanceof WebhookError && error.code === "invalid_stored") {
          return { state: "blocked" };
        }
      }
      throw new Error("Could not load webhook settings");
    },
    renameWebhook(input) {
      return Promise.try(() => {
        const parsed = renameInput.safeParse(input);
        if (!parsed.success) {
          return failure("invalid_input");
        }
        return action(async () => ({
          endpoint: await webhooks.rename(parsed.data.id, parsed.data.name),
        }));
      });
    },
    testWebhook(input) {
      return Promise.try(() => {
        const parsed = byId.safeParse(input);
        if (!parsed.success) {
          return failure("invalid_input");
        }
        return action(async () => {
          const result = await webhooks.test(parsed.data.id);
          return { outcome: result.outcome };
        });
      });
    },
  });
};
