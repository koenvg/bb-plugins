import { isVideoPath } from "../core/video-content";
import { ReviewVideoDiff } from "../../review-ui/video-diff";
import { contextEligibility, prepareContextControls, useFileContext } from "./use-file-context";
import type { Snapshot } from "../core/text-context";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import {
  useRpc,
  useBbNavigate,
  experimental_useCodeTheme as useCodeTheme,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import type { ChangesBasis, ChangedFile } from "../core/changes";
import { isRasterPath } from "../core/image-content";
import { ReviewImageDiff, imageBlobResult } from "../../review-ui/image-diff";
import type { ImageSide } from "../../review-ui/image-diff";
import { Icon } from "@/components/ui/icon";
import { parsePatchFiles } from "@pierre/diffs";
import type { DiffLineAnnotation, FileDiffMetadata } from "@pierre/diffs";
import { diffLines, commentAnchorLine } from "../../review-ui/diff-lines";
import type { DiffLines } from "../../review-ui/diff-lines";
import { DiffStat } from "../../review-ui/diff-stat";
import { InlineCommentForm } from "../../review-ui/inline-comment-form";
import { PendingCommentCard } from "../../review-ui/pending-comment-card";
import { ReviewFileDiff } from "../../review-ui/review-file-diff";
import type { DiffView } from "../../review-ui/review-file-diff";
import { CollapseButton, ViewedCheckbox } from "../../review-ui/viewed-controls";
import { canMark } from "../core/viewed-files";
import { anchorKey, pendingReviews } from "../core/pending-review";
import type { CommentAnchor, OpenForm, PendingComment } from "../core/pending-review";
import type { PatchState } from "./use-patches";
import type { FileViewedState } from "./use-viewed";

type Annotation = { kind: "comment"; comment: PendingComment } | { kind: "form"; form: OpenForm };
type HeaderControl = "collapse" | "filename" | "open" | "viewed";

interface FileSectionProps {
  threadId: string;
  environmentId: string;
  imageBasis?: ChangesBasis | null;
  imagesActive?: boolean;
  imageGeneration?: number;
  contextCurrent?: boolean;
  file: ChangedFile;
  patch: PatchState;
  lines: DiffLines | null;
  loadPatch: (path: string) => void;
  comments: readonly PendingComment[];
  openForms: readonly OpenForm[];
  view: DiffView;
  viewed: FileViewedState;
}

type Nearness = { kind: "unseen" } | { kind: "near" } | { kind: "parked"; height: number };

const UNSEEN: Nearness = { kind: "unseen" };
const NEAR: Nearness = { kind: "near" };
const useNearness = function useNearness<T extends Element>() {
  const ref = useRef<T>(null);
  const [nearness, setNearness] = useState<Nearness>(UNSEEN);
  useEffect(() => {
    const element = ref.current;
    if (element === null) {
      return;
    }
    const root = element.closest("[data-diff-scroll-area]");
    const enter = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearness(NEAR);
        }
      },
      { root, rootMargin: "800px 0px" },
    );
    const leave = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry !== undefined && !entry.isIntersecting) {
          const { height } = entry.boundingClientRect;
          setNearness((current) =>
            current.kind === "near" ? { height, kind: "parked" } : current,
          );
        }
      },
      { root, rootMargin: "4000px 0px" },
    );
    enter.observe(element);
    leave.observe(element);
    return () => {
      enter.disconnect();
      leave.disconnect();
    };
  }, []);
  return { nearness, ref };
};

const parseFileDiff = function parseFileDiff(patch: string): FileDiffMetadata | null {
  try {
    const files = parsePatchFiles(patch, { throwOnError: true }).flatMap((parsed) => parsed.files);
    return files.length === 1 ? files[0] : null;
  } catch {
    return null;
  }
};

const CHEVRONS = {
  collapsed: <Icon name="ChevronRight" className="size-3.5" />,
  expanded: <Icon name="ChevronDown" className="size-3.5" />,
};

