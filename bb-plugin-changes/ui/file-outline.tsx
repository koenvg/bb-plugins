import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { DiffStat } from "../../review-ui/diff-stat";
import { ResizeHandle } from "../../review-ui/resize-handle";
import type { ChangedFile } from "../core/changes";
import { buildFileTree, visibleRows } from "../core/file-tree";
import type { FileTreeRow } from "../core/file-tree";
import { FileTypeIcon } from "./file-icons/file-type-icon";
import { getFileIconName } from "./file-icons/icon-map";
import { OUTLINE_WIDTH, useOutlineWidth } from "./use-outline-width";

interface FileOutlineProps {
  files: readonly ChangedFile[];
  commentCounts: ReadonlyMap<string, number>;
  current: string | null;
  onSelect: (path: string) => void;
}
const INDENT_PX = 16;
const ROW_START_PX = 8;
const CHEVRON_GAP_PX = 6;
const CommentCount = ({ count }: { count: number }) => {
  if (count === 0) {
    return null;
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums">
      <span aria-hidden className="inline-flex items-center gap-0.5">
        <Icon name="MessageSquare" className="size-3" />
        {count}
      </span>
      <span className="sr-only">{`${count} pending ${count === 1 ? "comment" : "comments"}`}</span>
    </span>
  );
};
const rowStart = function rowStart(depth: number): number {
  return ROW_START_PX + depth * INDENT_PX;
};
const revealRow = function revealRow(nav: HTMLElement, path: string) {
  const row = nav.querySelector<HTMLElement>(`button[data-path="${CSS.escape(path)}"]`);
  if (row === null) {
    return;
  }
  const rowBox = row.getBoundingClientRect();
  const navBox = nav.getBoundingClientRect();
  if (rowBox.top < navBox.top || rowBox.bottom > navBox.bottom) {
    row.scrollIntoView({ block: "nearest" });
  }
};
const STATUS: Record<
  ChangedFile["status"],
  {
    letter: string;
    label: string;
    className: string;
  }
> = {
  added: { className: "text-success", label: "Added", letter: "A" },
  copied: { className: "text-muted-foreground", label: "Copied", letter: "C" },
  deleted: { className: "text-destructive", label: "Deleted", letter: "D" },
  modified: { className: "text-attention", label: "Modified", letter: "M" },
  renamed: { className: "text-muted-foreground", label: "Renamed", letter: "R" },
  type_changed: { className: "text-muted-foreground", label: "Type changed", letter: "T" },
  untracked: { className: "text-success", label: "Untracked", letter: "U" },
};
const StatusBadge = ({ status }: { status: ChangedFile["status"] }) => {
  const { letter, label, className } = STATUS[status];
  return (
    <span
      title={label}
      className={cn("w-3 shrink-0 text-center font-mono text-xs font-semibold", className)}
    >
      <span className="sr-only">{label}</span>
      <span aria-hidden>{letter}</span>
    </span>
  );
};
const IndentGuides = function IndentGuides({ depth }: { depth: number }) {
  return Array.from({ length: depth }, (_, level) => (
    <span
      key={level}
      aria-hidden
      data-indent-guide
      className="pointer-events-none absolute inset-y-0 w-px bg-border"
      style={{ left: rowStart(level) + INDENT_PX / 2 }}
    />
  ));
};
const ROW =
  "flex h-[26px] w-full cursor-pointer items-center gap-1.5 pr-2 text-left text-sm hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
const FileRow = ({
  row,
  commentCount,
  current,
  onSelect,
}: {
  row: Extract<
    FileTreeRow,
    {
      kind: "file";
    }
  >;
  commentCount: number;
  current: boolean;
  onSelect: () => void;
}) => (
  <button
    type="button"
    title={row.file.path}
    data-path={row.file.path}
    aria-current={current ? "true" : undefined}
    className={cn(ROW, "aria-[current=true]:bg-state-active")}
    style={{ paddingLeft: rowStart(row.depth) + INDENT_PX + CHEVRON_GAP_PX }}
    onClick={onSelect}
  >
    <FileTypeIcon name={getFileIconName(row.file.path)} />
    <span className="min-w-0 flex-1 truncate">{row.label}</span>
    <CommentCount count={commentCount} />
    <StatusBadge status={row.file.status} />
    <DiffStat additions={row.file.additions} deletions={row.file.deletions} />
  </button>
);
const FolderRow = ({
  row,
  open,
  onToggle,
}: {
  row: Extract<
    FileTreeRow,
    {
      kind: "folder";
    }
  >;
  open: boolean;
  onToggle: () => void;
}) => (
  <button
    type="button"
    aria-expanded={open}
    aria-label={row.label}
    title={row.path}
    className={cn(ROW, "text-muted-foreground")}
    style={{ paddingLeft: rowStart(row.depth) }}
    onClick={onToggle}
  >
    <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-4 shrink-0" />
    <FileTypeIcon name={open ? "folder-open" : "folder"} />
    <span className="min-w-0 flex-1 truncate">
      {row.label.split("/").map((part, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <span aria-hidden className="px-1 opacity-50">
              /
            </span>
          )}
          <span>{part}</span>
        </Fragment>
      ))}
    </span>
  </button>
);
export const FileOutline = ({ files, commentCounts, current, onSelect }: FileOutlineProps) => {
  const rows = useMemo(() => buildFileTree(files), [files]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => visibleRows(rows, collapsed), [rows, collapsed]);
  const nav = useRef<HTMLElement>(null);
  const outline = useOutlineWidth();
  const navId = useId();
  useEffect(() => {
    if (current !== null && nav.current !== null) {
      revealRow(nav.current, current);
    }
  }, [current]);
  const toggle = function toggle(path: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(path)) {
        next.add(path);
      }
      return next;
    });
  };
  const handlePreview = outline.preview;
  const handleCommit = outline.commit;
  const handleReset = outline.reset;
  return (
    <div
      className="relative hidden shrink-0 border-r border-border @3xl:flex"
      style={{ maxWidth: "calc(100% - 400px)", width: outline.width }}
    >
      <nav ref={nav} id={navId} aria-label="Files" className="min-w-0 flex-1 overflow-y-auto py-1">
        <ul>
          {shown.map((row) => (
            <li
              key={row.kind === "folder" ? `folder:${row.path}` : row.file.path}
              className="relative"
            >
              <IndentGuides depth={row.depth} />
              {row.kind === "folder" ? (
                <FolderRow
                  row={row}
                  open={!collapsed.has(row.path)}
                  onToggle={() => toggle(row.path)}
                />
              ) : (
                <FileRow
                  row={row}
                  commentCount={commentCounts.get(row.file.path) ?? 0}
                  current={row.file.path === current}
                  onSelect={() => onSelect(row.file.path)}
                />
              )}
            </li>
          ))}
        </ul>
      </nav>
      <ResizeHandle
        side="right"
        label="Resize file outline"
        controls={navId}
        min={OUTLINE_WIDTH.min}
        max={OUTLINE_WIDTH.max}
        value={outline.width}
        missingParentMessage="Outline resize handle has no parent."
        onPreview={handlePreview}
        onCommit={handleCommit}
        onReset={handleReset}
      />
    </div>
  );
};
