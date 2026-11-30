import { z } from "zod";
import { diffLines } from "./diff-lines";
import type { ReviewFile } from "./pr-files";
import { reviewThreadSchema } from "./review-threads";
import type { ReviewThread } from "./review-threads";

export const placedThreadSchema = z.object({
  lineNumber: z.number(),
  side: z.enum(["additions", "deletions"]),
  thread: reviewThreadSchema,
});
export type PlacedThread = z.infer<typeof placedThreadSchema>;

export const threadPlacementSchema = z.object({
  outdated: z.array(reviewThreadSchema),
  placed: z.array(placedThreadSchema),
});
export type ThreadPlacement = z.infer<typeof threadPlacementSchema>;

export const placeThreads = function placeThreads(
  files: ReviewFile[],
  threads: ReviewThread[],
): ThreadPlacement {
  const linesByPath = new Map(
    files.flatMap((file) =>
      file.patch === null ? [] : [[file.path, diffLines(file.patch)] as const],
    ),
  );
  const placement: ThreadPlacement = { outdated: [], placed: [] };
  for (const thread of threads) {
    const side = thread.side === "RIGHT" ? "additions" : "deletions";
    const lines = linesByPath.get(thread.path);
    if (thread.outdated || thread.line === null || !lines?.[side].has(thread.line)) {
      placement.outdated.push(thread);
    } else {
      placement.placed.push({ lineNumber: thread.line, side, thread });
    }
  }
  return placement;
};

export const visibleThreads = function visibleThreads(
  threads: ThreadPlacement,
  showResolved: boolean,
  revealedThreadIds: ReadonlySet<string>,
): ThreadPlacement {
  if (showResolved) {
    return threads;
  }
  const shows = (thread: ReviewThread) => !thread.resolved || revealedThreadIds.has(thread.id);
  return {
    outdated: threads.outdated.filter(shows),
    placed: threads.placed.filter(({ thread }) => shows(thread)),
  };
};

export interface CommentHolders {
  threadIds: Set<string>;
  paths: Set<string>;
}

export const commentHolders = function commentHolders(
  placement: ThreadPlacement,
  commentIds: ReadonlySet<string>,
): CommentHolders {
  const holds = (thread: ReviewThread) => thread.comments.some(({ id }) => commentIds.has(id));
  const placed = placement.placed.filter(({ thread }) => holds(thread));
  const outdated = placement.outdated.filter(holds);
  return {
    paths: new Set(placed.map(({ thread }) => thread.path)),
    threadIds: new Set([...placed.map(({ thread }) => thread.id), ...outdated.map(({ id }) => id)]),
  };
};

export const openThreadCounts = function openThreadCounts(placement: ThreadPlacement): {
  open: number;
  outdated: number;
} {
  const outdated = placement.outdated.filter((thread) => !thread.resolved).length;
  const placed = placement.placed.filter(({ thread }) => !thread.resolved).length;
  return { open: placed + outdated, outdated };
};

export interface OpenThread {
  thread: ReviewThread;
  line: number | null;
  outdated: boolean;
}

export const openThreads = function openThreads(placement: ThreadPlacement): OpenThread[] {
  return [
    ...placement.placed
      .filter(({ thread }) => !thread.resolved)
      .map(({ thread, lineNumber }) => ({ line: lineNumber, outdated: false, thread })),
    ...placement.outdated
      .filter((thread) => !thread.resolved)
      .map((thread) => ({ line: thread.originalLine, outdated: true, thread })),
  ];
};

export const threadsWithComments = function threadsWithComments(
  threads: ThreadPlacement,
  commentIds: readonly string[],
): ReviewThread[] {
  const wanted = new Set(commentIds);
  return [...threads.placed.map(({ thread }) => thread), ...threads.outdated].filter((thread) =>
    thread.comments.some(({ id }) => wanted.has(id)),
  );
};