const FileHeaderRow = ({
  file,
  openFileButton,
  viewed,
  contextAction,
}: {
  file: ChangedFile;
  openFileButton: ReactNode;
  viewed?: FileViewedState;
  contextAction?: ReactNode;
}) => {
  const fullPath = file.previousPath === null ? file.path : `${file.previousPath} → ${file.path}`;
  const statusLabel = `${file.status.replace("_", " ")} file`;
  const Filename = viewed === undefined ? "span" : "button";
  return (
    <div className="flex min-h-11 w-full min-w-0 items-center gap-2 px-4 text-[13px]">
      {viewed !== undefined && (
        <CollapseButton
          path={file.path}
          collapsed={viewed.collapsed}
          onToggle={() => viewed.toggleCollapsed()}
          icons={CHEVRONS}
        />
      )}
      <span title={statusLabel} className="shrink-0 text-muted-foreground">
        <span className="sr-only">{statusLabel}</span>
        <Icon name="File" aria-hidden="true" className="size-3.5" />
      </span>
      <Filename
        type={viewed === undefined ? undefined : "button"}
        aria-label={viewed === undefined ? undefined : `Toggle diff for ${file.path}`}
        aria-expanded={viewed === undefined ? undefined : !viewed.collapsed}
        onClick={viewed?.toggleCollapsed}
        className="flex min-w-0 items-center gap-2 rounded text-left enabled:cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        title={fullPath}
      >
        {file.previousPath !== null && (
          <>
            <span dir="rtl" className="min-w-0 truncate text-muted-foreground">
              <bdi>{file.previousPath}</bdi>
            </span>
            <span aria-hidden="true" className="shrink-0">
              {" → "}
            </span>
          </>
        )}
        <span dir="rtl" className="min-w-0 truncate">
          <bdi>{file.path}</bdi>
        </span>
      </Filename>
      {openFileButton}
      {contextAction}
      <span className="ml-auto flex shrink-0 items-center gap-3 whitespace-nowrap">
        <DiffStat additions={file.additions} deletions={file.deletions} />
        {viewed !== undefined && (
          <ViewedCheckbox
            path={file.path}
            checked={viewed.viewed}
            disabled={!viewed.canToggleViewed}
            onToggle={() => viewed.toggleViewed()}
          />
        )}
      </span>
    </div>
  );
};

const FileNotice = ({
  file,
  openFileButton,
  children,
}: {
  file: ChangedFile;
  openFileButton: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex flex-col text-sm">
    <FileHeaderRow file={file} openFileButton={openFileButton} />
    <span className="px-4 pb-2 text-xs text-muted-foreground">{children}</span>
  </div>
);

const OpenFileButton = ({ environmentId, file }: { environmentId: string; file: ChangedFile }) => {
  const navigate = useBbNavigate();
  const [error, setError] = useState<string | null>(null);
  const deleted = file.status === "deleted";
  const label = `Open ${file.path} in file viewer`;

  const open = function open() {
    try {
      const accepted = navigate.experimental_openFilePreview({
        location: null,
        target: { environmentId, kind: "workspace", path: file.path },
      });
      setError(accepted ? null : `Could not open ${file.path} in file viewer`);
    } catch {
      setError(`Could not open ${file.path} in file viewer`);
    }
  };

  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={deleted ? "Deleted files cannot be opened in the live workspace" : label}
        disabled={deleted}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          open();
        }}
      >
        <Icon name="ArrowUpRight" aria-hidden="true" className="size-3.5" />
      </button>
      {error !== null && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </>
  );
};

