import { createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify } from "jose";
import { z } from "zod";
import type { IncomingHttpHeaders } from "node:http";
import type { Config, Connection } from "./config.js";

export interface Identity {
  mode: Config["authMode"];
  issuer: string;
  owner: string;
  audience: string;
  permissions: ("read" | "control")[];
  expiresAt: number;
}

const discoverySchema = z.object({ issuer: z.string(), jwks_uri: z.string().url() });

const readToken = function readToken(headers: IncomingHttpHeaders, cloudflare: boolean): string {
  const credential = cloudflare ? headers["cf-access-jwt-assertion"] : headers.authorization;
  const format = cloudflare
    ? /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u
    : /^Bearer [A-Za-z0-9_.-]+$/u;
  if (typeof credential !== "string" || credential.length > 8192 || !format.test(credential)) {
    throw new Error("Credential format is invalid");
  }
  return cloudflare ? credential : credential.slice(7);
};

export const authenticator = function authenticator(fetcher: typeof fetch = fetch) {
  // Only the configured issuer supplies key locations. Keep one issuer cache.
  let cached:
    | { id: string; keys: ReturnType<typeof createRemoteJWKSet>; expires: number }
    | undefined;
  let loading: { id: string; promise: Promise<NonNullable<typeof cached>> } | undefined;
  const boundedFetch: typeof fetch = async (input, init) => {
    const response = await fetcher(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || !response.body) {
      throw new Error("AUTH_UNAVAILABLE");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      const reads = function* reads() {
        while (true) {
          yield reader.read();
        }
      };
      for await (const { done, value } of reads()) {
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > 32_768) {
          throw new Error("AUTH_UNAVAILABLE");
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return new Response(Buffer.concat(chunks), {
      headers: response.headers,
      status: response.status,
    });
  };
  const keys = async function keys(config: Config) {
    const { issuer, authMode } = config;
    const id = `${authMode}\n${issuer}`;
    if (cached?.id === id && cached.expires > Date.now()) {
      return cached.keys;
    }
    if (loading?.id !== id) {
      loading = {
        id,
        promise: (async () => {
          let url = new URL(`${issuer}/cdn-cgi/access/certs`);
          if (authMode === "bearer-jwt") {
            // Remove only the discovery separator; issuer identity stays exact.
            const response = await boundedFetch(
              `${issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`,
            );
            const discovery = discoverySchema.parse(await response.json());
            url = new URL(discovery.jwks_uri);
            if (
              discovery.issuer !== issuer ||
              url.protocol !== "https:" ||
              url.username ||
              url.password ||
              url.hash ||
              url.search
            ) {
              throw new Error("OAuth metadata endpoint must be a canonical HTTPS URL");
            }
          }
          return {
            expires: Date.now() + 300_000,
            id,
            keys: createRemoteJWKSet(url, {
              [customFetch]: boundedFetch,
              cacheMaxAge: 300_000,
              cooldownDuration: 30_000,
              timeoutDuration: 3000,
            }),
          };
        })(),
      };
    }
    const pending = loading;
    try {
      cached = await pending.promise;
      return cached.keys;
    } finally {
      if (loading === pending) {
        loading = undefined;
      }
    }
  };
  return async (
    headers: IncomingHttpHeaders,
    config: Config,
    connection: Connection,
  ): Promise<Identity> => {
    const cloudflare = config.authMode === "cloudflare-access";
    const token = readToken(headers, cloudflare);
    if (cloudflare) {
      const header = decodeProtectedHeader(token);
      if (typeof header.kid !== "string" || !header.kid || header.kid.length > 256) {
        throw new Error("Token key ID is invalid");
      }
    }
    const audience = cloudflare ? config.accessAudience : `${connection.publicOrigin}/mcp`;
    const { payload } = await jwtVerify(token, await keys(config), {
      algorithms: ["RS256"],
      audience,
      clockTolerance: 0,
      issuer: config.issuer,
      requiredClaims: ["exp", "sub", "iss", "aud"],
    });
    if (payload.sub !== config.owner || typeof payload.exp !== "number") {
      throw new Error("Token owner or expiry is invalid");
    }
    let control = false;
    if (cloudflare) {
      if (
        payload.type !== "app" ||
        !payload.sub ||
        (payload.iat !== undefined &&
          (!Number.isFinite(payload.iat) || payload.iat > Date.now() / 1000))
      ) {
        throw new Error("Access token claims are invalid");
      }
      control = config.accessPermission === "read-control";
    } else {
      if (typeof payload.scope !== "string" || !payload.scope.split(" ").includes("bb.read")) {
        throw new Error("INSUFFICIENT_SCOPE");
      }
      control = payload.scope.split(" ").includes("bb.control");
    }
    return {
      audience,
      expiresAt: payload.exp,
      issuer: config.issuer,
      mode: config.authMode,
      owner: payload.sub,
      permissions: control ? ["read", "control"] : ["read"],
    };
  };
};
