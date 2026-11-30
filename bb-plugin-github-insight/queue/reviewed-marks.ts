import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PullRequestRef } from "../core/pr-ref";

const PREFIX = "reviewed:";

const markEntrySchema = z.object({
  headOid: z.string(),
  markedAt: z.number(),
  number: z.number(),
  owner: z.string(),
  repo: z.string(),
  v: z.literal(1),
});

export interface ReviewedMark {
  ref: PullRequestRef;
  headOid: string;
  markedAt: number;
}

export type ReviewedMarks = ReturnType<typeof createReviewedMarks>;

const markOf = function markOf(stored: unknown): ReviewedMark | null {
  const entry = markEntrySchema.safeParse(stored);
  if (!entry.success) {
    return null;
  }
  const { owner, repo, number, headOid, markedAt } = entry.data;
  return { headOid, markedAt, ref: { number, owner, repo } };
};

const keyOf = function keyOf({ owner, repo, number }: PullRequestRef): string {
  return `${PREFIX}${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
};

export const createReviewedMarks = function createReviewedMarks(
  kv: Pick<PluginKvStorage, "get" | "set" | "delete" | "list">,
  now: () => number,
) {
  return {
    delete: (ref: PullRequestRef) => kv.delete(keyOf(ref)),

    get: async (ref: PullRequestRef) => markOf(await kv.get(keyOf(ref))),

    async list(): Promise<ReviewedMark[]> {
      const result = await kv.list(PREFIX);
      const marks = await Promise.all(result.map(async (key) => markOf(await kv.get(key))));
      return marks.filter((mark) => mark !== null);
    },

    save: (ref: PullRequestRef, headOid: string) =>
      kv.set(keyOf(ref), {
        headOid,
        markedAt: now(),
        number: ref.number,
        owner: ref.owner.toLowerCase(),
        repo: ref.repo.toLowerCase(),
        v: 1,
      }),
  };
};
