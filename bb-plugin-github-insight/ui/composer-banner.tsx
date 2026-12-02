import {
  experimental_useAppPanel,
  experimental_useThreadContextKind,
  useComposer,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadContextSegmentInput } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { MergeActionButton, MergeConfirmation } from "./merge-action-button";
import { prStatusView } from "./pr-status-view";
import type { StatusRow } from "./pr-status-view";
import { BUTTON_CLASS, RefreshedTime } from "./feedback";
import { useInsight } from "./use-insight";
import { usePrefetchPr } from "./use-prefetch-pr";
import { usePaletteMerge } from "./use-palette-merge";
import { openPrOverview, usePrPanelNavigation } from "./use-pr-panel-navigation";
import { useReportThreadOpened } from "./use-report-thread-opened";
import { PR_ACTION_BUSY_LABEL } from "./pr-operations";

const TEXT_BUTTON_CLASS =
  "flex min-h-8 min-w-10 flex-1 items-center gap-1.5 overflow-hidden px-2 py-1.5 text-left text-xs hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

type ComposerPrState = {
  insight: ReturnType<typeof useInsight>;
  palette: ReturnType<typeof usePaletteMerge>;
};

const composerStates = new Map<string, ComposerPrState>();
const listeners = new Set<() => void>();

const subscribe = function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const useComposerPrState = function useComposerPrState(threadId: string) {
  return useSyncExternalStore(subscribe, () => composerStates.get(threadId));
};

const ThreadController = ({ threadId }: { threadId: string }) => {
  usePrPanelNavigation(threadId);
  useReportThreadOpened(threadId);
  const insight = useInsight(threadId);
  usePrefetchPr(threadId, insight.result?.kind === "ok");
  const palette = usePaletteMerge(threadId, insight);
  const published = useRef<ComposerPrState>(undefined);
  useLayoutEffect(() => {
    const state = { insight, palette };
    published.current = state;
    composerStates.set(threadId, state);
    for (const listener of listeners) {
      listener();
    }
  }, [insight, palette, threadId]);
  useLayoutEffect(
    () => () => {
      if (composerStates.get(threadId) !== published.current) {
        return;
      }
      composerStates.delete(threadId);
      for (const listener of listeners) {
        listener();
      }
    },
    [threadId],
  );
  return null;
};

export const ComposerPrController = () => {
  const { scope } = useComposer();
  return scope.kind === "thread" ? (
    <ThreadController key={scope.threadId} threadId={scope.threadId} />
  ) : null;
};

export const usePrSummaryVisible = function usePrSummaryVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput) {
  const kind = experimental_useThreadContextKind();
  const state = useComposerPrState(threadId);
  return (
    kind === "banner" &&
    state !== undefined &&
    (state.insight.result?.kind !== "no_pr" ||
      state.palette.state.kind !== "idle" ||
      state.palette.operation.kind !== "idle")
  );
};

interface BannerRefreshErrorProps {
  message: string;
  refreshedAt: number | null;
  retry: () => void;
  busy: boolean;
}

const BannerRefreshError = ({ message, refreshedAt, retry, busy }: BannerRefreshErrorProps) => {
  return (
    <div role="alert" className="flex min-w-0 items-center gap-1.5 px-3 py-1 text-xs">
      <Icon name="AlertCircle" aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
      <span className="min-w-0 truncate text-destructive" title={message}>
        {message}
      </span>
      {refreshedAt !== null && (
        <span className="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">
          · Updated <RefreshedTime at={refreshedAt} />
        </span>
      )}
      <button
        type="button"
        className={cn(BUTTON_CLASS, "ml-auto h-5 px-1.5")}
        onClick={retry}
        disabled={busy}
      >
        Retry
      </button>
    </div>
  );
};

const BannerStatus = ({ text }: { text: string }) => {
  return (
    <output className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs">
      <Icon
        name="Spinner"
        aria-hidden="true"
        className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
      />
      <span className="truncate">{text}</span>
    </output>
  );
};

