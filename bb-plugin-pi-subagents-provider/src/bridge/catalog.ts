import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import path from "node:path";
import { createPiModelContextWindowResolverFrom } from "../delta-translation.js";
import type { PiModelContextWindowResolver } from "../delta-translation.js";
import { buildPiAvailableModels } from "../model-list.js";
import type { PiCatalogModel } from "../model-list.js";
import { PiRpcChild, PiRpcChildExitedError, buildPiChildEnv } from "./rpc-child.js";
import { PiSessionChannel } from "./session-channel.js";

const { resolve } = path;

const EXTENDED_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

interface PiRpcModel {
  id: string;
  name?: string;
  provider: string;
  input?: unknown;
  reasoning?: boolean;
  contextWindow?: number;
  thinkingLevelMap?: Record<string, string | null | undefined>;
}

export const getSupportedThinkingLevels = function getSupportedThinkingLevels(
  model: Pick<PiRpcModel, "reasoning" | "thinkingLevelMap">,
): string[] {
  if (!model.reasoning) {
    return ["off"];
  }
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) {
      return false;
    }
    if (level === "xhigh" || level === "max") {
      return mapped !== undefined;
    }
    return true;
  });
};

const toCatalogModel = function toCatalogModel(model: PiRpcModel): PiCatalogModel | undefined {
  if (
    typeof model.id !== "string" ||
    model.id.length === 0 ||
    typeof model.provider !== "string" ||
    model.provider.length === 0
  ) {
    return undefined;
  }
  return {
    id: model.id,
    input: Array.isArray(model.input)
      ? model.input.filter((entry): entry is string => typeof entry === "string")
      : [],
    name: typeof model.name === "string" ? model.name : model.id,
    provider: model.provider,
    reasoning: model.reasoning === true,
    supportedThinkingLevels: getSupportedThinkingLevels(model),
  };
};

