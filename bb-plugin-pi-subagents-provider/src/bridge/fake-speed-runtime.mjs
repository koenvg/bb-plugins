import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setInterval as interval } from "node:timers/promises";

export const waitForMarkerFile = async function waitForMarkerFile(path) {
  if (existsSync(path)) {
    return;
  }
  for await (const _ of interval(10)) {
    if (existsSync(path)) {
      return;
    }
  }
};

// The generated extension runs its real shared controller against this HTTP/auth seam.
const state = () =>
  process.env.FAKE_PI_SPEED_STATE
    ? JSON.parse(readFileSync(process.env.FAKE_PI_SPEED_STATE, "utf-8"))
    : { tiers: ["priority"] };

export const fakeSpeedRuntime = function fakeSpeedRuntime(models, emit) {
  let registered;
  const realNow = Date.now;
  Date.now = () => state().now ?? realNow();
  let accountOverride;
  let nativeSimple;
  globalThis.fetch = async (url) => {
    const fixture = state();
    if (!String(url).startsWith("https://chatgpt.com/backend-api/codex/models?")) {
      if (fixture.networkCallsFile) {
        writeFileSync(fixture.networkCallsFile, "dispatch");
      }
      throw new Error("Unexpected native network dispatch");
    }
    if (fixture.discoveryStartedFile) {
      writeFileSync(fixture.discoveryStartedFile, "started");
      await waitForMarkerFile(fixture.releaseDiscoveryFile);
    }
    if (fixture.fail) {
      throw new Error("private fixture response must not cross the bridge");
    }
    return Response.json({
      models: models
        .filter((m) => m.provider === "openai-codex")
        .map((m) => ({
          service_tiers: (fixture.tiers ?? []).map((id) => ({ description: "Uses 2x usage.", id })),
          slug: m.id,
        })),
    });
  };
  return {
    appendUserMessage(context, text) {
      if (!state().unflushedSessionManager) {
        return;
      }
      context.sessionManager.appendMessage({
        content: [{ text, type: "text" }],
        role: "user",
        timestamp: Date.now(),
      });
    },
    async prepareSessionManager(context) {
      if (!state().realSessionManager) {
        return;
      }
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      const file = context.sessionManager.getSessionFile();
      if (!file) {
        return;
      }
      const existing = SessionManager.open(file);
      if (
        state().unflushedSessionManager &&
        !existing.getEntries().some((entry) => entry.type === "message")
      ) {
        rmSync(file, { force: true });
        context.sessionManager = SessionManager.open(file);
        context.sessionManager.appendModelChange(context.model.provider, context.model.id);
        context.sessionManager.appendThinkingLevelChange("high");
      } else {
        context.sessionManager = existing;
      }
    },
    register(provider) {
      registered = provider;
    },
    registry: {
      find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
      getApiKeyAndHeaders: () =>
        Promise.try(() => {
          const claims = {
            "https://api.openai.com/auth": {
              chatgpt_account_id: accountOverride ?? state().account ?? "fixture-account",
            },
          };
          return {
            apiKey: `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
            ok: true,
          };
        }),
      getProvider: () =>
        registered ?? {
          id: "openai-codex",
          stream() {
            // Unused in fake speed runtime; streamSimple handles fixture execution.
          },
          streamSimple(model, context, options) {
            if (state().nativeGuardFailure === "account-changed") {
              accountOverride = "changed-at-payload";
            }
            return nativeSimple(model, context, options);
          },
        },
      getRegisteredNativeProvider: () => registered,
      getRegisteredProviderConfig: () => {
        // Fake runtime does not register static provider config.
      },
      isUsingOAuth: () => !state().missingAuth,
      refresh() {
        return Promise.try(() => ({ aborted: false, errors: new Map() }));
      },
    },
    async runNativeFailure(model, text) {
      if (!state().nativeGuardFailure) {
        return;
      }
      if (nativeSimple === null || nativeSimple === undefined) {
        const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-codex-responses");
        nativeSimple = streamSimple;
      }
      const { apiKey } = await this.registry.getApiKeyAndHeaders();
      return registered
        .streamSimple(
          { ...model, cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 }, maxTokens: 4096 },
          { messages: [{ content: text, role: "user", timestamp: Date.now() }] },
          {
            apiKey,
            transport: "sse",
            ...(state().nativeGuardFailure === "provider-error"
              ? {
                  onPayload() {
                    throw new Error("Unrelated provider error: Select /speed default.");
                  },
                }
              : {}),
          },
        )
        .result();
    },
    ui: {
      notify(message) {
        emit({ id: "speed-notification", message, method: "notify", type: "extension_ui_request" });
      },
      setStatus() {
        // Fake runtime ignores UI status updates.
      },
    },
  };
};
