import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createKeyedQueue } from "../core/keyed-queue";
import type { PullRequestRef } from "../core/pr-ref";

const seenEntrySchema = z.object({ ids: z.array(z.string()), v: z.literal(1) });

const keyOf = function keyOf({ owner, repo, number }: PullRequestRef): string {
  return `comment-seen:v1:${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
};

export const createSeenComments = function createSeenComments(
  kv: Pick<PluginKvStorage, "get" | "set" | "delete">,
) {
  const inOrder = createKeyedQueue();

  const read = async function read(key: string): Promise<Set<string>> {
    const entry = seenEntrySchema.safeParse(await kv.get(key));
    return new Set(entry.success ? entry.data.ids : []);
  };

  return {
    add(pr: PullRequestRef, ids: readonly string[]): Promise<void> {
      const key = keyOf(pr);
      return inOrder(key, async () => {
        const seen = await read(key);
        for (const id of ids) {
          seen.add(id);
        }
        if (seen.size > 0) {
          await kv.set(key, { ids: [...seen], v: 1 });
        }
      });
    },

    delete(pr: PullRequestRef): Promise<void> {
      const key = keyOf(pr);
      return inOrder(key, () => kv.delete(key));
    },

    get: (pr: PullRequestRef) => read(keyOf(pr)),
  };
};