export interface PiCatalog {
  listModels: () => Promise<{
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
  }>;
  rawModels: () => Promise<PiRpcModel[]>;
  probe: () => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

const catalogsByCwd = new Map<string, Promise<PiCatalog>>();

const spawnCatalog = async function spawnCatalog(
  cwd: string,
  extensionPath: string,
  touch: () => void,
): Promise<PiCatalog> {
  interface CatalogChildGeneration {
    child: PiRpcChild;
    channel: PiSessionChannel;
    served: boolean;
    refreshing: Promise<void> | null;
    ready: Promise<Record<string, unknown>>;
    getModelScope: () => { scopedModelIds: string[]; defaultModelId?: string } | undefined;
  }

  let generation: CatalogChildGeneration | null = null;
  const spawnGeneration = (): CatalogChildGeneration => {
    let modelScope: { scopedModelIds: string[]; defaultModelId?: string } | undefined;
    let settleModelScopeRequest: (() => void) | undefined;
    const acceptModelScope = (value: Record<string, unknown>): void => {
      const scopedModelIds = Array.isArray(value.scopedModelIds)
        ? value.scopedModelIds.filter((id): id is string => typeof id === "string")
        : [];
      modelScope = {
        defaultModelId: typeof value.defaultModelId === "string" ? value.defaultModelId : undefined,
        scopedModelIds,
      };
    };
    let sendToChild: ((message: Record<string, unknown>) => void) | null = null;
    const channel = new PiSessionChannel((message) => sendToChild?.(message));
    const child = new PiRpcChild({
      args: ["--mode", "rpc", "--no-session", "--extension", extensionPath],
      cwd,
      env: buildPiChildEnv({}),
      onChannelMessage: (message) => {
        channel.handle(message);
        if (message.kind === "model-scope") {
          acceptModelScope(message);
          return;
        }
        if (
          message.kind === "reply" &&
          message.id === "catalog-model-scope" &&
          typeof message.result === "object" &&
          message.result !== null
        ) {
          acceptModelScope(message.result as Record<string, unknown>);
          settleModelScopeRequest?.();
          settleModelScopeRequest = undefined;
        }
      },
      onEvent: () => null,
      onExit: () => channel.dispose(new Error("Pi catalog child exited")),
      recordThreadId: null,
    });
    sendToChild = (message) => child.sendChannel(message);
    const ready = (async (): Promise<Record<string, unknown>> => {
      try {
        const data = await child.requestOk({ type: "get_state" });
        await channel.awaitReady(2000);
        await (() => {
          const {
            promise: pendingPromise,
            resolve: resolveScope,
            reject: fail,
          } = Promise.withResolvers<undefined>();
          try {
            const timeout = setTimeout(() => resolveScope(undefined), 2000);
            timeout.unref?.();
            settleModelScopeRequest = () => {
              clearTimeout(timeout);
              resolveScope(undefined);
            };
            child.sendChannel({
              id: "catalog-model-scope",
              kind: "request",
              method: "model-scope",
            });
          } catch (error) {
            fail(error);
          }
          return pendingPromise;
        })();
        return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
      } catch (error) {
        child.kill();
        await child.waitForExit();
        throw error;
      }
    })();
    return {
      channel,
      child,
      getModelScope: () => modelScope,
      ready,
      refreshing: null,
      served: false,
    };
  };
  const activeGeneration = (): CatalogChildGeneration => {
    if (generation === null || generation.child.exited) {
      generation = spawnGeneration();
    }
    return generation;
  };
  const refreshModels = async (active: CatalogChildGeneration): Promise<void> => {
    let reason: string;
    try {
      const reply = (await active.channel.request({ method: "refresh-models" }, 5000)) as {
        refreshed?: unknown;
        reason?: unknown;
      } | null;
      if (reply?.refreshed === true) {
        return;
      }
      reason = typeof reply?.reason === "string" ? reply.reason : "not refreshed";
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    process.stderr.write(`pi bridge: restarting the model catalog child: ${reason}\n`);
    active.child.kill();
    throw new PiRpcChildExitedError(await active.child.waitForExit());
  };
  const ensureFreshModels = (active: CatalogChildGeneration): Promise<void> => {
    if (!active.served) {
      return Promise.resolve();
    }
    active.refreshing ??= refreshModels(active).finally(() => {
      active.refreshing = null;
    });
    return active.refreshing;
  };
  const fetchRawFrom = async (active: CatalogChildGeneration): Promise<PiRpcModel[]> => {
    await active.ready;
    await ensureFreshModels(active);
    const data = (await active.child.requestOk({
      type: "get_available_models",
    })) as { models?: unknown[] } | undefined;
    active.served = true;
    touch();
    return (data?.models ?? []).filter(
      (entry): entry is PiRpcModel => typeof entry === "object" && entry !== null,
    );
  };
  const fetchGeneration = async (): Promise<{
    active: CatalogChildGeneration;
    raw: PiRpcModel[];
  }> => {
    const first = activeGeneration();
    try {
      return { active: first, raw: await fetchRawFrom(first) };
    } catch (error) {
      if (!(error instanceof PiRpcChildExitedError)) {
        throw error;
      }
      const active = activeGeneration();
      return { active, raw: await fetchRawFrom(active) };
    }
  };
  const fetchRaw = async (): Promise<PiRpcModel[]> => {
    const generation2 = await fetchGeneration();
    return generation2.raw;
  };
  const probe = (): Promise<Record<string, unknown>> => Promise.try(() => activeGeneration().ready);
  await probe();
  return {
    async close() {
      const activeChild = generation?.child;
      if (activeChild === undefined) {
        return;
      }
      activeChild.kill();
      await activeChild.waitForExit();
    },
    async listModels() {
      const { active, raw } = await fetchGeneration();
      let speedModels: Record<string, { tiers?: AvailableModel["supportedServiceTiers"] }> = {};
      const modelIds = raw
        .filter((model) => model.provider === "openai-codex")
        .map((model) => `${model.provider}/${model.id}`);
      if (modelIds.length > 0) {
        try {
          const response = (await active.channel.request(
            {
              method: "speed-capabilities",
              modelIds,
              refresh: true,
            },
            15_000,
          )) as { models?: typeof speedModels };
          speedModels = response?.models ?? {};
        } catch {
          // Unconfirmed discovery must never grant provider-wide speed choices.
        }
      }
      const models: PiCatalogModel[] = [];
      for (const model of raw) {
        const catalogModel = toCatalogModel(model);
        if (catalogModel) {
          catalogModel.supportedServiceTiers =
            speedModels[`${model.provider}/${model.id}`]?.tiers ?? [];
          models.push(catalogModel);
        } else {
          process.stderr.write(
            `pi bridge: skipped an incomplete model from provider "${String(model.provider)}"\n`,
          );
        }
      }
      const modelScope = active.getModelScope();
      return buildPiAvailableModels({
        models,
        preferredDefaultId: modelScope?.defaultModelId,
        scopedModelIds: modelScope?.scopedModelIds,
      });
    },
    probe,
    rawModels: fetchRaw,
  };
};

const catalogIdleMs = function catalogIdleMs(): number {
  const configured = Number(process.env.BB_PI_CATALOG_IDLE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 5 * 60_000;
};
const catalogIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();

const touchCatalog = function touchCatalog(key: string): void {
  const existing = catalogIdleTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    catalogIdleTimers.delete(key);
    const catalog = catalogsByCwd.get(key);
    catalogsByCwd.delete(key);
    void catalog?.then((entry) => entry.close()).catch(() => null);
  }, catalogIdleMs());
  timer.unref?.();
  catalogIdleTimers.set(key, timer);
};

export const peekPiCatalog = function peekPiCatalog(cwd: string): Promise<PiCatalog> | null {
  return catalogsByCwd.get(resolve(cwd)) ?? null;
};

export const getPiCatalog = function getPiCatalog(
  cwd: string,
  extensionPath: string,
): Promise<PiCatalog> {
  const key = resolve(cwd);
  const existing = catalogsByCwd.get(key);
  if (existing) {
    return existing;
  }
  const created = (async () => {
    try {
      return await spawnCatalog(key, extensionPath, () => touchCatalog(key));
    } catch (error) {
      catalogsByCwd.delete(key);
      throw error;
    }
  })();
  catalogsByCwd.set(key, created);
  return created;
};

export const closeAllPiCatalogs = async function closeAllPiCatalogs(): Promise<void> {
  for (const [, timer] of catalogIdleTimers) {
    clearTimeout(timer);
  }
  catalogIdleTimers.clear();
  const catalogs = [...catalogsByCwd.values()];
  catalogsByCwd.clear();
  await Promise.all(
    catalogs.map((catalog) => catalog.then((entry) => entry.close()).catch(() => null)),
  );
};

export const createLiveContextWindowResolver = function createLiveContextWindowResolver(): {
  resolve: PiModelContextWindowResolver;
  learn: (models: readonly PiRpcModel[]) => void;
} {
  const known = new Map<string, PiRpcModel>();
  let resolver = createPiModelContextWindowResolverFrom([]);
  return {
    learn(models) {
      let changed = false;
      for (const model of models) {
        if (typeof model.contextWindow !== "number") {
          continue;
        }
        const key = `${model.provider}\0${model.id}`;
        if (!known.has(key)) {
          known.set(key, model);
          changed = true;
        }
      }
      if (changed) {
        resolver = createPiModelContextWindowResolverFrom(
          [...known.values()].map((model) => ({
            contextWindow: model.contextWindow,
            id: model.id,
            provider: model.provider,
          })),
        );
      }
    },
    resolve: (lastAssistant) => resolver(lastAssistant),
  };
};
