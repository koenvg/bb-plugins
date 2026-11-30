import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";

const KEY = "review-seen";

const seenEntrySchema = z.object({ keys: z.array(z.string()), v: z.literal(1) });

export const createSeenPrs = function createSeenPrs(kv: Pick<PluginKvStorage, "get" | "set">) {
  return {
    async list(): Promise<Set<string>> {
      const entry = seenEntrySchema.safeParse(await kv.get(KEY));
      return new Set(entry.success ? entry.data.keys : []);
    },

    async remove(keys: string[]): Promise<void> {
      const entry = seenEntrySchema.safeParse(await kv.get(KEY));
      if (!entry.success) {
        return;
      }
      const removed = new Set(keys);
      await kv.set(KEY, { keys: entry.data.keys.filter((key) => !removed.has(key)), v: 1 });
    },

    replace: (keys: string[]) => kv.set(KEY, { keys, v: 1 }),
  };
};
