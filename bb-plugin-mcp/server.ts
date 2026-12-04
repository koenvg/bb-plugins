import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readConfig, settingsDefinition } from "./config.js";
import { remoteAccess } from "./remote-access.js";
import {
  operationControl,
  operationMigration,
  operationSubmissionMigration,
  operationStopMigration,
  operationResolutionMigration,
} from "./operations.js";

import { localOperationCommand, localOperationCommands } from "./local-operations.js";

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(settingsDefinition);
  let saved = await settings.get();
  const initial = readConfig(saved);
  const connection = { port: saved.port, publicOrigin: saved.publicOrigin };
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    operationMigration,
    operationSubmissionMigration,
    operationStopMigration,
    operationResolutionMigration,
  ]);
  const operations = operationControl({
    db,
    policy: () => readConfig(saved),
    source: {
      defaults: (args) => bb.sdk.projects.defaultExecutionOptions(args),
      get: (args) => bb.sdk.threads.get(args),
      interactions: (args) => bb.sdk.threads.interactions.list(args),
      listProviders: (args) => bb.sdk.providers.list(args),
      queue: (args) => bb.sdk.threads.queuedMessages.list(args),
      send: (args) => bb.sdk.threads.send(args),
      spawn: (args) => bb.sdk.threads.spawn(args),
      stop: (args) => bb.sdk.threads.stop(args),
      systemConfig: (args) => bb.sdk.system.config(args),
    },
  });
  operations.activate();
  const access = initial
    ? remoteAccess({
        connection,
        log: (event) => bb.log.warn(JSON.stringify(event)),
        operations,
        policy: () => readConfig(saved),
        projects: { list: () => bb.sdk.projects.list({ includePersonal: false }) },
        providers: { list: (args) => bb.sdk.providers.list(args) },
        threads: {
          get: (args) => bb.sdk.threads.get(args),
          interactions: { list: (args) => bb.sdk.threads.interactions.list(args) },
          list: (args) => bb.sdk.threads.list(args),
          output: (args) => bb.sdk.threads.output(args),
        },
      })
    : null;

  settings.onChange((next) => {
    saved = next;
    if (!readConfig(next)?.remoteEnabled) {
      void access?.close();
    }
  });
  bb.onDispose(async () => {
    await access?.close();
    operations.close();
  });
  const stop = () => {
    void access?.close();
  };

  bb.background.service("listener", {
    async start(signal) {
      signal.addEventListener("abort", stop, { once: true });
      try {
        if (!signal.aborted && readConfig(saved)?.remoteEnabled) {
          await access?.start();
        }
        if (!signal.aborted) {
          await (() => {
            const {
              promise: pendingPromise,
              resolve,
              reject: fail,
            } = Promise.withResolvers<undefined>();
            try {
              signal.addEventListener(
                "abort",
                () => {
                  resolve(undefined);
                },
                { once: true },
              );
            } catch (error) {
              fail(error);
            }
            return pendingPromise;
          })();
        }
      } finally {
        signal.removeEventListener("abort", stop);
        await access?.close();
      }
    },
  });
  const listenerStatus = function listenerStatus() {
    const current = readConfig(saved);
    return {
      ...(access?.status() ?? {
        listener: "stopped",
        port: null,
        publicReachability: "unverified",
        url: null,
      }),
      authMode: current?.authMode ?? null,
      configuration: current ? "valid" : "invalid",
      controlTools:
        current?.controlEnabled &&
        (current.authMode !== "cloudflare-access" || current.accessPermission === "read-control")
          ? "enabled"
          : "disabled",
      localAppPermission:
        current?.authMode === "cloudflare-access" ? current.accessPermission : undefined,
      prerequisites:
        "Existing tunnel, compatible OAuth issuer, and ChatGPT connection require operator setup.",
      reloadRequired:
        !access ||
        connection.publicOrigin !== saved.publicOrigin ||
        connection.port !== saved.port ||
        (current?.remoteEnabled && access.status().listener === "stopped"),
      remoteEnabled: current?.remoteEnabled ?? false,
    };
  };

  bb.cli.register({
    commands: [
      { name: "status", summary: "Show listener state", usage: "bb mcp status [--json]" },
      ...localOperationCommands,
    ],
    name: "mcp",
    run(argv) {
      return Promise.try(() => {
        if (argv[0] === "operations" || argv[0] === "resolve-operation") {
          return localOperationCommand(operations, argv);
        }
        if (
          argv[0] !== "status" ||
          argv.length > 2 ||
          (argv[1] !== undefined && argv[1] !== "--json")
        ) {
          return { exitCode: 1, stderr: "Usage: bb mcp status [--json]" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            listenerStatus(),
            [
              "url",
              "port",
              "listener",
              "publicReachability",
              "configuration",
              "remoteEnabled",
              "authMode",
              "localAppPermission",
              "controlTools",
              "reloadRequired",
              "prerequisites",
            ],
            argv.includes("--json") ? undefined : 2,
          ),
        };
      });
    },
    summary: "Show local MCP readiness. Public reachability needs an external check.",
  });
}
