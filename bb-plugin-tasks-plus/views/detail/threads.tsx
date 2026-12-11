import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import type { Preset, Task, TaskPullRequest, TaskThread } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { PR_STATE_META, THREAD_STATUS_META, formatRelativeTime, isActiveThread } from "./meta.js";
import { PresetDialog, savePresetDraft } from "../manage/preset-dialog.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import { useBlockedWorkConfirm } from "../dependencies.js";
import { useTasksRpc } from "../../shell/data.js";
import { usePropertyMenuFocus } from "./property-menu-focus.js";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const PullRequestPillLink = ({
  pullRequest,
  variant,
}: {
  pullRequest: TaskPullRequest;
  variant: "compact" | "card";
}) => {
  const meta = PR_STATE_META[pullRequest.state];
  const labelTitle = pullRequest.title
    ? `${pullRequest.title} (${meta.label})`
    : `Pull request #${pullRequest.number} (${meta.label})`;
  return (
    <UrlLink
      href={pullRequest.url}
      target="_blank"
      rel="noopener noreferrer"
      title={labelTitle}
      aria-label={`Pull request #${pullRequest.number}: ${pullRequest.title || pullRequest.url} (${meta.label})`}
      className={
        variant === "compact"
          ? "flex shrink-0 items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-xs font-medium shadow-2xs hover:border-input"
          : "flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium shadow-2xs hover:border-input"
      }
    >
      <Icon
        name={meta.icon}
        className={cn(variant === "compact" ? "size-3" : "size-3.5", meta.textClassName)}
      />
      <span>#{pullRequest.number}</span>
      {variant === "card" && pullRequest.title ? (
        <span className="max-w-72 truncate font-normal text-muted-foreground">
          {pullRequest.title}
        </span>
      ) : null}
    </UrlLink>
  );
};

const ThreadPullRequestPills = ({
  pullRequests,
  unavailable,
}: {
  pullRequests: readonly TaskPullRequest[];
  unavailable: boolean;
}) => {
  if (pullRequests.length > 0) {
    return (
      <span className="flex shrink-0 items-center gap-1.5">
        {pullRequests.map((pullRequest) => (
          <PullRequestPillLink key={pullRequest.url} pullRequest={pullRequest} variant="compact" />
        ))}
      </span>
    );
  }
  if (unavailable) {
    return (
      <span
        title="Couldn't check this thread's pull request"
        className="shrink-0 text-xs text-muted-foreground"
      >
        PR unavailable
      </span>
    );
  }
  return null;
};

const ThreadCard = ({
  thread,
  pullRequests,
  pullRequestUnavailable,
  busy,
  onDetach,
}: {
  thread: TaskThread;
  pullRequests: readonly TaskPullRequest[];
  pullRequestUnavailable: boolean;
  busy: boolean;
  onDetach: () => void;
}) => {
  const navigate = useBbNavigate();
  const meta = THREAD_STATUS_META[thread.liveStatus];
  return (
    <div className="mb-2 flex items-center gap-3 rounded-md border border-border bg-card px-3 py-2 shadow-2xs">
      <span
        className={cn("flex shrink-0 items-center gap-1.5 text-xs font-medium", meta.textClassName)}
      >
        <span aria-hidden className={cn("size-1.5 rounded-full", meta.dotClassName)} />
        {meta.label}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{thread.title}</div>
        <div className="text-xs text-muted-foreground">
          {thread.presetName} · attached {formatRelativeTime(thread.attachedAt)}
        </div>
      </div>
      <ThreadPullRequestPills pullRequests={pullRequests} unavailable={pullRequestUnavailable} />
      <button
        type="button"
        className="flex shrink-0 items-center gap-1 text-xs font-medium underline decoration-input underline-offset-2 hover:decoration-current"
        onClick={() => navigate.toThread(thread.threadId)}
      >
        Open thread
        <Icon name="ArrowUpRight" className="size-3" />
      </button>
      <button
        type="button"
        aria-label={`Detach ${thread.title}`}
        title="Detach from task"
        disabled={busy}
        className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-70"
        onClick={onDetach}
      >
        <Icon name="X" className="size-3" />
      </button>
    </div>
  );
};

const LAST_PRESET_STORAGE_KEY = "bb-tasks:last-dispatch-preset";

