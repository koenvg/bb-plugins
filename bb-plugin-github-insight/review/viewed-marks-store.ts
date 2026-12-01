import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import type { ActionResult } from "../contract";
import type { PullRequestRef } from "../core/pr-ref";
import { storedViewedSchema } from "../core/viewed-marks";
import type { ViewedMarks } from "../core/viewed-marks";
import { createKeyedQueue } from "../core/keyed-queue";

export type ViewedMarksStore = ReturnType<typeof createViewedMarksStore>;

const keyOf = function keyOf({ owner, repo, number }: PullRequestRef): string {
  return `viewed:v1:${owner}/${repo}#${number}`;
};

const errorText = function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
};

export const createViewedMarksStore = function createViewedMarksStore(kv: PluginKvStorage) {
  const inOrder = createKeyedQueue();

  const read = async function read(key: string): Promise<ViewedMarks> {
    const stored = storedViewedSchema.safeParse(await kv.get(key));
    return stored.success ? stored.data.marks : {};
  };

  return {
    get: (pr: PullRequestRef) => read(keyOf(pr)),

    async update(
      pr: PullRequestRef,
      set: ViewedMarks,
      remove: readonly string[],
    ): Promise<ActionResult> {
      const key = keyOf(pr);
      try {
        return await inOrder(key, async () => {
          const removed = new Set(remove);
          const marks = Object.fromEntries(
            Object.entries({ ...(await read(key)), ...set }).filter(([path]) => !removed.has(path)),
          );
          if (Object.keys(marks).length === 0) {
            await kv.delete(key);
          } else {
            await kv.set(key, { marks, v: 1 });
          }
          return { kind: "ok" as const };
        });
      } catch (error) {
        return { kind: "error", message: errorText(error) };
      }
    },
  };
};
