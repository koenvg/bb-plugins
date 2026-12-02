import type { IconName } from "@/components/ui/icon";
import { AUTO_MERGE_METHOD_LABEL } from "../core/auto-merge";
import { bannerParts } from "../core/banner";
import type { Blocker } from "../core/blockers";
import type { RunnableMergeAction } from "../core/merge-action";
import type { PrInsight } from "../core/overview";
import { blockerTone } from "./blocker-tone";

export interface StatusRow {
  text: string;
  icon: IconName;
  iconClassName: string;
  textClassName?: string;
}
export type StatusDetail = StatusRow & { kind: "queue" | "blockers" | "ready" | "no_checks" };
export interface PrStatusView {
  lifecycle: StatusRow;
  detail: StatusDetail | null;
  action: RunnableMergeAction | null;
  blockers: readonly Blocker[];
}

const LIFECYCLE: Record<PrInsight["pr"]["state"], StatusRow> = {
  closed: { icon: "GitPullRequest", iconClassName: "text-muted-foreground", text: "Closed" },
  draft: { icon: "GitPullRequest", iconClassName: "text-muted-foreground", text: "Draft" },
  merged: {
    icon: "GitMerge",
    iconClassName: "text-violet-700 [.dark_&]:text-violet-300",
    text: "Pull request merged",
  },
  open: { icon: "GitPullRequest", iconClassName: "text-muted-foreground", text: "Open" },
};

const QUEUE_ROW: Record<
  NonNullable<PrInsight["mergeQueue"]>["state"],
  (position: number) => StatusDetail
> = {
  awaiting_checks: (position) => ({
    icon: "Spinner",
    iconClassName: "text-attention",
    kind: "queue",
    text: `Merge queue checks running (#${position})`,
  }),
  failed: () => ({
    icon: "CircleX",
    iconClassName: "text-destructive",
    kind: "queue",
    text: "Merge queue failed",
    textClassName: "text-destructive",
  }),
  merging: () => ({
    icon: "CircleCheck",
    iconClassName: "text-success",
    kind: "queue",
    text: "Merging",
  }),
  queued: (position) => ({
    icon: "Circle",
    iconClassName: "text-muted-foreground",
    kind: "queue",
    text: `In merge queue (#${position})`,
  }),
};

export const listedBlockers = function listedBlockers(blockers: readonly Blocker[]): Blocker[] {
  return blockers.filter((blocker) => blocker.code !== "draft");
};

/** Lifecycle governs visibility. Merge detail never changes that lifecycle. */
export const prStatusView = function prStatusView(insight: PrInsight): PrStatusView {
  const lifecycle = LIFECYCLE[insight.pr.state];
  const status: PrStatusView = { action: null, blockers: [], detail: null, lifecycle };
  if (insight.pr.state === "closed" || insight.pr.state === "merged") {
    return status;
  }
  if (insight.pr.state === "open") {
    if (insight.mergeQueue !== null) {
      status.detail = QUEUE_ROW[insight.mergeQueue.state](insight.mergeQueue.position);
      return status;
    }
    if (insight.mergeAction.kind === "queued") {
      status.detail = {
        icon: "Circle",
        iconClassName: "text-muted-foreground",
        kind: "queue",
        text: "In merge queue",
      };
      return status;
    }
  }

  status.blockers = insight.blockers;
  const compactBlockers = listedBlockers(insight.blockers);
  const parts = bannerParts({ ...insight, blockers: compactBlockers });
  if (parts.length > 0) {
    status.detail = {
      icon: "AlertCircle",
      iconClassName: blockerTone(compactBlockers[0].code),
      kind: "blockers",
      text: parts.join(" · "),
    };
  } else if (
    insight.pr.state === "open" &&
    insight.blockers.length === 0 &&
    (insight.mergeAction.kind === "merge" || insight.mergeAction.kind === "enqueue")
  ) {
    status.action = insight.mergeAction;
    status.detail =
      insight.checks.length === 0
        ? {
            icon: "Circle",
            iconClassName: "text-muted-foreground",
            kind: "no_checks",
            text: "No checks",
            textClassName: "text-muted-foreground",
          }
        : {
            icon: "CircleCheck",
            iconClassName: "text-success",
            kind: "ready",
            text: insight.mergeAction.kind === "enqueue" ? "Ready to enqueue" : "Ready to merge",
          };
  }
  return status;
};

export type SummaryLine = StatusRow & { more: number };

export const prSummaryLine = function prSummaryLine(insight: PrInsight): SummaryLine | null {
  if (insight.pr.state === "closed" || insight.pr.state === "merged") {
    return null;
  }
  const { detail } = prStatusView(insight);
  if (detail?.kind === "queue") {
    return { ...detail, more: 0 };
  }
  if (insight.autoMergeAction.kind === "disable") {
    return {
      icon: "GitMerge",
      iconClassName: "text-success",
      more: 0,
      text: `Auto-merge on (${AUTO_MERGE_METHOD_LABEL[insight.autoMergeAction.method]})`,
    };
  }
  const [first, ...rest] = listedBlockers(insight.blockers);
  if (first !== undefined) {
    return {
      icon: "AlertCircle",
      iconClassName: blockerTone(first.code),
      more: rest.length,
      text: first.text,
    };
  }
  return detail?.kind === "ready" || detail?.kind === "no_checks" ? { ...detail, more: 0 } : null;
};
