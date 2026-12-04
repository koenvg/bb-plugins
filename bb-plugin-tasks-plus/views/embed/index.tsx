import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  PluginMessageDirectiveProps,
  ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk";
import { experimental_useAppPanel, useBbNavigate, useRealtime } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type { Task } from "../../shared/contract.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import { openTaskInSidePanel, PANEL_PATH, tasksRouteToSubPath } from "../../shell/routes.js";
import { DetailView } from "../detail/index.js";
import {
  TasksSessionProvider,
  useSafeTaskTarget,
  useTasksSession,
} from "../detail/task-session.js";
import { PRIORITY_LABELS, STATUS_LABELS } from "../list/lib.js";
import { PriorityIcon, StatusIcon } from "../list/icons.js";

const TASK_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/u;

type TaskEmbedState =
  | { kind: "loading" }
  | { kind: "found"; task: Task }
  | { kind: "not_found" }
  | { kind: "error" };

const LOADING_EMBED = { kind: "loading" } as const;

const isRecord = function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
};

const useTaskEmbed = function useTaskEmbed(taskKey: string): {
  state: TaskEmbedState;
  retry: () => void;
} {
  const rpc = useTasksRpc();
  const lookupTarget = useMemo(() => ({ rpc, taskKey }), [rpc, taskKey]);
  const [result, setResult] = useState<{
    target: typeof lookupTarget;
    state: TaskEmbedState;
  } | null>(null);
  const state = result?.target === lookupTarget ? result.state : LOADING_EMBED;
  const seqRef = useRef(0);
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  const refresh = useCallback(() => {
    const { rpc: targetRpc, taskKey: targetKey } = lookupTarget;
    const publish = (nextState: TaskEmbedState) =>
      setResult({ state: nextState, target: lookupTarget });
    if (targetKey === "") {
      return;
    }
    seqRef.current += 1;
    const seq = seqRef.current;
    const lookup = targetRpc.call("getTaskByKey", { taskKey: targetKey });
    void (async () => {
      let lookupResult;
      try {
        lookupResult = await lookup;
      } catch {
        if (seq === seqRef.current) {
          publish({ kind: "error" });
        }
        return;
      }
      const { task } = lookupResult;
      if (seq !== seqRef.current) {
        return;
      }
      publish(task ? { kind: "found", task } : { kind: "not_found" });
    })();
  }, [lookupTarget]);

  useEffect(() => {
    refresh();
    return () => {
      seqRef.current += 1;
    };
  }, [refresh]);

  const onEvent = useCallback(
    (matches: (task: Task) => boolean) => {
      const { current } = stateRef;
      if (current.kind !== "found" || matches(current.task)) {
        refresh();
      }
    },
    [refresh],
  );
  useRealtime("tasks:changed", (payload) => {
    const taskId = isRecord(payload) ? payload.taskId : undefined;
    onEvent((task) => typeof taskId !== "string" || taskId === task.id);
  });
  useRealtime("projects:changed", (payload) => {
    const projectId = isRecord(payload) ? payload.projectId : undefined;
    onEvent((task) => typeof projectId !== "string" || projectId === task.projectId);
  });

  return { retry: refresh, state };
};

const taskDetailSubPath = function taskDetailSubPath(taskKey: string): string {
  return tasksRouteToSubPath({ kind: "task", taskKey });
};

const OpenInTasksButton = ({ label, subPath }: { label: string; subPath?: string }) => {
  const navigate = useBbNavigate();
  const transition = useTasksSession();
  const commit = () => navigate.toPluginPanel(PANEL_PATH, subPath === undefined ? {} : { subPath });

  return (
    <Button
      className="size-8 shrink-0"
      size="icon"
      variant="ghost"
      aria-label={label}
      onClick={() => {
        if (transition) {
          void transition.request(commit);
        } else {
          commit();
        }
      }}
    >
      <Icon name="ArrowUpRight" className="size-4" />
    </Button>
  );
};

const CardShell = ({
  dashed = false,
  children,
}: {
  dashed?: boolean;
  children: React.ReactNode;
}) => (
  <div
    className={
      dashed
        ? "my-3 flex h-11 items-center gap-1 rounded-lg border border-dashed border-border bg-surface-recessed-solid px-2"
        : "my-3 flex h-11 items-center gap-1 rounded-lg border border-border bg-card px-2 shadow-sm transition-colors hover:bg-state-hover"
    }
  >
    {children}
  </div>
);

const embedAriaLabel = function embedAriaLabel(task: Task): string {
  const parts = [`${task.key} — ${task.title}`, STATUS_LABELS[task.status].toLowerCase()];
  if (task.priority !== "none") {
    parts.push(`${PRIORITY_LABELS[task.priority].toLowerCase()} priority`);
  }
  return `${parts.join(", ")} — open in side panel`;
};

