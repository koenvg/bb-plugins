import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";

const PREFIX = "review-prompt:";
const entrySchema = z.object({ prompt: z.string(), v: z.literal(1) });

export const createReviewPromptStore = function createReviewPromptStore(
  kv: Pick<PluginKvStorage, "get" | "set" | "delete" | "list">,
) {
  const read = async function read(projectId: string): Promise<string | null> {
    const entry = entrySchema.safeParse(await kv.get(`${PREFIX}${projectId}`));
    return entry.success ? entry.data.prompt : null;
  };

  return {
    async list(): Promise<Map<string, string>> {
      const keys = await kv.list(PREFIX);
      const entries = await Promise.all(
        keys.map(async (key) => {
          const projectId = key.slice(PREFIX.length);
          return [projectId, await read(projectId)] as const;
        }),
      );
      return new Map(
        entries.filter((entry): entry is readonly [string, string] => entry[1] !== null),
      );
    },

    read,

    save: async (projectId: string, prompt: string | null) => {
      if (prompt === null || prompt.trim() === "") {
        await kv.delete(`${PREFIX}${projectId}`);
        return;
      }
      await kv.set(`${PREFIX}${projectId}`, { prompt, v: 1 });
    },
  };
};
