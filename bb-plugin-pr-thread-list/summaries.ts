import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Summaries } from "./contract";
import { INSIGHT_METADATA_KEY, INSIGHT_PLUGIN_ID } from "./pr-insight";

const PARALLEL_READS = 8;
const LIVE_STATUSES = new Set(["running", "starting", "degraded"]);

type Sdk = Pick<BbPluginApi["sdk"], "threads" | "plugins">;

const insightAvailable = async function insightAvailable(sdk: Sdk): Promise<boolean> {
  try {
    const result = await sdk.plugins.list();
    const plugin = result.plugins.find((entry) => entry.id === INSIGHT_PLUGIN_ID);
    return plugin !== undefined && plugin.enabled && LIVE_STATUSES.has(plugin.status);
  } catch {
    // A list we may not read must not hide PR status that github-insight still writes.
    return true;
  }
};

const eachLimited = async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    {
      const runStep = async () => {
        {
          const index = next;
          next += 1;
          const item = items[index];
          if (item !== undefined) {
            await run(item);
          }
        }
      };
      for await (const _ of (async function* workerSteps() {
        while (next < items.length) {
          yield runStep();
        }
      })()) {
        continue;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

const PAGE_SIZE = 100;

const listActiveThreads = async function listActiveThreads(
  threads: Sdk["threads"],
): Promise<Awaited<ReturnType<Sdk["threads"]["list"]>>> {
  const byId = new Map<string, Awaited<ReturnType<Sdk["threads"]["list"]>>[number]>();
  const pages = async function* pages() {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      yield threads.list({ archived: false, limit: PAGE_SIZE, offset });
    }
  };
  for await (const page of pages()) {
    for (const thread of page) {
      byId.set(thread.id, thread);
    }
    if (page.length < PAGE_SIZE) {
      break;
    }
  }
  return [...byId.values()];
};

export const listSummaries = async function listSummaries(sdk: Sdk): Promise<Summaries> {
  const [available, threads] = await Promise.all([
    insightAvailable(sdk),
    listActiveThreads(sdk.threads),
  ]);
  const summaries: Record<string, unknown> = {};
  if (!available) {
    return { insightAvailable: false, summaries };
  }
  await eachLimited(
    threads.filter((thread) => thread.archivedAt === null),
    PARALLEL_READS,
    async ({ id }) => {
      try {
        const metadata = await sdk.threads.getPluginMetadata({
          pluginId: INSIGHT_PLUGIN_ID,
          threadId: id,
        });
        if (metadata[INSIGHT_METADATA_KEY] !== undefined) {
          summaries[id] = metadata[INSIGHT_METADATA_KEY];
        }
      } catch {
        /* One unreadable thread must not hide the others. */
      }
    },
  );
  return { insightAvailable: true, summaries };
};

const canonical = function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};

export const summariesFingerprint = function summariesFingerprint(summaries: Summaries): string {
  return JSON.stringify(canonical(summaries));
};
