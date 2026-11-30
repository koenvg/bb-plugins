import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { Label, Task, TaskStatus, TaskThread } from "../../shared/contract.js";
import { useBoardData } from "./data.js";
import type { BoardCardMeta } from "./data.js";
import { useShortcuts } from "../../shell/shortcut-provider.js";
import { PriorityEditor, StatusEditor } from "../list/property-menus.js";
import type { EditFn } from "../list/property-menus.js";
import {
  focusedTaskKey,
  moveFocusAcrossColumns,
  moveFocusInColumn,
} from "../keyboard-navigation.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { NewTaskDialog } from "../manage/new-task-dialog.js";
import {
  applyBoardMove,
  BOARD_STATUSES,
  dropIndexForPointer,
  dropNeighborsForIndex,
  visibleBoardStatuses,
} from "./drop-position.js";
import { PriorityIcon, StatusIcon } from "./icons.js";
import { STATUS_LABELS } from "../list/lib.js";
import { DependencyChip } from "../list/filter-bar.js";
import type { DependencyFilter } from "../list/filter-bar.js";
import { DependencyBadges, useBlockedWorkConfirm } from "../dependencies.js";
import { Button } from "@/components/ui/button";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "../../shared/errors.js";
import { cn } from "@/lib/utils";

const DRAG_THRESHOLD_PX = 5;

const EMPTY_META: BoardCardMeta = {
  attachmentCount: 0,
  subDone: 0,
  subTotal: 0,
  workingThreads: [],
};

type ColumnMap = Record<TaskStatus, Task[]>;

const groupColumns = function groupColumns(tasks: readonly Task[]): ColumnMap {
  const columns: ColumnMap = {
    backlog: [],
    canceled: [],
    done: [],
    in_progress: [],
    in_review: [],
    todo: [],
  };
  for (const task of tasks) {
    columns[task.status].push(task);
  }
  return columns;
};

const findBoardTask = function findBoardTask(columns: ColumnMap, taskId: string) {
  return Object.values(columns)
    .flat()
    .find((task) => task.id === taskId);
};

interface DragState {
  taskId: string;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  overStatus: TaskStatus | null;
  dropIndex: number;
}

const WorkingAgentsChip = ({ threads }: { threads: TaskThread[] }) => {
  if (threads.length === 0) {
    return null;
  }
  return (
    <span className="flex min-w-0 items-center gap-1 font-medium text-success">
      <span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-success" />
      <span className="truncate">
        {threads.length === 1 ? threads[0]?.presetName : `${threads.length} agents`}
      </span>
    </span>
  );
};

interface TaskCardProps {
  task: Task;
  labelsById: Map<string, Label>;
  meta: BoardCardMeta;
  ghost?: boolean;
  dragging?: boolean;
  cardRef?: (element: HTMLDivElement | null) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onClick?: () => void;
  menu?: ReactNode;
}

const TaskCard = ({
  task,
  labelsById,
  meta,
  ghost = false,
  dragging = false,
  cardRef,
  onPointerDown,
  onClick,
  menu,
}: TaskCardProps) => {
  const labels = task.labelIds
    .map((labelId) => labelsById.get(labelId))
    .filter((label): label is Label => label !== undefined);
  const className = cn(
    "relative shrink-0 rounded-lg border border-border bg-card px-2.5 py-2 shadow-2xs select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    ghost ? "rotate-2 shadow-md" : "cursor-pointer touch-none hover:border-input",
    dragging && "opacity-40",
  );
  const content = (
    <>
      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="tabular-nums">{task.key}</span>
        <WorkingAgentsChip threads={meta.workingThreads} />
      </div>
      <div className="mt-1 line-clamp-2 text-sm leading-snug font-medium">{task.title}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <PriorityIcon priority={task.priority} />
        <DependencyBadges task={task} className="text-2xs" />
        {labels.map((label) => (
          <span
            key={label.id}
            className="flex items-center gap-1 rounded-md border border-border px-1.5 text-2xs text-muted-foreground"
          >
            <span
              aria-hidden
              className="size-1.5 rounded-full"
              style={{ backgroundColor: label.color }}
            />
            {label.name}
          </span>
        ))}
        {meta.subTotal > 0 ? (
          <span className="flex items-center gap-0.5 text-2xs text-muted-foreground">
            <Icon name="GitBranch" className="size-3" />
            {meta.subDone}/{meta.subTotal}
          </span>
        ) : null}
        {meta.attachmentCount > 0 ? (
          <Icon
            name="Paperclip"
            className="size-3 text-muted-foreground"
            aria-label={`${meta.attachmentCount} attachments`}
          />
        ) : null}
      </div>
    </>
  );
  if (!onClick) {
    return (
      <div className={className} data-task-key={task.key}>
        {content}
      </div>
    );
  }
  return (
    <div
      ref={cardRef}
      data-task-key={task.key}
      data-nav-item
      role="button"
      tabIndex={0}
      aria-label={`Open ${task.key}: ${task.title}`}
      onPointerDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) {
          onPointerDown?.(event);
        }
      }}
      onClick={(event) => {
        if (event.currentTarget.contains(event.target as Node)) {
          onClick();
        }
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick();
        }
      }}
      className={className}
    >
      {content}
      {menu}
    </div>
  );
};

