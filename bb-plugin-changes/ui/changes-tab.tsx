import { canMark } from "../core/viewed-files";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Virtualizer } from "@pierre/diffs";
import { VirtualizerContext } from "@pierre/diffs/react";
import type { ReactNode } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { diffLines } from "../../review-ui/diff-lines";
import { DiffStat } from "../../review-ui/diff-stat";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../../review-ui/styles";
import type { DiffView } from "../../review-ui/review-file-diff";
import type { rpcContract } from "../contract";
import { targetKey, messageOf } from "../core/changes";
import type { BranchCommit, ChangedFile, DiffTarget } from "../core/changes";
import { pendingReviews } from "../core/pending-review";
import type { OpenForm, PendingComment } from "../core/pending-review";
import { placeByAnchor } from "../core/place-comments";
import type { FileLines } from "../core/place-comments";
import { buildReviewPrompt, sortComments } from "../core/review-prompt";
import { compareFilePaths } from "../core/file-order";
import { FileOutline } from "./file-outline";
import { FileSection } from "./file-section";
import { NotInDiff } from "./not-in-diff";
import { SendFeedbackDialog } from "./send-feedback-dialog";
import { useChanges } from "./use-changes";
import { clearChangesDestination, useChangesDestination } from "./changes-navigation";
import { useFileNavigation } from "./use-file-navigation";
import { usePatches } from "./use-patches";
import type { LoadedChanges, PatchState, Patches } from "./use-patches";
import { usePendingReview } from "./use-pending-review";
import { useViewed } from "./use-viewed";
import type { Viewed } from "./use-viewed";

const LoadError = ({
  message,
  retry,
  busy,
}: {
  message: string;
  retry: () => void;
  busy: boolean;
}) => (
  <div
    role="alert"
    className="m-3 flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm"
  >
    <span className="min-w-0 break-words text-destructive">{message}</span>
    <button
      type="button"
      className={cn(SECONDARY_BUTTON, "ml-auto")}
      onClick={retry}
      disabled={busy}
    >
      Retry
    </button>
  </div>
);

const Notice = ({ children }: { children: ReactNode }) => (
  <output className="block m-3 rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
    {children}
  </output>
);

const DiffSummary = ({
  files,
  viewed,
}: {
  files: readonly ChangedFile[];
  viewed: { viewed: number; markable: number } | null;
}) => {
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <span
      data-testid="diff-summary"
      className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums"
    >
      {files.length} {files.length === 1 ? "file" : "files"}
      <DiffStat additions={additions} deletions={deletions} />
      {viewed !== null && viewed.markable > 0 && (
        <span>
          {viewed.viewed}/{viewed.markable} viewed
        </span>
      )}
    </span>
  );
};

const VIEWS = [
  { icon: "ListView", label: "Unified view", view: "unified" },
  { icon: "Columns2", label: "Split view", view: "split" },
] as const;

const ViewToggle = ({ view, onChange }: { view: DiffView; onChange: (view: DiffView) => void }) => (
  <fieldset
    aria-label="Diff view"
    className="flex items-center gap-0.5 rounded-md border border-border p-0.5"
  >
    {VIEWS.map((option) => (
      <button
        key={option.view}
        type="button"
        aria-label={option.label}
        title={option.label}
        aria-pressed={view === option.view}
        className={cn(
          "inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          view === option.view && "bg-muted text-foreground",
        )}
        onClick={() => onChange(option.view)}
      >
        <Icon name={option.icon} className="size-3.5" />
      </button>
    ))}
  </fieldset>
);

const ALL_CHANGES: DiffTarget = { kind: "all" };

const parseTarget = function parseTarget(value: string): DiffTarget {
  if (value.startsWith("commit:")) {
    return { kind: "commit", sha: value.slice("commit:".length) };
  }
  if (value === "uncommitted") {
    return { kind: "uncommitted" };
  }
  if (value === "branch_committed") {
    return { kind: "branch_committed" };
  }
  return ALL_CHANGES;
};

const STATIC_TARGETS = [
  { label: "All changes", value: "all" },
  { label: "Uncommitted", value: "uncommitted" },
  { label: "Committed on branch", value: "branch_committed" },
] as const;