const FileDiffWithComments = ({
  threadId,
  imageBasis,
  imagesActive,
  imageGeneration = 0,
  contextCurrent,
  file,
  patch,
  lines,
  comments,
  openForms,
  view,
  viewed,
  openFileButton,
  parked,
  sectionRef,
}: Omit<FileSectionProps, "patch" | "loadPatch" | "environmentId"> & {
  patch: string;
  openFileButton: ReactNode;
  parked: boolean;
  sectionRef: RefObject<HTMLElement | null>;
}) => {
  const theme = useCodeTheme();
  const fileDiff = useMemo(() => parseFileDiff(patch), [patch]);
  const originalLines = useMemo(() => lines ?? diffLines(patch), [lines, patch]);
  const snapshot = useMemo(
    (): Snapshot | null =>
      imageBasis && imagesActive && contextCurrent && !viewed.collapsed
        ? { basis: imageBasis, file, generation: imageGeneration, patch, threadId }
        : null,
    [
      threadId,
      imageBasis,
      imagesActive,
      contextCurrent,
      viewed.collapsed,
      imageGeneration,
      file,
      patch,
    ],
  );
  const unavailable = useMemo(() => contextEligibility(snapshot, fileDiff), [snapshot, fileDiff]);
  const { state: context, activate } = useFileContext(unavailable === null ? snapshot : null);
  useEffect(() => {
    const section = sectionRef.current;
    if (!section || parked || unavailable !== null || context.kind !== "idle") {
      return;
    }
    const root = section.closest("[data-diff-scroll-area]");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) {
          void activate();
        }
      },
      { root, rootMargin: "0px" },
    );
    observer.observe(section);
    return () => observer.disconnect();
  }, [sectionRef, parked, unavailable, context.kind, activate]);
  const header = useRef<HTMLDivElement>(null);
  const headerFocus = useRef<{ control: HeaderControl; focused: Element } | null>(null);
  const commentFocusRequest = useRef<{
    anchor: string;
    focused: Element | null;
    selection?: [number, number, HTMLTextAreaElement["selectionDirection"]];
    buttonType?: string;
  } | null>(null);
  const restoreCommentFocus = function restoreCommentFocus(
    anchor: CommentAnchor,
    textarea: HTMLTextAreaElement,
  ) {
    const request = commentFocusRequest.current;
    if (request?.anchor !== anchorKey(anchor) || !textarea.isConnected) {
      return;
    }
    commentFocusRequest.current = null;
    const focused = document.activeElement;
    if (focused !== request.focused && focused !== document.body) {
      return;
    }
    if (request.buttonType) {
      textarea.form
        ?.querySelector<HTMLButtonElement>(`button[type="${request.buttonType}"]`)
        ?.focus({ preventScroll: true });
      return;
    }
    textarea.focus({ preventScroll: true });
    if (request.selection) {
      textarea.setSelectionRange(...request.selection);
    }
  };
  const headerLabels = useMemo<Record<HeaderControl, string>>(
    () => ({
      collapse: `${viewed.collapsed ? "Expand" : "Collapse"} ${file.path}`,
      filename: `Toggle diff for ${file.path}`,
      open: `Open ${file.path} in file viewer`,
      viewed: `Viewed ${file.path}`,
    }),
    [viewed.collapsed, file.path],
  );
  const captureHeaderFocus = useCallback(() => {
    headerFocus.current = null;
    const focused = document.activeElement;
    if (focused && header.current?.contains(focused)) {
      const control = (["collapse", "filename", "open", "viewed"] as const).find(
        (candidate) => focused.getAttribute("aria-label") === headerLabels[candidate],
      );
      headerFocus.current = control ? { control, focused } : null;
    }
  }, [headerLabels]);
  const attachHeader = useCallback(
    (element: HTMLDivElement | null) => {
      header.current = element;
      return () => {
        captureHeaderFocus();
        const focused = document.activeElement;
        if (sectionRef.current?.contains(focused)) {
          const anchor = focused?.closest<HTMLElement>("[data-draft-anchor]")?.dataset.draftAnchor;
          if (anchor && focused instanceof HTMLTextAreaElement) {
            commentFocusRequest.current = {
              anchor,
              focused,
              selection: [focused.selectionStart, focused.selectionEnd, focused.selectionDirection],
            };
          } else if (anchor && focused instanceof HTMLButtonElement) {
            commentFocusRequest.current = { anchor, buttonType: focused.type, focused };
          }
        }
        header.current = null;
      };
    },
    [captureHeaderFocus, sectionRef],
  );
  useLayoutEffect(() => {
    const request = headerFocus.current;
    headerFocus.current = null;
    const focused = document.activeElement;
    if (
      !request ||
      (focused !== request.focused && (focused !== document.body || request.focused.isConnected))
    ) {
      return;
    }
    const elements = header.current?.querySelectorAll<HTMLElement>("[aria-label]");
    if (elements) {
      for (let index = 0; index < elements.length; index += 1) {
        const element = elements.item(index);
        if (element.getAttribute("aria-label") === headerLabels[request.control]) {
          element.focus({ preventScroll: true });
          break;
        }
      }
    }
  });
  const [commentNotice, setCommentNotice] = useState({
    imageGeneration,
    patch,
    show: false,
    threadId,
  });
  const sameNoticeScope =
    commentNotice.patch === patch &&
    commentNotice.imageGeneration === imageGeneration &&
    commentNotice.threadId === threadId;
  if (!sameNoticeScope) {
    setCommentNotice({ imageGeneration, patch, show: false, threadId });
  }
  let contextAction: ReactNode = null;
  if (context.kind === "loading") {
    contextAction = (
      <output className="shrink-0 px-2 py-1 text-xs text-muted-foreground">Loading context…</output>
    );
  } else if (context.kind === "failed" && context.error.code === "read") {
    contextAction = (
      <button
        type="button"
        onClick={() => {
          void activate();
        }}
        className="shrink-0 cursor-pointer rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        Retry context
      </button>
    );
  }
  const contextNotice = context.kind === "failed" ? context.error.message : unavailable || null;
  const annotations = useMemo(
    (): DiffLineAnnotation<Annotation>[] => [
      ...comments.map((comment) => ({
        lineNumber: comment.line,
        metadata: { comment, kind: "comment" as const },
        side: comment.side,
      })),
      ...openForms.map((form) => ({
        lineNumber: form.anchor.line,
        metadata: { form, kind: "form" as const },
        side: form.anchor.side,
      })),
    ],
    [comments, openForms],
  );
  if (fileDiff === null) {
    return (
      <FileNotice file={file} openFileButton={openFileButton}>
        Diff not available
      </FileNotice>
    );
  }
  if (parked && !viewed.collapsed) {
    return <FileHeaderRow file={file} openFileButton={openFileButton} viewed={viewed} />;
  }
  return (
    <ReviewFileDiff
      key={context.kind === "ready" ? context.diff.cacheKey : `partial-${imageGeneration}`}
      fileDiff={context.kind === "ready" ? context.diff : fileDiff}
      collapsedContextThreshold={0}
      onPostRender={prepareContextControls}
      annotations={annotations}
      view={view}
      theme={theme}
      collapsed={viewed.collapsed}
      customHeader={
        <div ref={attachHeader} onClickCapture={captureHeaderFocus} className="w-full">
          <FileHeaderRow
            file={file}
            openFileButton={openFileButton}
            viewed={viewed}
            contextAction={contextAction}
          />
          {contextNotice && (
            <output className="block px-4 pb-2 text-xs text-muted-foreground">
              {contextNotice}
            </output>
          )}
          {sameNoticeScope && commentNotice.show && (
            <output className="block px-4 pb-2 text-xs text-muted-foreground">
              Revealed context is read-only. Comment on a line in the original diff.
            </output>
          )}
        </div>
      }
      onAddComment={(side, line) => {
        if (!originalLines[side].has(line)) {
          setCommentNotice({ imageGeneration, patch, show: true, threadId });
          return;
        }
        if (commentNotice.show) {
          setCommentNotice({ imageGeneration, patch, show: false, threadId });
        }
        const anchor = { path: file.path, ...commentAnchorLine(originalLines, side, line) };
        const key = anchorKey(anchor);
        if (!pendingReviews.get(threadId).openForms.has(key)) {
          commentFocusRequest.current = { anchor: key, focused: document.activeElement };
          pendingReviews.openForm(threadId, anchor);
        }
      }}
      renderAnnotation={({ metadata }) =>
        metadata.kind === "comment" ? (
          <PendingCommentCard
            body={metadata.comment.body}
            onRemove={() => pendingReviews.removeComments(threadId, [metadata.comment.id])}
          />
        ) : (
          <div data-draft-anchor={anchorKey(metadata.form.anchor)}>
            <InlineCommentForm
              text={metadata.form.text}
              focusOnMount={(textarea) => restoreCommentFocus(metadata.form.anchor, textarea)}
              onTextChange={(text) =>
                pendingReviews.setFormText(threadId, metadata.form.anchor, text)
              }
              onSubmit={() =>
                pendingReviews.addComment(threadId, metadata.form.anchor, metadata.form.text.trim())
              }
              onCancel={() => pendingReviews.closeForm(threadId, metadata.form.anchor)}
            />
          </div>
        )
      }
    />
  );
};

