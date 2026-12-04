import type * as CodexSpeed from "@koenvg/pi-openai-codex-speed";
import { fail as missingValue } from "node:assert/strict";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import type { Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import path2 from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODEX_SPEED_SOURCE } from "./codex-speed-source.js";

const { join } = path2;

let speed: typeof CodexSpeed;
let directory: string;
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "bb-generated-speed-"));
  const path = join(directory, "speed.mjs");
  writeFileSync(
    path,
    `${CODEX_SPEED_SOURCE}\nexport const { CapabilitySource, SpeedController } = __bbCodexSpeed;\n`,
  );
  // The temporary generated module exists only at runtime, outside Vite's import analysis.
  speed = await import(
    /* @vite-ignore */
    path
  );
});
afterAll(() => rmSync(directory, { force: true, recursive: true }));

const model: Model<"openai-codex-responses"> = {
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
  contextWindow: 100_000,
  cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
  id: "gpt-5.5",
  input: ["text"],
  maxTokens: 4096,
  name: "GPT-5.5",
  provider: "openai-codex",
  reasoning: true,
};
const priorityPayload = { model: "gpt-5.5", service_tier: "priority" };

const discoverModels = () =>
  Promise.try(() =>
    Response.json({ models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }] }),
  );
const fixture = function fixture() {
  let now = 0;
  let account = "fixture-account";
  let discoveries = 0;
  let discover = discoverModels;
  const token = () =>
    `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.signature`;
  const source = new speed.CapabilitySource(
    {
      getApiKeyAndHeaders: () => Promise.try(() => ({ apiKey: token(), ok: true })),
      isUsingOAuth: () => true,
    },
    () =>
      Promise.try(() => {
        discoveries += 1;
        return discover();
      }),
    () => now,
  );
  const controller = new speed.SpeedController(source);
  let captured: StreamOptions | undefined;
  const stream: Provider["stream"] = (_model, _context, options) => {
    captured = options;
    return createAssistantMessageEventStream();
  };
  const native = controller.decorate({
    auth: {},
    getModels: () => [model],
    id: "openai-codex",
    name: "Codex",
    stream,
    streamSimple: stream,
  });
  const dispatched: unknown[] = [];
  return {
    account: (value: string) => {
      account = value;
    },
    advance: (value: number) => {
      now = value;
    },
    controller,
    discoveries: () => discoveries,
    discovery: (value: typeof discover) => {
      discover = value;
    },
    dispatched,
    async payload(onPayload?: StreamOptions["onPayload"], requestToken = token()) {
      native.streamSimple(model, normalizeContext({ messages: [] }), {
        apiKey: requestToken,
        onPayload,
      });
      const options = captured ?? missingValue("Expected captured");
      const result = await (options.onPayload ?? missingValue("Expected options.onPayload")).call(
        options,
        { model: "gpt-5.5" },
        model,
      );
      dispatched.push(result);
      return result;
    },
    token,
  };
};

const gate = function gate() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { promise, release: () => resolve(undefined) };
};

