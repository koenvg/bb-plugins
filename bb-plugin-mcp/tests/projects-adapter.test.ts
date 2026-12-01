import type * as RemoteAccess from "../remote-access.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createServer } from "node:http";
import plugin from "../server.js";
import { settingsDefinition } from "../config.js";
import { loopbackFetch, project, provider } from "./fixtures.js";

vi.mock("../remote-access.js", async (importOriginal) => {
  const original = await importOriginal<typeof RemoteAccess>();
  return {
    ...original,
    remoteAccess: (options: Parameters<typeof original.remoteAccess>[0]) =>
      original.remoteAccess({ ...options, connection: { ...options.connection, port: 0 } }),
  };
});

let host: ReturnType<typeof createFakePluginHost>;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
  await host?.harness.lifecycle.dispose();
  vi.unstubAllGlobals();
});

const personal = { ...project("proj_personal", "Personal"), kind: "personal" as const };
const ordinary = project("proj_a", "Ordinary");
const call = { arguments: {}, name: "bb_list_projects" };

const setup = async function setup(
  authMode: "bearer-jwt" | "cloudflare-access",
  projects: string,
  control = false,
  port: number = settingsDefinition.port.default,
) {
  const settings = {
    accessAudience: "dedicated-app",
    accessOAuthIssuer: "https://oauth.example.org",
    accessPermission: control ? "read-control" : "read",
    authMode,
    controlEnabled: true,
    issuer: "https://issuer.example.org",
    owner: "owner",
    port,
    projects,
    publicOrigin: "https://mcp.example.org",
    remoteEnabled: true,
  };
  const pair = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "fixture", use: "sig" };
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0]) =>
    Promise.try(() => {
      const url = String(input);
      if (url === settings.issuer + "/.well-known/openid-configuration") {
        return Response.json({ issuer: settings.issuer, jwks_uri: settings.issuer + "/keys" });
      }
      if (url === settings.issuer + "/keys" || url === settings.issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [jwk] });
      }
      throw new Error("Unexpected external fetch: " + url);
    }),
  );
  host = createFakePluginHost({ settings });
  const list = vi.fn<typeof host.bb.sdk.projects.list>((args) =>
    Promise.try(() => {
      const records = [
        personal,
        project("proj_hidden", "Hidden"),
        ordinary,
        project("proj_z", "Personal"),
      ];
      return args?.includePersonal ? records : records.filter((p) => p.kind !== "personal");
    }),
  );
  host.harness.sdk.stub("projects.list", list);
  await plugin(host.bb);
  host.harness.behavior.runService("listener");
  await expect
    .poll(async () => {
      const status = await host.harness.behavior.runCli(["status", "--json"]);
      return JSON.parse(status.stdout ?? "{}").listener;
    })
    .toBe("listening");
  const result2 = await host.harness.behavior.runCli(["status", "--json"]);
  const status = JSON.parse(result2.stdout ?? "{}");
  const listenerPort: unknown = status.port;
  if (typeof listenerPort !== "number") {
    throw new TypeError("Missing fixture listener port");
  }

  const token = await new SignJWT({
    aud:
      authMode === "cloudflare-access" ? settings.accessAudience : settings.publicOrigin + "/mcp",
    exp: Math.floor(Date.now() / 1000) + 900,
    iss: settings.issuer,
    scope: control ? "bb.read bb.control" : "bb.read",
    sub: settings.owner,
    type: "app",
  })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .sign(pair.privateKey);
  client = new Client({ name: "adapter-fixture", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listenerPort}/mcp`), {
      fetch: loopbackFetch,
      requestInit: {
        headers: {
          host: "mcp.example.org",
          ...(authMode === "cloudflare-access"
            ? { "cf-access-jwt-assertion": token }
            : { authorization: "Bearer " + token }),
        },
      },
    }),
  );
  return { client, list, port: listenerPort };
};

it("keeps the adapter fixture isolated from an occupied configured port", async () => {
  const occupied = createServer();
  await (() => {
    const { promise: pendingPromise, resolve, reject: fail } = Promise.withResolvers<void>();
    try {
      occupied.listen(0, "127.0.0.1", resolve);
    } catch (error) {
      fail(error);
    }
    return pendingPromise;
  })();
  try {
    const address = occupied.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing fixture address");
    }
    const f = await setup("cloudflare-access", "", false, address.port);
    expect(f.port).not.toBe(address.port);
    expect(occupied.listening).toBe(true);
    const result3 = await f.client.callTool(call);
    expect(result3.structuredContent).toMatchObject({
      projects: expect.arrayContaining([{ id: "proj_a", name: "Ordinary" }]),
    });
  } finally {
    await (() => {
      const { promise: pendingPromise2, resolve, reject } = Promise.withResolvers<void>();
      try {
        occupied.close((error) => (error ? reject(error) : resolve()));
      } catch (error) {
        reject(error);
      }
      return pendingPromise2;
    })();
  }
});

describe.each(["bearer-jwt", "cloudflare-access"] as const)(
  "%s production project adapter",
  (mode) => {
    const discovered = [
      { id: "proj_a", name: "Ordinary" },
      { id: "proj_hidden", name: "Hidden" },
      { id: "proj_z", name: "Personal" },
    ];

    it("discovers providers through the production primary-host adapter with read-only access", async () => {
      const f = await setup(mode, "");
      const providers = vi.fn<typeof host.bb.sdk.providers.list>(() =>
        Promise.try(() => [provider("pi", ["full"])]),
      );
      host.harness.sdk.stub("providers.list", providers);
      const result = await f.client.callTool({
        arguments: { projectId: "proj_a" },
        name: "bb_list_providers",
      });
      const data = {
        providers: [
          { available: true, displayName: "Name pi", id: "pi", permissionModes: ["full"] },
        ],
      };
      expect(result).toEqual({
        content: [
          {
            text: '{"providers":[{"id":"pi","displayName":"Name pi","available":true,"permissionModes":["full"]}]}',
            type: "text",
          },
        ],
        structuredContent: data,
      });
      expect(f.list.mock.calls).toEqual([[{ includePersonal: false }]]);
      expect(providers.mock.calls).toEqual([[{ signal: expect.any(AbortSignal) }]]);
    });

    it("sanitizes provider and project failures and denies Personal and nonexistent projects", async () => {
      const f = await setup(mode, "");
      const providers = vi.fn<typeof host.bb.sdk.providers.list>(() =>
        Promise.try(() => {
          throw new Error("private provider data");
        }),
      );
      host.harness.sdk.stub("providers.list", providers);
      const denied = { content: [{ text: "PROVIDERS_UNAVAILABLE", type: "text" }], isError: true };
      await Array.fromAsync(["proj_personal", "proj_missing", "proj_a"], async (projectId) => {
        expect(
          await f.client.callTool({ arguments: { projectId }, name: "bb_list_providers" }),
        ).toEqual(denied);
      });
      expect(providers).toHaveBeenCalledTimes(1);
      f.list.mockRejectedValue(new Error("private project data"));
      expect(
        await f.client.callTool({ arguments: { projectId: "proj_a" }, name: "bb_list_providers" }),
      ).toEqual(denied);
      expect(providers).toHaveBeenCalledTimes(1);
    });

    it("wires explicit and omitted starts through the production SDK adapter", async () => {
      const f = await setup(mode, "", true);
      const defaults = {
        model: "saved-model",
        permissionMode: "full" as const,
        providerId: "saved",
        reasoningLevel: "medium" as const,
        serviceTier: "saved-tier",
      };
      const providers = vi.fn<typeof host.bb.sdk.providers.list>(() =>
        Promise.try(() => [provider("saved", ["full"]), provider("pi", ["full"])]),
      );
      const readDefaults = vi.fn<typeof host.bb.sdk.projects.defaultExecutionOptions>(() =>
        Promise.try(() => defaults),
      );
      const spawn = vi.fn<typeof host.bb.sdk.threads.spawn>(() =>
        Promise.try(() => makeThreadResponse({ id: "thr_adapter", projectId: "proj_a" })),
      );
      host.harness.sdk.stub("providers.list", providers);
      host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
      host.harness.sdk.stub("threads.spawn", spawn);
      host.harness.sdk.stub("threads.get", () =>
        Promise.try(() => makeThreadResponse({ id: "thr_adapter", projectId: "proj_a" })),
      );
      await Array.fromAsync([undefined, "saved", "pi"], async (providerId) => {
        const result = await f.client.callTool({
          arguments: {
            operationKey: `adapter-${providerId ?? "omitted"}`,
            projectId: "proj_a",
            prompt: "Synthetic adapter",
            ...(providerId === undefined ? {} : { providerId }),
          },
          name: "bb_start_thread",
        });
        expect(result.structuredContent).toMatchObject({
          state: "accepted",
          threadId: "thr_adapter",
        });
        expect(spawn.mock.calls.at(-1)?.[0]).toEqual({
          ...(providerId === "pi" ? { permissionMode: "full", providerId: "pi" } : defaults),
          environment: { type: "project-default" },
          origin: "plugin",
          originPluginId: "test-plugin",
          pluginMetadata: {
            operationId: (result.structuredContent as { operationId: string }).operationId,
          },
          projectId: "proj_a",
          prompt: "Synthetic adapter",
          visibility: "visible",
        });
      });
      expect(providers.mock.calls).toEqual([
        [{ signal: expect.any(AbortSignal) }],
        [{ signal: expect.any(AbortSignal) }],
      ]);
      expect(readDefaults.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ projectId: "proj_a", signal: expect.any(AbortSignal) }]),
      );
      expect(f.list).not.toHaveBeenCalled();
    });

    it.each([undefined, "project-folder", "worktree"] as const)(
      "forwards the production %s workspace selection and config signal",
      async (workspace) => {
        const f = await setup(mode, "", true);
        const readConfig = vi.fn<typeof host.bb.sdk.system.config>(() =>
          Promise.try(
            () =>
              ({ primaryHostId: "host_adapter" }) as Awaited<
                ReturnType<typeof host.bb.sdk.system.config>
              >,
          ),
        );
        const readDefaults = vi.fn<typeof host.bb.sdk.projects.defaultExecutionOptions>(() =>
          Promise.try(() => ({
            model: "adapter-model",
            permissionMode: "auto",
            providerId: "adapter-provider",
            reasoningLevel: "high",
            serviceTier: "priority",
          })),
        );
        const spawn = vi.fn<typeof host.bb.sdk.threads.spawn>(() =>
          Promise.try(() => makeThreadResponse({ id: "thr_adapter", projectId: "proj_a" })),
        );
        host.harness.sdk.stub("system.config", readConfig);
        host.harness.sdk.stub("projects.defaultExecutionOptions", readDefaults);
        host.harness.sdk.stub("threads.spawn", spawn);
        host.harness.sdk.stub("threads.get", () =>
          Promise.try(() => makeThreadResponse({ id: "thr_adapter", projectId: "proj_a" })),
        );
        const result = await f.client.callTool({
          arguments: {
            operationKey: "adapter-workspace",
            projectId: "proj_a",
            prompt: "Adapter fixture",
            ...(workspace ? { workspace } : {}),
          },
          name: "bb_start_thread",
        });
        expect(result.structuredContent).toMatchObject({
          code: null,
          state: "accepted",
          threadId: "thr_adapter",
        });
        expect(spawn.mock.calls).toEqual([
          [
            {
              environment:
                workspace === undefined
                  ? { type: "project-default" }
                  : workspace === "project-folder"
                    ? {
                        hostId: "host_adapter",
                        type: "host",
                        workspace: { path: null, type: "unmanaged" },
                      }
                    : {
                        hostId: "host_adapter",
                        type: "host",
                        workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" },
                      },
              model: "adapter-model",
              origin: "plugin",
              originPluginId: "test-plugin",
              permissionMode: "auto",
              pluginMetadata: {
                operationId: (result.structuredContent as Record<string, unknown>).operationId,
              },
              projectId: "proj_a",
              prompt: "Adapter fixture",
              providerId: "adapter-provider",
              reasoningLevel: "high",
              serviceTier: "priority",
              visibility: "visible",
            },
          ],
        ]);
        expect(readConfig.mock.calls).toEqual(
          workspace ? [[{ signal: expect.any(AbortSignal) }]] : [],
        );
        expect(host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([
          "projects.defaultExecutionOptions",
          ...(workspace ? ["system.config"] : []),
          "threads.spawn",
          "threads.get",
        ]);
      },
    );

    it("denies production read-only workspace starts before defaults or config", async () => {
      const f = await setup(mode, "");
      const result = await f.client.callTool({
        arguments: {
          operationKey: "denied-workspace",
          projectId: "proj_a",
          prompt: "Adapter fixture",
          workspace: "worktree",
        },
        name: "bb_start_thread",
      });
      expect(result).toMatchObject({
        content: [{ text: "OPERATION_UNAVAILABLE", type: "text" }],
        isError: true,
      });
      expect(host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual([]);
    });
    it.each([
      "proj_a",
      "proj_personal\nproj_a",
      "proj_personal",
      "proj_a\nproj_personal_other",
      "",
    ])("discovers standard projects regardless of obsolete grants: %j", async (projects) => {
      const f = await setup(mode, projects);
      const result4 = await f.client.callTool(call);
      expect(result4.structuredContent).toEqual({
        nextCursor: null,
        projects: discovered,
      });
      expect(f.list.mock.calls).toEqual([[{ includePersonal: false }]]);
      expect(host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["projects.list"]);
    });

    it("preserves pagination, ID order and project-only fields", async () => {
      const f = await setup(mode, "");
      const result5 = await f.client.callTool({ arguments: { limit: 2 }, name: call.name });
      expect(result5.structuredContent).toEqual({
        nextCursor: "2",
        projects: discovered.slice(0, 2),
      });
      const result6 = await f.client.callTool({
        arguments: { cursor: "2", limit: 2 },
        name: call.name,
      });
      expect(result6.structuredContent).toEqual({
        nextCursor: null,
        projects: discovered.slice(2),
      });
      expect(f.list.mock.calls).toEqual([
        [{ includePersonal: false }],
        [{ includePersonal: false }],
      ]);
    });

    it("discovers newly created projects on the next request without a settings edit", async () => {
      const f = await setup(mode, "proj_a");
      const result7 = await f.client.callTool(call);
      expect(result7.structuredContent).toEqual({
        nextCursor: null,
        projects: discovered,
      });
      f.list.mockResolvedValueOnce([personal, ordinary, project("proj_future", "Future")]);
      const result8 = await f.client.callTool(call);
      expect(result8.structuredContent).toEqual({
        nextCursor: null,
        projects: [
          { id: "proj_a", name: "Ordinary" },
          { id: "proj_future", name: "Future" },
        ],
      });
    });

    it("ignores obsolete grants while excluding Personal from discovery and controls", async () => {
      const f = await setup(mode, "proj_personal\nproj_a");
      f.list.mockImplementationOnce(() => Promise.try(() => [personal, ordinary]));
      const projects = await f.client.callTool(call);
      expect(projects.content).toEqual([
        {
          text: '{"projects":[{"id":"proj_a","name":"Ordinary"}],"nextCursor":null}',
          type: "text",
        },
      ]);
      expect(projects.structuredContent).toEqual({
        nextCursor: null,
        projects: [{ id: "proj_a", name: "Ordinary" }],
      });
      const threads = await f.client.callTool({
        arguments: { projectId: "proj_personal" },
        name: "bb_list_threads",
      });
      expect(threads.isError).toBe(true);
      const denied = await f.client.callTool({
        arguments: {
          operationKey: "personal-start",
          projectId: "proj_personal",
          prompt: "Fixture only",
        },
        name: "bb_start_thread",
      });
      expect(denied.isError).toBe(true);
      expect(host.harness.inspection.sdk.calls.map((c) => c.path)).toEqual(["projects.list"]);
    });

    it("rechecks the owner after the SDK read before returning project names", async () => {
      const f = await setup(mode, "");
      f.list.mockImplementationOnce(async () => {
        await host.harness.behavior.setSettings({ owner: "another-owner" });
        return [personal];
      });
      const result = await f.client.callTool(call);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("Personal");
      expect(f.list.mock.calls).toEqual([[{ includePersonal: false }]]);
    });
  },
);