const loadLastPresetId = function loadLastPresetId(): string | null {
  try {
    return window.localStorage.getItem(LAST_PRESET_STORAGE_KEY);
  } catch {
    return null;
  }
};

const storeLastPresetId = function storeLastPresetId(presetId: string): void {
  try {
    window.localStorage.setItem(LAST_PRESET_STORAGE_KEY, presetId);
  } catch {
    // Remembering the preset is optional when storage is unavailable.
  }
};

interface DispatchControlProps {
  task: Task;
  presets: Preset[] | undefined;
  onError: (message: string) => void;
  align?: "start" | "end";
  className?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMenuReadinessChange?: (ready: boolean) => void;
}

export const DispatchControl = ({
  task,
  presets,
  onError,
  align = "end",
  className,
  open,
  onOpenChange,
  onMenuReadinessChange,
}: DispatchControlProps) => {
  const rpc = useRpc<DelegationRpcContract>();
  const tasksRpc = useTasksRpc();
  const [dispatching, setDispatching] = useState(false);
  const [lastPresetId, setLastPresetId] = useState(loadLastPresetId);
  const [createDialogKey, setCreateDialogKey] = useState<number | null>(null);
  const { confirmBlockedWork, blockedWorkDialog } = useBlockedWorkConfirm();

  const busy = useRef(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const dispatch = async (presetId: string) => {
    if (busy.current || !presets?.some((preset) => preset.id === presetId)) {
      return;
    }
    busy.current = true;
    onMenuReadinessChange?.(false);
    setDispatching(true);
    await Promise.try(async () => {
      if (!(await confirmBlockedWork(task)) || !mounted.current) {
        return;
      }
      const taskAddress = { taskId: task.id };
      await rpc.call("delegate", { ...taskAddress, presetId });
    })
      .catch((error: unknown) => {
        if (mounted.current) {
          onError(errorMessage(error));
        }
      })
      .finally(() => {
        busy.current = false;
        if (mounted.current) {
          setDispatching(false);
        }
      });
  };

  const pickPreset = (preset: Preset) => {
    setLastPresetId(preset.id);
    storeLastPresetId(preset.id);
    void dispatch(preset.id);
  };

  const primarySegment = "bg-primary text-primary-foreground hover:bg-primary/90";

  const current =
    presets?.find((preset) => preset.id === lastPresetId) ??
    (presets ? [...presets].toSorted((a, b) => a.name.localeCompare(b.name))[0] : undefined);

  const menuAvailable = !dispatching && current !== undefined;
  const { triggerRef, contentRef, onCloseAutoFocus } = usePropertyMenuFocus(open && menuAvailable);
  useLayoutEffect(() => {
    onMenuReadinessChange?.(menuAvailable);
    return () => onMenuReadinessChange?.(false);
  }, [menuAvailable, onMenuReadinessChange]);
  useEffect(() => {
    if (open && !menuAvailable) {
      onOpenChange(false);
    }
  }, [open, menuAvailable, onOpenChange]);

  if (presets !== undefined && presets.length === 0) {
    return (
      <>
        <Button
          size="sm"
          className={cn("h-7 gap-1.5", primarySegment, className)}
          onClick={() => setCreateDialogKey(Date.now())}
        >
          <Icon name="Plus" className="size-3.5 shrink-0" />
          Add a preset…
        </Button>
        {createDialogKey === null ? null : (
          <PresetDialog
            key={createDialogKey}
            open
            onOpenChange={(openThread) => {
              if (!openThread) {
                setCreateDialogKey(null);
              }
            }}
            editing={null}
            onSave={(draft) => savePresetDraft(tasksRpc, null, draft)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div className={cn("flex min-w-0", className)}>
        <Button
          size="sm"
          disabled={dispatching || !current}
          className={cn("h-7 min-w-0 flex-1 gap-1.5 rounded-r-none", primarySegment)}
          onClick={() => {
            if (current) {
              pickPreset(current);
            }
          }}
        >
          <span className="truncate">
            {dispatching ? "Dispatching…" : (current?.name ?? "Dispatch")}
          </span>
        </Button>
        <DropdownMenu open={open && menuAvailable} onOpenChange={onOpenChange}>
          <DropdownMenuTrigger ref={triggerRef} asChild disabled={dispatching || !current}>
            <Button
              size="sm"
              aria-label="Choose dispatch preset"
              className={cn(
                "h-7 shrink-0 rounded-l-none border-l border-primary-foreground/25 px-1",
                primarySegment,
              )}
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent ref={contentRef} onCloseAutoFocus={onCloseAutoFocus} align={align}>
            <DropdownMenuLabel>Dispatch with preset</DropdownMenuLabel>
            {(presets ?? []).map((preset) => (
              <DropdownMenuItem key={preset.id} onSelect={() => pickPreset(preset)}>
                <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                <span className="text-xs text-muted-foreground">{preset.modelId}</span>
                {preset.id === current?.id ? <Icon name="Check" className="size-3.5" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {blockedWorkDialog}
    </>
  );
};

interface ThreadsSectionProps {
  threads: TaskThread[];
  pullRequests: TaskPullRequest[] | undefined;
  unavailableThreadIds: string[];
  onDetach: (thread: TaskThread) => Promise<void>;
  onError: (message: string) => void;
}

export const ThreadsSection = ({
  threads,
  pullRequests,
  unavailableThreadIds,
  onDetach,
  onError,
}: ThreadsSectionProps) => {
  const [confirm, setConfirm] = useState<TaskThread | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  const performDetach = async (thread: TaskThread) => {
    setPending((current) => new Set(current).add(thread.id));
    await Promise.try(() => onDetach(thread))
      .catch((error: unknown) => onError(errorMessage(error)))
      .finally(() => {
        setPending((current) => {
          const next = new Set(current);
          next.delete(thread.id);
          return next;
        });
      });
  };

  const activeCount = threads.filter(isActiveThread).length;
  const attachedThreadIds = new Set(threads.map((thread) => thread.threadId));
  const pullRequestsByThread = new Map<string, TaskPullRequest[]>();
  const taskOnlyPullRequests: TaskPullRequest[] = [];
  for (const pullRequest of pullRequests ?? []) {
    let matchedThread = false;
    for (const threadId of pullRequest.threadIds) {
      if (!attachedThreadIds.has(threadId)) {
        continue;
      }
      matchedThread = true;
      const list = pullRequestsByThread.get(threadId) ?? [];
      list.push(pullRequest);
      pullRequestsByThread.set(threadId, list);
    }
    if (!matchedThread) {
      taskOnlyPullRequests.push(pullRequest);
    }
  }
  const unavailable = new Set(unavailableThreadIds);

  if (threads.length === 0 && taskOnlyPullRequests.length === 0) {
    return null;
  }

  return (
    <section className="mt-6">
      {threads.length > 0 ? (
        <>
          <div className="mb-2 flex items-center gap-2 pt-1.5 text-xs font-semibold text-muted-foreground">
            Agent threads
            {activeCount > 0 ? (
              <span className="font-normal">{activeCount} working now</span>
            ) : null}
          </div>
          {threads.map((thread) => (
            <ThreadCard
              key={thread.id}
              thread={thread}
              pullRequests={pullRequestsByThread.get(thread.threadId) ?? []}
              pullRequestUnavailable={unavailable.has(thread.threadId)}
              busy={pending.has(thread.id)}
              onDetach={() => setConfirm(thread)}
            />
          ))}
        </>
      ) : null}
      {taskOnlyPullRequests.length > 0 ? (
        <div className={threads.length > 0 ? "mt-4" : undefined}>
          <div className="mb-2 flex items-center gap-2 pt-1.5 text-xs font-semibold text-muted-foreground">
            Linked pull requests
          </div>
          <div className="flex flex-wrap gap-2">
            {taskOnlyPullRequests.map((pullRequest) => (
              <PullRequestPillLink key={pullRequest.url} pullRequest={pullRequest} variant="card" />
            ))}
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConfirm(null);
          }
        }}
        title="Detach thread?"
        description={
          confirm
            ? `"${confirm.title}" will no longer be listed on this task. The thread itself is not deleted; re-attach it with bb tasks attach.`
            : ""
        }
        confirmLabel="Detach"
        onConfirm={() => {
          if (confirm) {
            void performDetach(confirm);
          }
        }}
      />
    </section>
  );
};