const previewRevisions = (basis: ChangesBasis | null) => {
  const target = basis?.target;
  let beforeRevision = basis?.mergeBaseRef;
  let afterRevision = basis?.headSha;
  if (target?.kind === "commit") {
    beforeRevision = `${target.sha} first parent`;
    afterRevision = target.sha;
  } else if (target?.kind === "uncommitted") {
    beforeRevision = basis?.headSha;
    afterRevision = "Live working tree (at read time)";
  } else if (target?.kind === "all") {
    afterRevision = "Live working tree (at read time)";
  }
  return { afterRevision, beforeRevision };
};

const ChangesPreview = ({
  threadId,
  file,
  basis,
  active,
  generation,
  openFileButton,
}: {
  threadId: string;
  file: ChangedFile;
  basis: ChangesBasis | null;
  active: boolean;
  generation: number;
  openFileButton: ReactNode;
}) => {
  const rpc = useRpc<typeof rpcContract>();
  const [collapsed, setCollapsed] = useState(false);
  const video = isVideoPath(file.path) || isVideoPath(file.previousPath ?? "");
  const Preview = video ? ReviewVideoDiff : ReviewImageDiff;
  const load = useCallback(
    async (side: ImageSide, signal: AbortSignal) => {
      if (!basis) {
        return {
          code: "stale" as const,
          kind: "error" as const,
          message: "Preview revision unavailable. Refresh changes.",
        };
      }
      const result = await rpc.call(video ? "getVideo" : "getImage", {
        basis,
        file,
        side,
        threadId,
      });
      signal.throwIfAborted();
      return imageBlobResult(result);
    },
    [rpc, threadId, basis, file, video],
  );
  const { afterRevision, beforeRevision } = previewRevisions(basis);
  return (
    <>
      <div className="flex items-center pl-3">
        <CollapseButton
          path={file.path}
          collapsed={collapsed}
          onToggle={() => setCollapsed(!collapsed)}
          icons={CHEVRONS}
        />
        <FileHeaderRow file={file} openFileButton={openFileButton} />
      </div>
      {!collapsed && (
        <Preview
          key={JSON.stringify([threadId, basis, generation, file.path, file.previousPath])}
          active={active}
          before={
            ["added", "untracked"].includes(file.status)
              ? null
              : {
                  path: file.previousPath ?? file.path,
                  revision: beforeRevision ?? "Revision unavailable",
                }
          }
          after={
            file.status === "deleted"
              ? null
              : { path: file.path, revision: afterRevision ?? "Revision unavailable" }
          }
          load={load}
        />
      )}
    </>
  );
};