const TargetPicker = ({
  target,
  commits,
  onChange,
}: {
  target: DiffTarget;
  commits: readonly BranchCommit[];
  onChange: (target: DiffTarget) => void;
}) => {
  const selectedCommitMissing =
    target.kind === "commit" && !commits.some((commit) => commit.sha === target.sha);
  return (
    <select
      aria-label="Diff target"
      className="h-7 rounded-md border border-border bg-background px-2 text-xs"
      value={target.kind === "commit" ? targetKey(target) : target.kind}
      onChange={(event) => onChange(parseTarget(event.target.value))}
    >
      {STATIC_TARGETS.map(({ value, label }) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
      {selectedCommitMissing && <option value={targetKey(target)}>{target.sha.slice(0, 7)}</option>}
      {commits.map((commit) => (
        <option key={commit.sha} value={`commit:${commit.sha}`}>
          {commit.shortSha} {commit.subject}
        </option>
      ))}
    </select>
  );
};

const useSendFeedback = function useSendFeedback(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [dialog, setDialog] = useState<FeedbackDialog | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const open = function open(comments: readonly PendingComment[]) {
    const snapshot = sortComments(comments);
    setStatus(null);
    setDialog({
      comments: snapshot,
      error: null,
      prompt: buildReviewPrompt(snapshot),
      sending: false,
    });
  };

  const send = async function send(text: string) {
    if (dialog === null) {
      return;
    }
    const { comments } = dialog;
    setDialog({ ...dialog, error: null, sending: true });
    const result = await rpc
      .call("sendFeedback", { text, threadId })
      .catch((error: unknown) => ({ kind: "error" as const, message: messageOf(error) }));
    if (result.kind === "error") {
      setDialog((current) => current && { ...current, error: result.message, sending: false });
      return;
    }
    pendingReviews.removeComments(
      threadId,
      comments.map((comment) => comment.id),
    );
    setDialog(null);
    setStatus(result.delivery === "queued" ? "Queued until the agent is idle" : "Sent to agent");
  };

  return {
    close: () => setDialog(null),
    dialog,
    open,
    send,
    status,
  };
};

const fileLines = function fileLines(file: ChangedFile, state: PatchState): FileLines {
  if (!canMark(file)) {
    return "absent";
  }
  if (state.kind === "loaded") {
    return diffLines(state.patch);
  }
  return state.kind === "loading" ? "pending" : "absent";
};

const byPath = function byPath(a: ChangedFile, b: ChangedFile): number {
  return compareFilePaths(a.path, b.path);
};

const countByPath = function countByPath(
  comments: readonly PendingComment[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { path } of comments) {
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
};

const NO_FORMS: readonly OpenForm[] = [];

const NONE: readonly PendingComment[] = [];

const FileList = ({
  threadId,
  changes,
  imagesActive,
  imageGeneration,
  patches,
  viewed,
  comments,
  openForms,
  view,
}: FileListProps) => {
  const linesByPath = useMemo(
    () =>
      new Map(
        changes.files.map((file) => [file.path, fileLines(file, patches.stateOf(file.path))]),
      ),
    [changes.files, patches],
  );
  const linesOf = useCallback(
    (path: string): FileLines => linesByPath.get(path) ?? "absent",
    [linesByPath],
  );
  const placedComments = useMemo(
    () => placeByAnchor(comments, (comment) => comment, linesOf),
    [comments, linesOf],
  );
  const placedForms = useMemo(
    () => placeByAnchor(openForms.values(), (form) => form.anchor, linesOf),
    [openForms, linesOf],
  );

  useEffect(() => {
    for (const comment of comments) {
      if (linesByPath.has(comment.path)) {
        patches.load(comment.path);
      }
    }
    for (const { anchor } of openForms.values()) {
      if (linesByPath.has(anchor.path)) {
        patches.load(anchor.path);
      }
    }
  }, [comments, openForms, linesByPath, patches]);

  if (
    changes.files.length === 0 &&
    placedComments.notInDiff.length === 0 &&
    placedForms.notInDiff.length === 0
  ) {
    return <Notice>No changes</Notice>;
  }
  return (
    <>
      <NotInDiff
        threadId={threadId}
        comments={placedComments.notInDiff}
        forms={placedForms.notInDiff}
      />
      {changes.files.map((file) => {
        const lines = linesByPath.get(file.path);
        return (
          <FileSection
            key={file.path}
            threadId={threadId}
            environmentId={changes.environmentId}
            imageBasis={changes.imageBasis}
            imagesActive={imagesActive}
            imageGeneration={imageGeneration}
            contextCurrent={patches.currentPatch(file.path) !== null}
            file={file}
            patch={patches.stateOf(file.path)}
            lines={lines === undefined || typeof lines === "string" ? null : lines}
            loadPatch={patches.load}
            comments={placedComments.byPath.get(file.path) ?? NONE}
            openForms={placedForms.byPath.get(file.path) ?? NO_FORMS}
            view={view}
            viewed={viewed.of(file.path)}
          />
        );
      })}
    </>
  );
};

const ICON_BUTTON =
  "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50";

const NO_FILES: readonly ChangedFile[] = [];

const changesNotice = (
  result: ReturnType<typeof useChanges>["result"],
  refresh: () => void,
  loading: boolean,
) => {
  if (result === null) {
    return <Notice>Loading changes…</Notice>;
  }
  if (result.kind === "no_git") {
    return <Notice>No git repository for this thread</Notice>;
  }
  if (result.kind === "error") {
    return <LoadError message={result.message} retry={refresh} busy={loading} />;
  }
  return null;
};

const useDestinationNavigation = ({
  destination,
  handleJumpTo,
  loaded,
  loadedTarget,
  loading,
  paths,
  refresh,
  target,
  threadId,
}: {
  destination: ReturnType<typeof useChangesDestination>;
  handleJumpTo: (path: string) => void;
  loaded: LoadedChanges | null;
  loadedTarget: DiffTarget | null;
  loading: boolean;
  paths: readonly string[];
  refresh: () => void;
  target: DiffTarget;
  threadId: string;
}) => {
  const refreshedDestination = useRef<typeof destination>(undefined);
  useLayoutEffect(() => {
    if (destination === undefined || targetKey(target) !== targetKey(destination.target)) {
      return;
    }
    if (destination.path !== undefined) {
      if (loadedTarget !== target || loading) {
        return;
      }
      if (
        loaded !== null &&
        !paths.includes(destination.path) &&
        refreshedDestination.current !== destination
      ) {
        refreshedDestination.current = destination;
        refresh();
        return;
      }
      handleJumpTo(destination.path);
    }
    clearChangesDestination(threadId, destination);
  }, [destination, handleJumpTo, loaded, loadedTarget, loading, paths, refresh, target, threadId]);
};

const useDestinationTarget = (threadId: string) => {
  const destination = useChangesDestination(threadId);
  const [target, setTarget] = useState<DiffTarget>(() => destination?.target ?? ALL_CHANGES);
  const [appliedDestination, setAppliedDestination] = useState(destination);
  if (destination !== appliedDestination) {
    setAppliedDestination(destination);
    if (destination !== undefined && targetKey(target) !== targetKey(destination.target)) {
      setTarget(destination.target);
    }
  }
  const chooseTarget = (next: DiffTarget) => {
    if (destination !== undefined) {
      clearChangesDestination(threadId, destination);
    }
    setTarget(next);
  };
  return { chooseTarget, destination, target };
};

const ChangesTabContent = ({ threadId }: { threadId: string }) => {
  const { chooseTarget, destination, target } = useDestinationTarget(threadId);
  const [view, setView] = useState<DiffView>("unified");
  const { result, loadedTarget, loading, generation, refresh } = useChanges(threadId, target);
  const review = usePendingReview(threadId);
  const feedback = useSendFeedback(threadId);
  const loaded = result?.kind === "ok" ? result : null;
  const sorted = useMemo(
    () => loaded && { ...loaded, files: loaded.files.toSorted(byPath) },
    [loaded],
  );
  const patches = usePatches(threadId, sorted);
  const viewed = useViewed(threadId, sorted?.viewedTarget ?? loadedTarget, sorted, patches);
  const files = sorted?.files ?? NO_FILES;
  const commentCounts = useMemo(() => countByPath(review.comments), [review.comments]);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const scrollArea = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const navigation = useFileNavigation(scrollArea, content, paths);
  const virtualizer = useMemo(() => new Virtualizer(), []);
  useLayoutEffect(() => {
    const area = scrollArea.current;
    const body = content.current;
    if (area === null || body === null) {
      return;
    }
    virtualizer.setup(area, body);
    return () => virtualizer.cleanUp();
  }, [virtualizer]);

  const { load: loadPatch } = patches;
  const { jumpTo } = navigation;
  const handleJumpTo = useCallback(
    (path: string) => {
      const file = files.find((entry) => entry.path === path);
      if (file !== undefined && canMark(file)) {
        loadPatch(path);
      }
      jumpTo(path);
    },
    [files, jumpTo, loadPatch],
  );
  useDestinationNavigation({
    destination,
    handleJumpTo,
    loaded,
    loadedTarget,
    loading,
    paths,
    refresh,
    target,
    threadId,
  });

  const handleSend = feedback.send;
  const handleClose = feedback.close;
  return (
    <div className="@container flex h-full flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <TargetPicker target={target} commits={loaded?.commits ?? []} onChange={chooseTarget} />
          {loaded !== null && <DiffSummary files={files} viewed={viewed.counts} />}
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {viewed.error !== null && (
            <span role="alert" className="mr-1.5 text-xs text-destructive">
              {viewed.error}
            </span>
          )}
          {feedback.status !== null && (
            <output className="mr-1.5 text-xs text-muted-foreground">{feedback.status}</output>
          )}
          <ViewToggle view={view} onChange={setView} />
          <button
            type="button"
            aria-label={loading ? "Refreshing…" : "Refresh"}
            title="Refresh"
            className={ICON_BUTTON}
            disabled={loading}
            onClick={refresh}
          >
            <Icon
              name="ArrowReloadHorizontal"
              className={cn("size-4", loading && "animate-spin motion-reduce:animate-none")}
            />
          </button>
          <button
            type="button"
            className={cn(PRIMARY_BUTTON, "ml-1.5")}
            disabled={review.comments.length === 0}
            onClick={() => feedback.open(review.comments)}
          >
            Send feedback ({review.comments.length})
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        {files.length > 0 && (
          <FileOutline
            key={targetKey(target)}
            files={files}
            commentCounts={commentCounts}
            current={navigation.current}
            onSelect={handleJumpTo}
          />
        )}
        <div ref={scrollArea} data-diff-scroll-area className="min-h-0 flex-1 overflow-y-auto">
          <VirtualizerContext.Provider value={virtualizer}>
            <div ref={content}>
              {sorted === null ? (
                changesNotice(result, refresh, loading)
              ) : (
                <FileList
                  threadId={threadId}
                  changes={sorted}
                  imageGeneration={generation}
                  imagesActive={
                    !loading &&
                    (!loaded?.imageBasis ||
                      JSON.stringify(loaded.imageBasis.target) === JSON.stringify(target))
                  }
                  patches={patches}
                  viewed={viewed}
                  comments={review.comments}
                  openForms={review.openForms}
                  view={view}
                />
              )}
            </div>
          </VirtualizerContext.Provider>
        </div>
      </div>
      {feedback.dialog !== null && (
        <SendFeedbackDialog
          initialPrompt={feedback.dialog.prompt}
          sending={feedback.dialog.sending}
          error={feedback.dialog.error}
          onSend={handleSend}
          onClose={handleClose}
        />
      )}
    </div>
  );
};

export const ChangesTab = ({ threadId }: { threadId: string }) => (
  <ChangesTabContent key={threadId} threadId={threadId} />
);

interface FileListProps {
  threadId: string;
  changes: LoadedChanges;
  imagesActive: boolean;
  imageGeneration: number;
  patches: Patches;
  viewed: Viewed;
  comments: readonly PendingComment[];
  openForms: ReadonlyMap<string, OpenForm>;
  view: DiffView;
}

interface FeedbackDialog {
  comments: readonly PendingComment[];
  prompt: string;
  sending: boolean;
  error: string | null;
}