type CardMenu = "status" | "priority";

const CardMenuAnchor = ({
  task,
  menu,
  onEdit,
  onClose,
  onReturnFocus,
}: {
  task: Task;
  menu: CardMenu;
  onEdit: EditFn;
  onClose: () => void;
  onReturnFocus: () => void;
}) => {
  const Editor = menu === "status" ? StatusEditor : PriorityEditor;
  return (
    <Editor
      task={task}
      onEdit={onEdit}
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        onReturnFocus();
      }}
      trigger={
        <span
          aria-hidden
          tabIndex={-1}
          className="pointer-events-none absolute bottom-0 left-2 size-0"
        />
      }
    />
  );
};

const BoardSkeleton = () => {
  return (
    <DelayedLoading>
      <div className="flex h-full items-start gap-3 overflow-x-auto p-4">
        {BOARD_STATUSES.map((status) => (
          <div key={status} className="flex w-[230px] shrink-0 flex-col gap-2 p-1">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ))}
      </div>
    </DelayedLoading>
  );
};

interface BoardViewProps {
  projectId: string;
}

export const BoardView = ({ projectId }: BoardViewProps) => {
  const navigation = useTasksNavigation();
  const board = useBoardData(projectId);

  const [dependency, setDependency] = useState<DependencyFilter | undefined>();
  const { scope, tasks } = board;
  const { rpc } = scope;
  const source = useMemo(() => {
    if (tasks === undefined) {
      return undefined;
    }
    return groupColumns(
      dependency === undefined
        ? tasks
        : tasks.filter((task) => (task.blocked === true) === (dependency === "blocked")),
    );
  }, [tasks, dependency]);
  const [move, setMove] = useState<{
    scope: typeof scope;
    source: ColumnMap;
    columns: ColumnMap;
  } | null>(null);
  const columns = move?.scope === scope && move.source === source ? move.columns : source;
  const committedColumns = useRef<{
    scope: typeof scope;
    source: ColumnMap;
    columns: ColumnMap;
  } | null>(null);
  useLayoutEffect(() => {
    committedColumns.current = source && columns ? { columns, scope, source } : null;
    return () => {
      committedColumns.current = null;
    };
  }, [scope, source, columns]);

  const [gesture, setGesture] = useState<(DragState & { scope: typeof scope }) | null>(null);
  const drag = gesture?.scope === scope ? gesture : null;
  const [quickAddStatus, setQuickAddStatus] = useState<TaskStatus | null>(null);
  const [moveFailure, setMoveFailure] = useState<{ scope: typeof scope; message: string } | null>(
    null,
  );
  const moveError = moveFailure?.scope === scope ? moveFailure.message : null;
  const boardRef = useRef<HTMLDivElement | null>(null);
  const columnRefs = useRef(new Map<TaskStatus, HTMLDivElement>());
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const suppressClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const findDropTarget = (
    x: number,
    y: number,
    draggedTaskId: string,
  ): { status: TaskStatus; index: number } | null => {
    const view = committedColumns.current;
    if (view?.scope !== scope) {
      return null;
    }
    const current = view.columns;
    const boardRect = boardRef.current?.getBoundingClientRect();
    if (
      boardRect &&
      (y < boardRect.top - 24 ||
        y > boardRect.bottom + 24 ||
        x < boardRect.left ||
        x > boardRect.right)
    ) {
      return null;
    }
    for (const status of visibleBoardStatuses(current)) {
      const columnElement = columnRefs.current.get(status);
      if (!columnElement) {
        continue;
      }
      const rect = columnElement.getBoundingClientRect();
      if (x < rect.left - 6 || x > rect.right + 6) {
        continue;
      }
      const centers = current[status]
        .filter((task) => task.id !== draggedTaskId)
        .map((task) => {
          const cardElement = cardRefs.current.get(task.id);
          if (!cardElement) {
            return Number.NEGATIVE_INFINITY;
          }
          const cardRect = cardElement.getBoundingClientRect();
          return cardRect.top + cardRect.height / 2;
        });
      return { index: dropIndexForPointer(centers, y), status };
    }
    return null;
  };

  const { confirmBlockedWork, blockedWorkDialog } = useBlockedWorkConfirm();

  const commitDrop = async (taskId: string, toStatus: TaskStatus, dropIndex: number) => {
    const view = committedColumns.current;
    if (view?.scope !== scope) {
      return;
    }
    const task = findBoardTask(view.columns, taskId);
    if (!task) {
      return;
    }
    if (
      toStatus === "in_progress" &&
      task.status !== "in_progress" &&
      !(await confirmBlockedWork(task))
    ) {
      return;
    }
    const ready = committedColumns.current;
    if (ready?.scope !== scope || !findBoardTask(ready.columns, taskId)) {
      return;
    }
    const current = ready.columns;
    const neighbors = dropNeighborsForIndex(
      current[toStatus].map((candidateTask) => candidateTask.id),
      taskId,
      dropIndex,
    );
    setMoveFailure(null);
    setMove({
      columns: applyBoardMove(current, taskId, toStatus, dropIndex),
      scope,
      source: ready.source,
    });
    const handleMoveFailure = (error: unknown) => {
      if (committedColumns.current?.scope !== scope) {
        return;
      }
      setMoveFailure({ message: errorMessage(error), scope });
      board.refresh();
    };
    void rpc
      .call("boardMove", {
        afterTaskId: neighbors.afterTaskId,
        beforeTaskId: neighbors.beforeTaskId,
        status: toStatus,
        taskId,
      })
      .then((result) => {
        if (committedColumns.current?.scope !== scope) {
          return;
        }
        if (!result.ok) {
          setMoveFailure({ message: result.error.message, scope });
          board.refresh();
        }
        return;
      }, handleMoveFailure);
  };

  const handleCardPointerDown = (event: ReactPointerEvent<HTMLDivElement>, task: Task) => {
    if (event.button !== 0 || dragCleanupRef.current) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const start = {
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      x: event.clientX,
      y: event.clientY,
    };
    let active = false;

    const updateDrag = (moveEvent: PointerEvent) => {
      const target = findDropTarget(moveEvent.clientX, moveEvent.clientY, task.id);
      setGesture({
        dropIndex: target?.index ?? 0,
        offsetX: start.offsetX,
        offsetY: start.offsetY,
        overStatus: target?.status ?? null,
        scope,
        taskId: task.id,
        width: start.width,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      });
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (!active) {
        const distance = Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y);
        if (distance < DRAG_THRESHOLD_PX) {
          return;
        }
        active = true;
      }
      moveEvent.preventDefault();
      updateDrag(moveEvent);
    };
    const finish = (upEvent: PointerEvent | null) => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (!active) {
        return;
      }
      if (upEvent) {
        const target = findDropTarget(upEvent.clientX, upEvent.clientY, task.id);
        if (target) {
          void commitDrop(task.id, target.status, target.index);
        }
      }
      setGesture(null);
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    };
    const onUp = (upEvent: PointerEvent) => finish(upEvent);
    const onCancel = () => finish(null);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    dragCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  };

  const openTask = (task: Task) => {
    if (suppressClickRef.current) {
      return;
    }
    navigation.go({ kind: "task", taskKey: task.key });
  };

  const [cardMenu, setCardMenu] = useState<{
    taskKey: string;
    menu: CardMenu;
  } | null>(null);
  const openCardMenu = (menu: CardMenu) => {
    const taskKey = focusedTaskKey(boardRef.current);
    if (taskKey === null) {
      return false;
    }
    setCardMenu({ menu, taskKey });
  };
  const editCard: EditFn = (task, patch) => {
    if (patch.status !== undefined) {
      void commitDrop(task.id, patch.status, columns?.[patch.status].length ?? 0);
      return;
    }
    void rpc.call("updateTask", { taskId: task.id, ...patch }).then(board.refresh, board.refresh);
  };

  useShortcuts({
    "board.down": () => moveFocusInColumn(boardRef.current, 1),
    "board.left": () => moveFocusAcrossColumns(boardRef.current, -1),
    "board.open": () => {
      const taskKey = focusedTaskKey(boardRef.current);
      if (taskKey === null) {
        return false;
      }
      navigation.go({ kind: "task", taskKey });
    },
    "board.priority": () => openCardMenu("priority"),
    "board.right": () => moveFocusAcrossColumns(boardRef.current, 1),
    "board.status": () => openCardMenu("status"),
    "board.up": () => moveFocusInColumn(boardRef.current, -1),
  });

  if (columns === undefined) {
    if (board.error) {
      const handleRefresh = board.refresh;
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p>Failed to load the board: {board.error}</p>
          <Button variant="outline" size="sm" onClick={handleRefresh}>
            Retry
          </Button>
        </div>
      );
    }
    return <BoardSkeleton />;
  }

  const { labelsById, metaByTaskId } = board;
  const ghostTask = drag
    ? Object.values(columns)
        .flat()
        .find((task) => task.id === drag.taskId)
    : undefined;

  const renderColumn = (status: TaskStatus) => {
    const cards = columns[status];
    const isDragOver = drag !== null && drag.overStatus === status;
    const remaining = drag ? cards.filter((task) => task.id !== drag.taskId) : cards;
    const indicatorBeforeTaskId = isDragOver ? (remaining[drag.dropIndex]?.id ?? null) : undefined;
    const indicator = (
      <div key="drop-indicator" className="h-0.5 shrink-0 rounded-full bg-primary" />
    );
    const children: ReactNode[] = [];
    for (const task of cards) {
      if (task.id === indicatorBeforeTaskId) {
        children.push(indicator);
      }
      children.push(
        <TaskCard
          key={task.id}
          task={task}
          labelsById={labelsById}
          meta={metaByTaskId.get(task.id) ?? EMPTY_META}
          dragging={drag?.taskId === task.id}
          cardRef={(element) => {
            if (element) {
              cardRefs.current.set(task.id, element);
            } else {
              cardRefs.current.delete(task.id);
            }
          }}
          onPointerDown={(event) => handleCardPointerDown(event, task)}
          onClick={() => openTask(task)}
          menu={
            cardMenu?.taskKey === task.key ? (
              <CardMenuAnchor
                task={task}
                menu={cardMenu.menu}
                onEdit={editCard}
                onClose={() => setCardMenu(null)}
                onReturnFocus={() => cardRefs.current.get(task.id)?.focus()}
              />
            ) : null
          }
        />,
      );
    }
    if (indicatorBeforeTaskId === null) {
      children.push(indicator);
    }

    return (
      <div key={status} className="flex max-h-full w-[230px] shrink-0 flex-col">
        <div className="flex items-center gap-1.5 px-1 pb-2 text-sm font-semibold">
          <StatusIcon status={status} />
          <span>{STATUS_LABELS[status]}</span>
          <span className="font-normal text-muted-foreground">{cards.length}</span>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-6 text-muted-foreground"
            aria-label={`New ${STATUS_LABELS[status]} task`}
            onClick={() => setQuickAddStatus(status)}
          >
            <Icon name="Plus" className="size-3.5" />
          </Button>
        </div>
        <div
          ref={(element) => {
            if (element) {
              columnRefs.current.set(status, element);
            } else {
              columnRefs.current.delete(status);
            }
          }}
          data-board-column={status}
          className={cn(
            "flex min-h-16 flex-col gap-2 overflow-y-auto rounded-lg p-1",
            isDragOver && "bg-surface-selected outline-2 outline-dashed outline-input",
          )}
        >
          {children}
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 px-4 pt-3">
        <DependencyChip value={dependency} onChange={setDependency} />
      </div>
      {moveError ? (
        <p role="alert" className="px-4 pt-3 text-sm text-warning">
          {moveError}
        </p>
      ) : null}
      <div
        ref={boardRef}
        className={cn(
          "flex min-h-0 flex-1 items-start gap-3 overflow-x-auto p-4",
          drag !== null && "cursor-grabbing",
        )}
      >
        {visibleBoardStatuses(columns).map(renderColumn)}
        {drag && ghostTask ? (
          <div
            className="pointer-events-none fixed z-50"
            style={{
              left: drag.x - drag.offsetX,
              top: drag.y - drag.offsetY,
              width: drag.width,
            }}
          >
            <TaskCard
              task={ghostTask}
              labelsById={labelsById}
              meta={metaByTaskId.get(ghostTask.id) ?? EMPTY_META}
              ghost
            />
          </div>
        ) : null}
        <NewTaskDialog
          open={quickAddStatus !== null}
          onOpenChange={(open) => {
            if (!open) {
              setQuickAddStatus(null);
            }
          }}
          projectId={projectId}
          defaultStatus={quickAddStatus ?? undefined}
        />
        {blockedWorkDialog}
      </div>
    </div>
  );
};
