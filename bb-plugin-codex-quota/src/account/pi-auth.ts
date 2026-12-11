import { createHash } from "node:crypto";
import nodePath from "node:path";
import { getAgentDir, ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { QuotaReason } from "../quota/quota-cache.js";

const { join } = nodePath;
const MIN_OAUTH_VALIDITY_MS = 300_000;
const FORCE_REFRESH_MARGIN_MS = 60_000;

// Static OAuth loaders are required in the self-contained host artifact.
registerBunOAuthFlows();

export interface AuthResolveOptions {
  rejectedToken?: string;
}

type AuthState =
  | { status: "ok"; token: string; identity: string }
  | {
      status: Exclude<
        QuotaReason,
        | "ok"
        | "aged"
        | "expired"
        | "unavailable"
        | "identity-changed"
        | "identity-unavailable"
        | "network"
        | "service"
        | "unsupported"
      >;
    };

export type { AuthState };
let runtimePromise: ReturnType<typeof ModelRuntime.create> | undefined;

const authPath = () => join(getAgentDir(), "auth.json");

const runtime = function runtime() {
  if (!runtimePromise) {
    const loading = ModelRuntime.create({
      allowModelNetwork: false,
      authPath: authPath(),
      refreshOnCreate: false,
    }).then((model) => {
      // The provider and registered static loader must come from the same Pi AI module instance.
      // This overrides only this private runtime, not Pi's global provider configuration.
      model.registerNativeProvider(openaiCodexProvider());
      return model;
    });
    runtimePromise = (async () => {
      try {
        return await loading;
      } catch (error) {
        runtimePromise = undefined;
        throw error;
      }
    })();
  }
  return runtimePromise;
};

const storedOAuthCredential = function storedOAuthCredential() {
  try {
    const stored = readStoredCredential("openai-codex", authPath());
    return stored?.type === "oauth" ? stored : null;
  } catch {
    return null;
  }
};

const classifyGetAuthError = function classifyGetAuthError(
  error: unknown,
): Exclude<AuthState, { status: "ok" }> {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "auth") {
    return { status: "credential-store-failed" };
  }
  if (code === "oauth") {
    // Classify only fixed Pi prefixes; do not log or return its raw error.
    const text = error instanceof Error ? error.message : "";
    if (text.startsWith("OAuth refresh failed for openai-codex")) {
      return { status: "oauth-refresh-failed" };
    }
    if (text.startsWith("OAuth auth derivation failed for openai-codex")) {
      return { status: "auth-derivation-failed" };
    }
    if (text.startsWith("OAuth refresh returned a token that expires too soon")) {
      return { status: "oauth-short-lived" };
    }
    return { status: "oauth-resolution-failed" };
  }
  return { status: error instanceof TypeError ? "auth-runtime-failed" : "auth-unavailable" };
};

const readPiAuth = async function readPiAuth(
  model: Awaited<ReturnType<typeof runtime>>,
  minOAuthValidityMs: number,
  signal: AbortSignal,
): Promise<AuthState> {
  let auth;
  try {
    auth = await model.getAuth("openai-codex", { minOAuthValidityMs, signal });
  } catch (error) {
    return classifyGetAuthError(error);
  }
  const token = auth?.auth.apiKey;
  if (!token) {
    return { status: "auth-no-token" };
  }
  // Never return this fingerprint in the host RPC or persist it on the BB server.
  return { identity: createHash("sha256").update(token).digest("hex"), status: "ok", token };
};

const resolvePiAuth = async function resolvePiAuth(
  signal: AbortSignal,
  options?: AuthResolveOptions,
): Promise<AuthState> {
  let model;
  try {
    model = await runtime();
  } catch {
    return { status: "runtime-unavailable" };
  }
  let check;
  try {
    check = await model.checkAuth("openai-codex", { signal });
  } catch {
    return { status: "auth-check-failed" };
  }
  if (check?.type !== "oauth") {
    return { status: "auth-required" };
  }
  if (!options?.rejectedToken) {
    return readPiAuth(model, MIN_OAUTH_VALIDITY_MS, signal);
  }
  const stored = storedOAuthCredential();
  if (!stored || stored.access !== options.rejectedToken) {
    return readPiAuth(model, MIN_OAUTH_VALIDITY_MS, signal);
  }
  const forceValidityMs = Number.isFinite(stored.expires)
    ? Math.max(
        MIN_OAUTH_VALIDITY_MS,
        Math.ceil(stored.expires - Date.now()) + FORCE_REFRESH_MARGIN_MS,
      )
    : MIN_OAUTH_VALIDITY_MS;
  const refreshed = await readPiAuth(model, forceValidityMs, signal);
  if (refreshed.status !== "oauth-short-lived") {
    return refreshed;
  }
  const updated = storedOAuthCredential();
  if (
    updated &&
    updated.access !== options.rejectedToken &&
    Number.isFinite(updated.expires) &&
    updated.expires > Date.now() + MIN_OAUTH_VALIDITY_MS
  ) {
    return readPiAuth(model, MIN_OAUTH_VALIDITY_MS, signal);
  }
  return refreshed;
};

export { resolvePiAuth };