describe("generated speed controller at the native payload boundary", () => {
  it("renews expired successful evidence for a mid-turn continuation", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    f.controller.beginTurn();
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    expect(await f.payload()).toEqual(priorityPayload);
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload, priorityPayload]);
  });

  it("reuses fresh evidence and renews at the exact between-turn expiry", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    f.controller.beginTurn();
    f.advance(299_999);
    expect(await f.payload()).toEqual(priorityPayload);
    expect(f.discoveries()).toBe(1);
    f.controller.endTurn();
    f.advance(300_000);
    await f.controller.select(model, "fast");
    f.controller.beginTurn();
    expect(await f.payload()).toEqual(priorityPayload);
    expect(f.discoveries()).toBe(2);
  });

  it("renews after an awaited payload callback crosses expiry", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    f.controller.beginTurn();
    const entered = gate();
    const release = gate();
    const request = f.payload(async () => {
      entered.release();
      await release.promise;
      return { marker: "instrumented", model: "gpt-5.5", service_tier: "unconfirmed" };
    });
    await entered.promise;
    f.advance(300_001);
    release.release();
    expect(await request).toEqual({
      marker: "instrumented",
      model: "gpt-5.5",
      service_tier: "priority",
    });
    expect(f.discoveries()).toBe(2);
  });

  it("coalesces concurrent expired requests into one renewal", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    f.advance(300_001);
    const entered = gate();
    const release = gate();
    f.discovery(async () => {
      entered.release();
      await release.promise;
      return Response.json({ models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }] });
    });
    const first = f.payload();
    await entered.promise;
    const second = f.payload();
    release.release();
    expect(await Promise.all([first, second])).toEqual([priorityPayload, priorityPayload]);
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload, priorityPayload]);
  });

  it("keeps failed renewal sticky until explicit refresh and dispatches no failed request", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    f.discovery(() =>
      Promise.try(() => {
        throw new Error("private discovery failure");
      }),
    );
    await expect(f.payload()).rejects.toMatchObject({ category: "discovery-failed" });
    f.advance(900_001);
    f.discovery(() =>
      Promise.try(() =>
        Response.json({ models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }] }),
      ),
    );
    expect(await f.controller.capabilities(model)).toEqual({
      error: "discovery-failed",
      tiers: [{ description: "Standard provider behavior.", id: "default", name: "Default" }],
    });
    await expect(f.controller.select(model, "fast")).rejects.toMatchObject({
      category: "discovery-failed",
    });
    await expect(f.payload()).rejects.toMatchObject({ category: "unavailable" });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload]);
    expect(await f.controller.refresh(model)).toEqual({
      tiers: [
        { description: "Standard provider behavior.", id: "default", name: "Default" },
        {
          description: "Priority processing. Account usage limits apply.",
          id: "fast",
          name: "Fast",
        },
      ],
    });
    expect(await f.payload()).toEqual(priorityPayload);
    expect(f.discoveries()).toBe(3);
    expect(f.dispatched).toEqual([priorityPayload, priorityPayload]);
  });

  it("blocks revoked Fast after renewal but permits Default without discovery", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    f.discovery(() =>
      Promise.try(() => Response.json({ models: [{ service_tiers: [], slug: "gpt-5.5" }] })),
    );
    await expect(f.payload()).rejects.toMatchObject({ category: "unavailable" });
    expect(f.dispatched).toEqual([priorityPayload]);
    expect(f.discoveries()).toBe(2);
    await f.controller.select(model, "default");
    f.advance(900_001);
    f.discovery(() =>
      Promise.try(() => {
        throw new Error("must not discover for Default");
      }),
    );
    expect(await f.payload(() => ({ model: "gpt-5.5", service_tier: "priority" }), "")).toEqual({
      model: "gpt-5.5",
    });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload, { model: "gpt-5.5" }]);
  });

  it("rejects an account change during renewal before dispatch", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    f.discovery(() =>
      Promise.try(() => {
        f.account("different-account");
        return Response.json({
          models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }],
        });
      }),
    );
    await expect(f.payload()).rejects.toMatchObject({ category: "account-changed" });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload]);
  });

  it("rejects renewal invalidated while discovery is pending", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    const entered = gate();
    const release = gate();
    f.discovery(async () => {
      entered.release();
      await release.promise;
      return Response.json({ models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }] });
    });
    const request = f.payload();
    await entered.promise;
    f.controller.restore("fast");
    release.release();
    await expect(request).rejects.toMatchObject({ category: "account-changed" });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload]);
  });

  it("does not retry when renewal itself takes the full evidence lifetime", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    f.discovery(() =>
      Promise.try(() => {
        f.advance(600_001);
        return Response.json({
          models: [{ service_tiers: [{ id: "priority" }], slug: "gpt-5.5" }],
        });
      }),
    );
    await expect(f.payload()).rejects.toMatchObject({ category: "expired" });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload]);
  });

  it("retains final payload model validation after successful renewal", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    expect(await f.payload()).toEqual(priorityPayload);
    f.advance(300_001);
    await expect(f.payload(() => ({ model: "different-model" }))).rejects.toMatchObject({
      category: "unavailable",
    });
    expect(f.discoveries()).toBe(2);
    expect(f.dispatched).toEqual([priorityPayload]);
  });

  it("does not retry a native server refusal or dispatch after failed expiry renewal", async () => {
    const f = fixture();
    await f.controller.select(model, "fast");
    f.advance(300_001);
    const native = f.controller.decorate(
      builtinProviders().find((provider) => provider.id === "openai-codex") ??
        missingValue("Expected a non-null value"),
    );
    const requests: unknown[] = [];
    const request = () =>
      native
        .streamSimple(model, normalizeContext({ messages: [] }), {
          apiKey: f.token(),
          fetch: (_url, init) =>
            Promise.try(() => {
              const body = init?.body;
              requests.push(
                JSON.parse(
                  typeof body === "string"
                    ? body
                    : zstdDecompressSync(body as Uint8Array).toString(),
                ),
              );
              return Response.json({ error: { message: "Fast tier refused" } }, { status: 429 });
            }),
          maxRetries: 2,
          onPayload: () => ({ marker: "native", model: "gpt-5.5" }),
          transport: "sse",
        })
        .result();
    const refused = await request();
    expect({ errorMessage: refused.errorMessage, stopReason: refused.stopReason }).toEqual({
      errorMessage: "You have hit your ChatGPT usage limit.",
      stopReason: "error",
    });
    expect(requests).toEqual([{ marker: "native", model: "gpt-5.5", service_tier: "priority" }]);
    f.advance(600_002);
    f.discovery(() =>
      Promise.try(() => {
        throw new Error("private discovery failure");
      }),
    );
    const failed = await request();
    expect({ errorMessage: failed.errorMessage, stopReason: failed.stopReason }).toEqual({
      errorMessage:
        "Speed: discovery-failed. Select Default in the BB speed selector or use /speed refresh.",
      stopReason: "error",
    });
    expect(requests).toEqual([{ marker: "native", model: "gpt-5.5", service_tier: "priority" }]);
    expect(f.discoveries()).toBe(3);
  });
});