export const TaskDirectiveCard = ({ attributes }: PluginMessageDirectiveProps) => {
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const taskKey = attributes.key?.trim() ?? "";
  const fallbackTitle = attributes.title?.trim() || null;
  const validKey = TASK_KEY_PATTERN.test(taskKey);
  const { state, retry } = useTaskEmbed(validKey ? taskKey : "");

  if (!validKey) {
    return (
      <div className="my-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
        Invalid task link. Expected a task key like TSK-4.
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <CardShell>
        <output
          aria-label={`Loading task ${taskKey}`}
          className="flex min-w-0 flex-1 items-center gap-2 px-1"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-full" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          {fallbackTitle ? (
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">
              {fallbackTitle}
            </span>
          ) : (
            <Skeleton className="h-3.5 w-1/2" />
          )}
        </output>
      </CardShell>
    );
  }

  if (state.kind === "not_found") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <StatusIcon status="backlog" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {fallbackTitle
              ? `${fallbackTitle} · not found`
              : "Task not found — deleted, or its key changed"}
          </span>
        </div>
        <OpenInTasksButton label="Open Tasks" />
      </CardShell>
    );
  }

  if (state.kind === "error") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon name="AlertCircle" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{taskKey}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            Couldn&apos;t load this task
          </span>
        </div>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={retry}>
          Retry
        </Button>
      </CardShell>
    );
  }

  const { task } = state;

  return (
    <CardShell>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label={embedAriaLabel(task)}
        onClick={() => openTaskInSidePanel(navigate, panel, task.key)}
      >
        <span aria-hidden>
          <StatusIcon status={task.status} />
        </span>
        <span aria-hidden className="shrink-0 font-mono text-xs text-muted-foreground">
          {task.key}
        </span>
        <span aria-hidden className="min-w-0 flex-1 truncate text-sm font-medium">
          {task.title}
        </span>
        {task.priority === "none" ? null : (
          <span aria-hidden className="shrink-0">
            <PriorityIcon priority={task.priority} />
          </span>
        )}
      </button>
      <OpenInTasksButton
        label={`Open ${task.key} in Tasks`}
        subPath={taskDetailSubPath(task.key)}
      />
    </CardShell>
  );
};

const TaskEmbedPanelContent = ({ params, threadId }: ExperimentalThreadActionTabProps) => {
  const requestedKey =
    isRecord(params) && typeof params.taskKey === "string" ? params.taskKey.trim() : "";
  const linked = useTasksQuery(
    async (rpc) => {
      if (requestedKey) {
        return [];
      }
      const { tasks } = await rpc.call("getTasksForThread", { threadId });
      return tasks;
    },
    ["tasks:changed", "threads:changed"],
    [threadId, requestedKey],
  );
  // An unresolved lookup is not an empty result. Keep the last resolved target.
  const resolvedKey =
    requestedKey || (linked.isLoading || linked.error ? undefined : linked.data?.[0]?.key || "");
  const [lastResolvedKey, setLastResolvedKey] = useState(requestedKey);
  if (resolvedKey !== undefined && resolvedKey !== lastResolvedKey) {
    setLastResolvedKey(resolvedKey);
  }
  const taskKey = useSafeTaskTarget(resolvedKey ?? lastResolvedKey);
  const feedback = (() => {
    if (requestedKey) {
      return null;
    }
    if (linked.isLoading) {
      return (
        <output aria-label="Loading linked task" className="block text-sm text-muted-foreground">
          Loading linked task...
        </output>
      );
    }
    if (linked.error) {
      return (
        <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Couldn&apos;t load the linked task.</span>
          <Button variant="ghost" size="sm" onClick={() => linked.refresh()}>
            Retry
          </Button>
        </div>
      );
    }
    return null;
  })();
  if (!taskKey && !requestedKey) {
    return (
      <div className="p-3 text-sm text-muted-foreground">
        {feedback ?? "No task is linked to this thread."}
      </div>
    );
  }
  if (!TASK_KEY_PATTERN.test(taskKey)) {
    return (
      <div className="p-3 text-sm text-muted-foreground">
        Open a task card from a message to view it here.
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      {requestedKey ? null : <div className="min-h-8 shrink-0">{feedback}</div>}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pb-2">
        <div className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {taskKey}
        </div>
        <OpenInTasksButton
          label={`Open ${taskKey} in Tasks`}
          subPath={taskDetailSubPath(taskKey)}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailView taskKey={taskKey} />
      </div>
    </div>
  );
};

export const TaskEmbedPanel = (props: ExperimentalThreadActionTabProps) => (
  <TasksRefreshProvider>
    <TasksSessionProvider>
      <TaskEmbedPanelContent {...props} />
    </TasksSessionProvider>
  </TasksRefreshProvider>
);
