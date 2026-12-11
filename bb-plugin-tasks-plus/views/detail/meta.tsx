import type {
  TaskPriority,
  TaskPullRequest,
  TaskStatus,
  TaskThread,
} from "../../shared/contract.js";
import type { IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const STATUS_COLORS: Record<TaskStatus, string> = {
  backlog: "var(--muted-foreground)",
  canceled: "var(--muted-foreground)",
  done: "var(--success)",
  in_progress: "var(--attention)",
  in_review: "var(--timeline-accent)",
  todo: "var(--muted-foreground)",
};

export const StatusIcon = ({ status, className }: { status: TaskStatus; className?: string }) => {
  const color = STATUS_COLORS[status];
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={cn("size-3.5 shrink-0", className)}>
      {status === "backlog" ? (
        <circle
          cx="7"
          cy="7"
          r="5.4"
          fill="none"
          stroke={color}
          strokeWidth="1.6"
          strokeDasharray="1.8 2"
        />
      ) : null}
      {status === "todo" ? (
        <circle cx="7" cy="7" r="5.4" fill="none" stroke={color} strokeWidth="1.6" />
      ) : null}
      {status === "in_progress" || status === "in_review" ? (
        <>
          <circle cx="7" cy="7" r="5.4" fill="none" stroke={color} strokeWidth="1.6" />
          {status === "in_progress" ? (
            <path d="M7 7 L7 2.4 A4.6 4.6 0 0 1 11.2 9.5 Z" fill={color} />
          ) : (
            <path d="M7 7 L7 2.4 A4.6 4.6 0 1 1 2.4 7 Z" fill={color} />
          )}
        </>
      ) : null}
      {status === "done" ? (
        <>
          <circle cx="7" cy="7" r="6" fill={color} />
          <path
            d="M4.4 7.2 l1.8 1.8 3.4-3.8"
            stroke="var(--canvas)"
            strokeWidth="1.5"
            fill="none"
            strokeLinecap="round"
          />
        </>
      ) : null}
      {status === "canceled" ? (
        <>
          <circle cx="7" cy="7" r="6" fill={color} />
          <path
            d="M5 5 l4 4 M9 5 l-4 4"
            stroke="var(--canvas)"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </>
      ) : null}
    </svg>
  );
};

export const PriorityIcon = ({
  priority,
  className,
}: {
  priority: TaskPriority;
  className?: string;
}) => {
  if (priority === "urgent") {
    return (
      <span
        aria-hidden
        className={cn(
          "flex size-3.5 shrink-0 items-center justify-center rounded-xs bg-warning text-2xs font-extrabold",
          className,
        )}
        style={{ color: "var(--canvas)" }}
      >
        !
      </span>
    );
  }
  const lit = (() => {
    if (priority === "high") {
      return 3;
    }
    if (priority === "medium") {
      return 2;
    }
    if (priority === "low") {
      return 1;
    }
    return 0;
  })();
  const heights = [5, 8, 11];
  return (
    <svg
      viewBox="0 0 14 14"
      aria-hidden
      className={cn("size-3.5 shrink-0", priority === "none" ? "opacity-40" : undefined, className)}
    >
      {heights.map((height, index) => (
        <rect
          key={index}
          x={1.5 + index * 4.5}
          y={12.5 - height}
          width="3"
          height={height}
          rx="1"
          fill={index < lit ? "var(--muted-foreground)" : "var(--muted)"}
        />
      ))}
    </svg>
  );
};

export const THREAD_STATUS_META: Record<
  TaskThread["liveStatus"],
  { label: string; dotClassName: string; textClassName: string }
> = {
  completed: {
    dotClassName: "bg-muted",
    label: "Completed",
    textClassName: "text-muted-foreground",
  },
  failed: {
    dotClassName: "bg-destructive",
    label: "Failed",
    textClassName: "text-destructive",
  },
  idle: {
    dotClassName: "bg-muted-foreground",
    label: "Idle",
    textClassName: "text-muted-foreground",
  },
  starting: {
    dotClassName: "bg-attention animate-pulse",
    label: "Starting",
    textClassName: "text-attention",
  },
  working: {
    dotClassName: "bg-success animate-pulse",
    label: "Working",
    textClassName: "text-success",
  },
};

export const PR_STATE_META: Record<
  TaskPullRequest["state"],
  { label: string; icon: IconName; textClassName: string }
> = {
  closed: {
    icon: "GitPullRequestClosed",
    label: "Closed",
    textClassName: "text-destructive",
  },
  draft: {
    icon: "GitPullRequestDraft",
    label: "Draft",
    textClassName: "text-muted-foreground",
  },
  merged: {
    icon: "GitMerge",
    label: "Merged",
    textClassName: "text-pr-merged",
  },
  open: {
    icon: "GitPullRequestArrow",
    label: "Open",
    textClassName: "text-success",
  },
  unknown: {
    icon: "GitPullRequest",
    label: "Status unavailable",
    textClassName: "text-muted-foreground",
  },
};

export const isActiveThread = function isActiveThread(thread: TaskThread): boolean {
  return thread.liveStatus === "starting" || thread.liveStatus === "working";
};

export const formatRelativeTime = function formatRelativeTime(iso: string): string {
  const then = new Date(iso).valueOf();
  if (Number.isNaN(then)) {
    return "";
  }
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 60) {
    return "just now";
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.round(hours / 24);
  if (days < 30) {
    return `${days}d ago`;
  }
  return new Date(iso).toLocaleDateString();
};

export const formatDueDate = function formatDueDate(dueDate: string): string {
  const parsed = new Date(`${dueDate}T00:00:00`);
  if (Number.isNaN(parsed.valueOf())) {
    return dueDate;
  }
  const sameYear = parsed.getFullYear() === new Date().getFullYear();
  return parsed.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
};
