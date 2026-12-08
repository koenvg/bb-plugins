import type { CSSProperties } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { PullRequestRef } from "../core/pr-ref";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ResizeHandle } from "../../review-ui/resize-handle";
import { PrOverview } from "./overview-tab";
import {
  LIST_ROUTE,
  parsePullRequestsRoute,
  pullRequestsRouteToSubPath,
  usePullRequestsNavigation,
} from "./pull-requests-routes";
import { ICON_ACTION_CLASS } from "./queue-styles";
import { ReviewComposerPage } from "./review-composer";
import { ReviewPromptEditorPage, ReviewPromptsPage } from "./review-prompts-page";
import { ReviewQueueLists } from "./review-queue-list";
import { usePrInsight } from "./use-pr-insight";
import { useReviewQueue } from "./use-review-queue";
import { OVERVIEW_WIDTH, useOverviewLayout } from "./use-overview-layout";

type OverviewLayoutControls = ReturnType<typeof useOverviewLayout>;

const PrSidePanel = ({
  pr,
  overview,
}: {
  pr: PullRequestRef;
  overview: OverviewLayoutControls;
}) => {
  const navigation = usePullRequestsNavigation();
  const insight = usePrInsight(pr);
  const { maximized } = overview.layout;
  const handleToggleMaximized = overview.toggleMaximized;
  const handlePreviewWidth = overview.previewWidth;
  const handleCommitWidth = overview.commitWidth;
  const handleResetWidth = overview.resetWidth;
  return (
    <aside
      aria-label="Pull request overview"
      className={cn(
        "relative flex min-h-0 w-full min-w-0 shrink-0 flex-col border-border",
        !maximized && "@3xl:w-[var(--overview-width)] @3xl:max-w-[calc(100%-360px)] @3xl:border-l",
      )}
      style={{ "--overview-width": `${overview.layout.width}px` } as CSSProperties}
    >
      {!maximized && (
        <ResizeHandle
          side="left"
          label="Resize overview"
          min={OVERVIEW_WIDTH.min}
          max={OVERVIEW_WIDTH.max}
          value={overview.layout.width}
          className="hidden @3xl:block"
          missingParentMessage="Pull requests resize handle has no parent."
          onPreview={handlePreviewWidth}
          onCommit={handleCommitWidth}
          onReset={handleResetWidth}
        />
      )}
      <header className="flex min-w-0 items-center gap-2 border-b border-border py-1 pr-2 pl-4">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {pr.owner}/{pr.repo}
        </span>
        <button
          type="button"
          aria-label={maximized ? "Restore overview" : "Maximize overview"}
          className={cn(ICON_ACTION_CLASS, "hidden @3xl:inline-flex")}
          onClick={handleToggleMaximized}
        >
          <Icon name={maximized ? "Minimize2" : "Maximize2"} className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Close overview"
          className={ICON_ACTION_CLASS}
          onClick={() => navigation.go(LIST_ROUTE)}
        >
          <Icon name="X" className="size-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <PrOverview insight={insight} noPrText="Pull request not found" controls={null} />
      </div>
    </aside>
  );
};

export const PullRequestsPanel = ({ subPath }: PluginNavPanelProps) => {
  const queue = useReviewQueue();
  const overview = useOverviewLayout();
  const route = parsePullRequestsRoute(subPath);
  if (route.kind === "prompts" || route.kind === "prompt") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4">
        {route.kind === "prompts" ? (
          <ReviewPromptsPage />
        ) : (
          <ReviewPromptEditorPage key={route.projectId} projectId={route.projectId} />
        )}
      </div>
    );
  }
  if (route.kind === "review") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4">
        <ReviewComposerPage key={pullRequestsRouteToSubPath(route)} route={route} queue={queue} />
      </div>
    );
  }
  const { selected } = route;
  const overviewFillsPanel = selected !== null && overview.layout.maximized;
  return (
    <div className="@container flex h-full min-h-0">
      <div
        hidden={overviewFillsPanel}
        className={cn(
          "min-h-0 min-w-0 flex-1 overflow-y-auto p-4",
          selected !== null && "hidden",
          selected !== null && !overviewFillsPanel && "@3xl:block",
        )}
      >
        <ReviewQueueLists queue={queue} selected={selected} />
      </div>
      {selected !== null && (
        <PrSidePanel key={pullRequestsRouteToSubPath(route)} pr={selected} overview={overview} />
      )}
    </div>
  );
};