const BannerText = ({ lifecycle, detail, busy, onClick }: BannerTextProps) => {
  const icon = detail ?? lifecycle;
  return (
    <button
      type="button"
      className={TEXT_BUTTON_CLASS}
      aria-label={detail === null ? lifecycle.text : `${lifecycle.text}: ${detail.text}`}
      onClick={onClick}
    >
      <Icon
        name={icon.icon}
        aria-hidden="true"
        className={cn(
          "size-3.5 shrink-0",
          icon.iconClassName,
          busy && "animate-spin motion-reduce:animate-none",
        )}
      />
      <span className={cn("shrink-0 whitespace-nowrap", lifecycle.iconClassName)}>
        {lifecycle.text}
      </span>
      {detail !== null && (
        <>
          <span aria-hidden="true">·</span>
          <span role={busy ? "status" : undefined} className={cn("truncate", detail.textClassName)}>
            {detail.text}
          </span>
        </>
      )}
    </button>
  );
};

const ThreadBanner = ({ threadId, insight, palette }: ComposerPrState & { threadId: string }) => {
  const panel = experimental_useAppPanel();
  const { result, refreshing, refresh } = insight;
  const { state, operation } = palette;
  const running = operation.kind === "running";
  const progress = running ? PR_ACTION_BUSY_LABEL[operation.action] : null;
  const preparing = state.kind === "preparing";
  let message;
  if (state.kind === "message") {
    message = state.message;
  } else if (operation.kind === "error") {
    message = operation.message;
  } else {
    message = null;
  }
  const openPrTab = () => openPrOverview(panel, threadId);

  const normalBanner = function normalBanner() {
    if (result?.kind !== "ok") {
      if (preparing) {
        return <BannerStatus text="Loading pull request…" />;
      }
      if (result === null) {
        return <BannerStatus text={progress ?? "Loading pull request…"} />;
      }
      return progress ? <BannerStatus text={progress} /> : null;
    }
    const normal = prStatusView(result.insight);
    const busyText = progress ?? (preparing ? "Loading pull request…" : null);
    const detail = busyText
      ? { icon: "Spinner", iconClassName: "text-muted-foreground", text: busyText }
      : normal.detail;
    return (
      <div className="flex min-w-0 items-center gap-2 pr-1">
        <BannerText
          lifecycle={normal.lifecycle}
          detail={detail}
          busy={busyText !== null}
          onClick={openPrTab}
        />
        {normal.action !== null && (
          <MergeActionButton
            threadId={threadId}
            pr={result.insight.pr}
            action={normal.action}
            noChecks={normal.detail?.kind === "no_checks"}
            size="compact"
            disabled={state.kind === "confirm" || preparing}
            showError={false}
          />
        )}
        {refreshing && !preparing && !running && (
          <output className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Icon
              name="Spinner"
              aria-hidden="true"
              className="size-3.5 animate-spin motion-reduce:animate-none"
            />
            <span className="sr-only">Refreshing…</span>
          </output>
        )}
      </div>
    );
  };

  const handleDismiss = palette.dismiss;
  return (
    <div className="min-w-min flex-1 [overflow-wrap:anywhere]">
      {normalBanner()}
      {result?.kind === "error" && (
        <BannerRefreshError
          message={result.message}
          refreshedAt={null}
          retry={refresh}
          busy={refreshing}
        />
      )}
      {result?.kind === "ok" && result.error !== null && (
        <BannerRefreshError
          message={result.error}
          refreshedAt={result.refreshedAt}
          retry={refresh}
          busy={refreshing}
        />
      )}
      {message && (
        <div className="flex min-w-0 items-start gap-2 px-3 py-1.5">
          <p role="alert" className="min-w-0 flex-1 break-words text-xs text-destructive">
            {message}
          </p>
          <button
            type="button"
            aria-label="Dismiss merge message"
            onClick={handleDismiss}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Icon name="X" aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}
      {state.kind === "confirm" && state.target.action.kind === "merge" && (
        <MergeConfirmation
          pr={state.target.pr}
          method={state.target.action.method}
          noChecks={state.target.noChecks}
          running={running}
          open
          onOpenChange={(open) => {
            if (!open) {
              palette.dismiss();
            }
          }}
          confirm={palette.confirm}
        />
      )}
    </div>
  );
};

export const ComposerBanner = ({ threadId }: ExperimentalThreadContextSegmentInput) => {
  const state = useComposerPrState(threadId);
  return state === undefined ? null : <ThreadBanner threadId={threadId} {...state} />;
};

interface BannerTextProps {
  lifecycle: StatusRow;
  detail: StatusRow | null;
  busy: boolean;
  onClick: () => void;
}
