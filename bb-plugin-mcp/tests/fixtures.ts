import { createServer, request as httpRequest } from "node:http";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTPayload } from "jose";
import { vi } from "vitest";
import { remoteAccess } from "../remote-access.js";
import type { limits } from "../remote-access.js";
import type { Config } from "../config.js";
import {
  operationControl,
  operationMigration,
  operationSubmissionMigration,
  operationStopMigration,
  operationResolutionMigration,
} from "../operations.js";
import { localOperationCommand, localOperationCommands } from "../local-operations.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const pair = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "fixture", use: "sig" };

type Provider = Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>>[number];
export const provider = function provider(
  id: string,
  modes: Provider["capabilities"]["permissionModes"] = ["auto", "accept-edits", "full"],
): Provider {
  return {
    available: true,
    capabilities: {
      modelCatalogScope: "host",
      permissionModes: modes,
      supportsFork: false,
      supportsNativeUserQuestion: false,
      supportsServiceTier: false,
      supportsSessionRewind: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
    },
    completedTurnDisplay: "flat",
    composerActions: [],
    displayName: `Name ${id}`,
    id,
    logoUrl: null,
    maintenance: { health: false, installation: false, usage: false },
    pluginId: "secret-plugin",
  };
};

// Node's built-in fetch does not preserve a supplied Host header. This test
// bridge uses a real TCP connection and keeps the tunnel's public Host.
export const loopbackFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  return (() => {
    const { promise: pendingPromise, resolve, reject } = Promise.withResolvers<Response>();
    try {
      const outgoing = httpRequest(
        request.url,
        {
          headers: Object.fromEntries(request.headers),
          method: request.method,
          signal: request.signal,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            const headers = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (typeof value === "string") {
                headers.set(key, value);
              } else if (value) {
                headers.set(key, value.join(", "));
              }
            }
            const status = response.statusCode ?? 500;
            resolve(
              new Response(status === 202 || status === 204 ? null : Buffer.concat(chunks), {
                headers,
                status,
              }),
            );
          });
          response.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    } catch (error) {
      reject(error);
    }
    return pendingPromise;
  })();
};
export const freePort = async function freePort() {
  const server = createServer();
  await (() => {
    const { promise: pendingPromise2, resolve, reject: fail } = Promise.withResolvers<undefined>();
    try {
      server.listen(0, "127.0.0.1", () => {
        resolve(undefined);
      });
    } catch (error) {
      fail(error);
    }
    return pendingPromise2;
  })();
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Fixture server did not bind to a TCP port");
  }
  await (() => {
    const { promise: pendingPromise3, resolve, reject: fail2 } = Promise.withResolvers<undefined>();
    try {
      server.close(() => {
        resolve(undefined);
      });
    } catch (error) {
      fail2(error);
    }
    return pendingPromise3;
  })();
  return address.port;
};
export const project = function project(id: string, name = id) {
  return {
    createdAt: 1,
    gitRemoteUrl: null,
    id,
    kind: "standard" as const,
    name,
    sources: [],
    updatedAt: 1,
  };
};
export const fixture = async function fixture(
  overrides: Partial<typeof limits> = {},
  operationOptions: Pick<Parameters<typeof operationControl>[0], "now" | "limits"> = {},
  seedStorage?: (host: ReturnType<typeof createFakePluginHost>) => void,
  authMode: Config["authMode"] = "bearer-jwt",
) {
  let config: Config = {
    accessAudience: authMode === "cloudflare-access" ? "dedicated-app" : "",
    accessOAuthIssuer: authMode === "cloudflare-access" ? "https://oauth.example.net" : "",
    accessPermission: "read",
    authMode,
    controlEnabled: false,
    issuer: `https://issuer.example.org${authMode === "bearer-jwt" ? "/realm" : ""}`,
    owner: "owner-1",
    port: 0,
    publicOrigin: "https://mcp.example.org",
    remoteEnabled: true,
  };
  const issuerKeys = { keys: [{ ...jwk }] };
  const issuerCalls: string[] = [];
  const issuer = createServer((req, res) => {
    issuerCalls.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    if (
      req.url === "/realm/.well-known/openid-configuration" ||
      req.url === "/.well-known/openid-configuration"
    ) {
      res.end(
        JSON.stringify({
          authorization_endpoint: "https://issuer.example.org/authorize",
          code_challenge_methods_supported: ["S256"],
          issuer: config.issuer,
          jwks_uri: "https://issuer.example.org/keys",
          token_endpoint: "https://issuer.example.org/token",
        }),
      );
    } else if (req.url === "/keys" || req.url === "/cdn-cgi/access/certs") {
      res.end(JSON.stringify(issuerKeys));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await (() => {
    const { promise: pendingPromise4, resolve, reject: fail3 } = Promise.withResolvers<undefined>();
    try {
      issuer.listen(0, "127.0.0.1", () => {
        resolve(undefined);
      });
    } catch (error) {
      fail3(error);
    }
    return pendingPromise4;
  })();
  const address = issuer.address();
  if (!address || typeof address === "string") {
    throw new Error("Fixture issuer did not bind to a TCP port");
  }
  const fetchIssuer: typeof fetch = (input, init) =>
    Promise.try(() => {
      const url = new URL(String(input));
      if (url.origin !== "https://issuer.example.org") {
        throw new Error("Unexpected issuer URL");
      }
      return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, init);
    });
  let host = createFakePluginHost();
  seedStorage?.(host);
  const list = vi.fn(() =>
    Promise.try(() => [project("proj_a", "Allowed"), project("proj_hidden", "Private")]),
  );
  host.harness.sdk.stub("projects.list", list);
  const logs: unknown[] = [];
  const createAccess = function createAccess() {
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, [
      operationMigration,
      operationSubmissionMigration,
      operationStopMigration,
      operationResolutionMigration,
    ]);
    const operations = operationControl({
      db,
      policy: () => config,
      ...operationOptions,
      source: {
        defaults: (args) => host.bb.sdk.projects.defaultExecutionOptions(args),
        get: (args) => host.bb.sdk.threads.get(args),
        interactions: (args) => host.bb.sdk.threads.interactions.list(args),
        listProviders: (args) => host.bb.sdk.providers.list(args),
        queue: (args) => host.bb.sdk.threads.queuedMessages.list(args),
        send: (args) => host.bb.sdk.threads.send(args),
        spawn: (args) => host.bb.sdk.threads.spawn(args),
        stop: (args) => host.bb.sdk.threads.stop(args),
        systemConfig: (args) => host.bb.sdk.system.config(args),
      },
    });
    host.bb.cli.register({
      commands: localOperationCommands,
      name: "mcp",
      run: (argv) => localOperationCommand(operations, argv),
      summary: "Synthetic local operation fixture",
    });
    const access = remoteAccess({
      connection: config,
      fetch: fetchIssuer,
      limits: overrides,
      log: (event) => logs.push(event),
      operations,
      policy: () => config,
      projects: host.bb.sdk.projects,
      providers: host.bb.sdk.providers,
      threads: host.bb.sdk.threads,
    });
    return { access, operations };
  };
  let { operations, access } = createAccess();
  await access.start();
  // Keep the OS-assigned port bound instead of releasing a probe before startup.
  config.port = access.status().port;
  const local = `http://127.0.0.1:${config.port}`;
  const token = function token(
    claims: JWTPayload = {},
    key = pair.privateKey,
    header: Record<string, unknown> = {},
  ) {
    return Promise.try(() =>
      new SignJWT({
        ...(config.authMode === "cloudflare-access" ? { type: "app" } : { scope: "bb.read" }),
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: "fixture", ...header })
        .setIssuer(typeof claims.iss === "string" ? claims.iss : config.issuer)
        .setSubject(typeof claims.sub === "string" ? claims.sub : config.owner)
        .setAudience(
          claims.aud ??
            (config.authMode === "cloudflare-access"
              ? config.accessAudience
              : `${config.publicOrigin}/mcp`),
        )
        .setExpirationTime(claims.exp ?? Math.floor(Date.now() / 1000) + 300)
        .sign(key),
    );
  };
  const request = function request(path = "/mcp", init: RequestInit = {}) {
    return Promise.try(() =>
      loopbackFetch(local + path, {
        ...init,
        headers: { host: "mcp.example.org", ...Object.fromEntries(new Headers(init.headers)) },
      }),
    );
  };
  const rpc = async function rpc(
    method: string,
    params: unknown = {},
    credential?: string,
    headers: Record<string, string> = {},
  ) {
    return request("/mcp", {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(config.authMode === "cloudflare-access"
          ? {
              authorization: "Bearer opaque-client-token",
              "cf-access-jwt-assertion": credential ?? (await token()),
            }
          : { authorization: `Bearer ${credential ?? (await token())}` }),
        ...headers,
      },
      method: "POST",
    });
  };
  const client = async function client() {
    const instance = new Client({ name: "boundary-test", version: "1" });
    const credential = await token();
    const transport = new StreamableHTTPClientTransport(new URL(`${local}/mcp`), {
      fetch: (input, init) =>
        Promise.try(() => {
          const headers = new Headers(init?.headers);
          headers.set("host", "mcp.example.org");
          return loopbackFetch(input, { ...init, headers });
        }),
      requestInit: {
        headers:
          config.authMode === "cloudflare-access"
            ? { authorization: "Bearer opaque-client-token", "cf-access-jwt-assertion": credential }
            : { authorization: `Bearer ${credential}` },
      },
    });
    await instance.connect(transport);
    return instance;
  };
  return {
    get access() {
      return access;
    },
    change: (next: Partial<Config>) => {
      config = { ...config, ...next };
    },
    client,
    async close() {
      await access.close();
      operations.close();
      await host.harness.lifecycle.dispose();
      issuer.closeAllConnections();
      await (() => {
        const {
          promise: pendingPromise5,
          resolve,
          reject: fail4,
        } = Promise.withResolvers<undefined>();
        try {
          issuer.close(() => {
            resolve(undefined);
          });
        } catch (error) {
          fail4(error);
        }
        return pendingPromise5;
      })();
    },
    get host() {
      return host;
    },
    issuerCalls,
    issuerKeys,
    list,
    local,
    logs,
    policy: () => config,
    request,
    async restart(crash = false) {
      await access.close();
      if (!crash) {
        operations.close();
      }
      host = await host.harness.lifecycle.reload(() => Promise.resolve());
      ({ operations, access } = createAccess());
      await access.start();
    },
    rpc,
    signingKey: pair.privateKey,
    token,
  };
};