export const FileSection = ({
  threadId,
  environmentId,
  imageBasis,
  imagesActive = true,
  imageGeneration = 0,
  contextCurrent = false,
  file,
  patch,
  lines,
  loadPatch,
  comments,
  openForms,
  view,
  viewed,
}: FileSectionProps) => {
  const { nearness, ref } = useNearness<HTMLElement>();
  const visible = nearness.kind !== "unseen";
  const showsDiff = canMark(file);
  const openFileButton = <OpenFileButton environmentId={environmentId} file={file} />;
  useEffect(() => {
    if (visible && showsDiff) {
      loadPatch(file.path);
    }
  }, [visible, showsDiff, loadPatch, file.path]);

  const previousPath = file.previousPath ?? "";
  const showsPreview =
    isRasterPath(file.path) ||
    isRasterPath(previousPath) ||
    (file.binary && (isVideoPath(file.path) || isVideoPath(previousPath)));
  let content: ReactNode;
  if (showsPreview) {
    content = (
      <ChangesPreview
        generation={imageGeneration}
        threadId={threadId}
        file={file}
        basis={imageBasis ?? null}
        active={imagesActive}
        openFileButton={openFileButton}
      />
    );
  } else if (!showsDiff) {
    content = (
      <FileNotice file={file} openFileButton={openFileButton}>
        {file.binary ? "Binary file" : "Diff too large"}
      </FileNotice>
    );
  } else if ((!visible && !viewed.collapsed) || patch.kind === "loading") {
    content = (
      <FileNotice file={file} openFileButton={openFileButton}>
        Loading diff…
      </FileNotice>
    );
  } else if (patch.kind === "error") {
    content = (
      <FileNotice file={file} openFileButton={openFileButton}>
        {patch.message}
      </FileNotice>
    );
  } else {
    content = (
      <FileDiffWithComments
        threadId={threadId}
        imageBasis={imageBasis}
        imagesActive={imagesActive}
        imageGeneration={imageGeneration}
        contextCurrent={contextCurrent}
        openFileButton={openFileButton}
        file={file}
        patch={patch.patch}
        lines={lines}
        comments={comments}
        openForms={openForms}
        view={view}
        viewed={viewed}
        parked={nearness.kind === "parked"}
        sectionRef={ref}
      />
    );
  }

  return (
    <section
      ref={ref}
      aria-label={file.path}
      data-path={file.path}
      className="min-h-10 border-b border-border"
      style={
        nearness.kind === "parked" && !viewed.collapsed ? { height: nearness.height } : undefined
      }
    >
      {content}
    </section>
  );
};
