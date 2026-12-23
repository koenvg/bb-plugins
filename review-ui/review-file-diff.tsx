import { useCallback, useInsertionEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { DIFFS_TAG_NAME } from "@pierre/diffs";
import type { DiffLineAnnotation, FileDiffMetadata } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import type { FileDiffProps } from "@pierre/diffs/react";
import type { DiffSide } from "./diff-lines";

type FileDiffOptions<T> = NonNullable<FileDiffProps<T, undefined>["options"]>;

export type DiffView = "unified" | "split";

export interface CodeTheme {
  name: string;
  mode: "light" | "dark";
}

export interface ReviewFileDiffProps<T> {
  fileDiff: FileDiffMetadata;
  annotations: DiffLineAnnotation<T>[];
  renderAnnotation: (annotation: DiffLineAnnotation<T>) => ReactNode;
  onAddComment?: (side: DiffSide, line: number) => void;
  view: DiffView;
  theme: CodeTheme;
  customHeader?: ReactNode;
  headerPrefix?: ReactNode;
  headerMetadata?: ReactNode;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  collapsedContextThreshold?: number;
  onPostRender?: (node: HTMLElement) => void;
}

export const ReviewFileDiff = <T,>({
  fileDiff,
  annotations,
  renderAnnotation,
  onAddComment,
  view,
  theme,
  customHeader,
  headerPrefix,
  headerMetadata,
  collapsed = false,
  onToggleCollapsed,
  collapsedContextThreshold,
  onPostRender,
}: ReviewFileDiffProps<T>) => {
  const renderCustomHeader = useCallback(() => customHeader, [customHeader]);
  const hasCustomHeader = customHeader !== null && customHeader !== undefined;
  const listeners = useRef(new WeakMap<HTMLElement, AbortController>());
  const latest = useRef({ onAddComment, onPostRender, onToggleCollapsed });
  useInsertionEffect(() => {
    latest.current = { onAddComment, onPostRender, onToggleCollapsed };
  });
  const commentable = onAddComment !== undefined;
  const togglable = onToggleCollapsed !== undefined;
  const options = useMemo(
    (): FileDiffOptions<T> => ({
      collapsed,
      collapsedContextThreshold,
      diffStyle: view,
      enableGutterUtility: commentable,
      onGutterUtilityClick: commentable
        ? (range) => latest.current.onAddComment?.(range.side ?? "additions", range.start)
        : undefined,
      onPostRender: (node) => {
        const toggle = () => latest.current.onToggleCollapsed?.();
        const filenames = node.shadowRoot?.querySelectorAll<HTMLElement>(
          "[data-diffs-header] [data-title], [data-diffs-header] [data-prev-name]",
        );
        if (filenames) {
          for (let index = 0; index < filenames.length; index += 1) {
            const filename = filenames.item(index);
            listeners.current.get(filename)?.abort();
            if (togglable) {
              const controller = new AbortController();
              listeners.current.set(filename, controller);
              const { signal } = controller;
              filename.addEventListener("click", toggle, { signal });
              filename.addEventListener(
                "keydown",
                (event) => {
                  if (event.key !== "Enter" && event.key !== " ") {
                    return;
                  }
                  event.preventDefault();
                  if (!event.repeat) {
                    toggle();
                  }
                },
                { signal },
              );
              filename.setAttribute("role", "button");
              filename.tabIndex = 0;
              filename.setAttribute("aria-expanded", String(!collapsed));
            } else {
              listeners.current.delete(filename);
              filename.removeAttribute("role");
              filename.removeAttribute("tabindex");
              filename.removeAttribute("aria-expanded");
            }
          }
        }
        latest.current.onPostRender?.(node);
      },
      overflow: "wrap",
      stickyHeader: true,
      theme: theme.name,
      themeType: theme.mode,
      unsafeCSS: togglable
        ? `[data-diffs-header] [role="button"] { cursor: pointer; }
               [data-diffs-header] [role="button"]:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }`
        : undefined,
    }),
    [theme.name, theme.mode, collapsed, collapsedContextThreshold, togglable, view, commentable],
  );
  return (
    <FileDiff
      fileDiff={fileDiff}
      options={options}
      lineAnnotations={annotations}
      renderAnnotation={(annotation) => (
        <div style={{ contain: "inline-size" }}>{renderAnnotation(annotation)}</div>
      )}
      renderCustomHeader={hasCustomHeader ? renderCustomHeader : undefined}
      renderHeaderPrefix={
        hasCustomHeader || headerPrefix === undefined ? undefined : () => headerPrefix
      }
      renderHeaderMetadata={
        hasCustomHeader || headerMetadata === undefined ? undefined : () => headerMetadata
      }
    />
  );
};

export const stickyHeaderHeight = function stickyHeaderHeight(element: Element): number {
  const header = element
    .closest(DIFFS_TAG_NAME)
    ?.shadowRoot?.querySelector("[data-diffs-header][data-sticky]");
  return header?.getBoundingClientRect().height ?? 0;
};
