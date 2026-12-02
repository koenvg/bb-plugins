import type { DiffSide } from "./diff-lines";
import type { ListedCommentDraft } from "./review-drafts";
import { visibleThreads } from "./thread-placement";
import type { ThreadPlacement } from "./thread-placement";

export interface CommentStop {
  kind: "thread" | "draft";
  id: string;
  filePath: string | null;
}

interface FileComment {
  stop: CommentStop;
  line: number;
  side: DiffSide;
}

const SIDE_ORDER: Record<DiffSide, number> = { LEFT: 0, RIGHT: 1 };
const KIND_ORDER: Record<CommentStop["kind"], number> = { draft: 1, thread: 0 };

const byPlaceInFile = function byPlaceInFile(a: FileComment, b: FileComment): number {
  return (
    a.line - b.line ||
    SIDE_ORDER[a.side] - SIDE_ORDER[b.side] ||
    KIND_ORDER[a.stop.kind] - KIND_ORDER[b.stop.kind]
  );
};

export const commentStops = function commentStops({
  files,
  threads,
  olderDrafts,
  drafts,
  showResolved,
  revealedThreadIds,
}: {
  files: readonly { path: string }[];
  threads: ThreadPlacement;
  olderDrafts: readonly ListedCommentDraft[];
  drafts: readonly ListedCommentDraft[];
  showResolved: boolean;
  revealedThreadIds: ReadonlySet<string>;
}): CommentStop[] {
  const visible = visibleThreads(threads, showResolved, revealedThreadIds);
  const byPath = new Map<string, FileComment[]>(files.map((file) => [file.path, []]));
  for (const { thread, side, lineNumber } of visible.placed) {
    byPath.get(thread.path)?.push({
      line: lineNumber,
      side: side === "deletions" ? "LEFT" : "RIGHT",
      stop: { filePath: thread.path, id: thread.id, kind: "thread" },
    });
  }
  for (const draft of drafts) {
    byPath.get(draft.path)?.push({
      line: draft.line,
      side: draft.side,
      stop: { filePath: draft.path, id: draft.id, kind: "draft" },
    });
  }
  return [
    ...olderDrafts.map((draft): CommentStop => ({ filePath: null, id: draft.id, kind: "draft" })),
    ...visible.outdated.map((thread): CommentStop => ({
      filePath: null,
      id: thread.id,
      kind: "thread",
    })),
    ...[...byPath.values()].flatMap((comments) =>
      comments.toSorted(byPlaceInFile).map(({ stop }) => stop),
    ),
  ];
};
