import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { importViewSchema, importUnavailable } from "./import-contract.js";
import type { ImportCommand } from "./import-contract.js";
import type { HistoryRequest } from "../history-contract.js";
import { historyReadinessSchema } from "../history-contract.js";
import type { SelectedHost } from "../../selection/selected-host.js";

interface Dependencies {
  session: SelectedHost;
  sdk: Pick<BbPluginApi["sdk"], "environments">;
  prepare: (input: HistoryRequest) => Promise<unknown>;
  call: (
    hostId: string,
    signal: AbortSignal,
    input: {
      hostId: string;
      command: ImportCommand;
      knownWorkspaces: string[];
    },
  ) => Promise<unknown>;
}
export const createImportHandler = function createImportHandler(deps: Dependencies) {
  const work = new Map<AbortController, HistoryRequest>();
  return async (input: HistoryRequest & { command: ImportCommand }) => {
    const { hostId, generation, command } = input;
    if (command.action === "cancel") {
      for (const [pending, scope] of work) {
        if (scope.hostId === hostId && scope.generation === generation) {
          pending.abort();
        }
      }
    }
    const controller = new AbortController();
    if (command.action === "start" || command.action === "resume") {
      work.set(controller, { generation, hostId });
    }
    try {
      return await deps.session.request(input, {
        call: async (signal) => {
          if (command.action === "start" || command.action === "resume") {
            const prepared = historyReadinessSchema.safeParse(
              await deps.prepare({ generation, hostId }),
            );
            signal.throwIfAborted();
            const attribution = prepared.success
              ? (prepared.data.collection?.attribution ?? prepared.data.attribution)
              : null;
            if (command.action === "start" && attribution && attribution.discovery !== "complete") {
              return importUnavailable("metadata-incomplete");
            }
          }
          const knownWorkspaces: string[] = [];
          if (command.action === "configure" || command.action === "start") {
            const collectWorkspaces = async function collectWorkspaces(
              offset: number,
            ): Promise<void> {
              const page = await deps.sdk.environments.list({ limit: 50, offset, signal });
              signal.throwIfAborted();
              for (const env of page) {
                if (env.hostId === hostId && env.path && knownWorkspaces.length < 50) {
                  knownWorkspaces.push(env.path);
                }
              }
              if (page.length >= 50 && offset < 150) {
                await collectWorkspaces(offset + 50);
              }
            };
            await collectWorkspaces(0);
          }
          signal.throwIfAborted();
          return deps.call(hostId, signal, { command, hostId, knownWorkspaces });
        },
        schema: importViewSchema,
        signal: controller.signal,
        unavailable: importUnavailable,
      });
    } finally {
      work.delete(controller);
    }
  };
};
