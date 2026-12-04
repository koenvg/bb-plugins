import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ListView } from "../views/list/index.js";
import type { VisibleTaskOrder } from "../views/list/index.js";
import { DetailView } from "../views/detail/index.js";
import { useTasksSession } from "../views/detail/task-session.js";
import { useAdjacentTaskPreviews, useTaskPreviews } from "./task-data.js";
import { ShortcutOwner } from "./shortcut-provider.js";
import { TicketPanelContent, useOpenTicketPanel } from "./ticket-panel.js";
import type { TicketAttachment } from "./ticket-panel.js";
import { canRestoreBrowseFocus, useBrowseFocus, useBrowseShortcuts } from "./browse-keyboard.js";
import type { BrowseFocusTarget } from "./browse-keyboard.js";
import {
  PANEL_PATH,
  TaskLinkNavigationContext,
  tasksRouteToSubPath,
  useTasksNavigation,
} from "./routes.js";
import type { ResolvedTasksRoute } from "./routes.js";

export type BrowseRoute = Extract<ResolvedTasksRoute, { kind: "all" | "active" | "project" }>;

interface BrowseDetailPaneProps {
  contextRevision: number;
  detailHidden: boolean;
  detailRef: RefObject<HTMLElement | null>;
  onMissing: (taskKey: string, stillUnavailable?: () => boolean) => void;
  onOpenStandalone: (taskKey: string) => void;
  onReady: (taskKey: string) => void;
  onScroll: (top: number) => void;
  openTaskLink: (taskKey: string) => void;
  paging: ReturnType<typeof useBrowseShortcuts>;
  readyKey: string | null;
  selectedKey: string | null;
}

const BrowseDetailPane = ({
  contextRevision,
  detailHidden,
  detailRef,
  onMissing,
  onOpenStandalone,
  onReady,
  onScroll,
  openTaskLink,
  paging,
  readyKey,
  selectedKey,
}: BrowseDetailPaneProps) => (
  <section
    ref={detailRef}
    aria-label="Selected ticket"
    hidden={detailHidden}
    inert={detailHidden}
    tabIndex={-1}
    onScroll={(event) => {
      if (!detailHidden) {
        onScroll(event.currentTarget.scrollTop);
      }
    }}
    className="h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain"
  >
    <ShortcutOwner value={{ rootRef: detailRef }}>
      {selectedKey ? (
        <>
          <div className="sticky top-0 z-10 flex min-h-10 bg-background items-center gap-2 border-b border-border-hairline px-3 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">{selectedKey}</span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 pointer-coarse:size-11"
              aria-label="Previous task"
              disabled={!paging.previous}
              onClick={() => paging.move(-1)}
            >
              <Icon name="ChevronUp" className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 pointer-coarse:size-11"
              aria-label="Next task"
              disabled={!paging.next}
              onClick={() => paging.move(1)}
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              aria-label="Open standalone ticket"
              onClick={() => onOpenStandalone(selectedKey)}
            >
              <Icon name="ArrowUpRight" className="size-3.5" />
            </Button>
          </div>
          {readyKey ? (
            <TaskLinkNavigationContext.Provider value={openTaskLink}>
              <DetailView
                taskKey={readyKey}
                onReady={onReady}
                onMissing={onMissing}
                reconcileRevision={contextRevision}
              />
            </TaskLinkNavigationContext.Provider>
          ) : (
            <output className="block p-6 text-sm text-muted-foreground">
              Waiting for the ticket list…
            </output>
          )}
        </>
      ) : (
        <p className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
          Select a ticket to view and edit
        </p>
      )}
    </ShortcutOwner>
  </section>
);

/** The accepted route is the only selected identity. The list owns its rendered order;
 * this boundary owns composition and safe requests, never another editor session. */
export const BrowseWorkspace = ({
  route,
  noProjects = false,
}: {
  route: BrowseRoute;
  noProjects?: boolean;
}) => {
  const navigate = useBbNavigate();
  const navigation = useTasksNavigation();
  const session = useTasksSession();
  if (!session) {
    throw new Error("Browse workspace requires a tasks session");
  }
  const [order, setOrder] = useState<VisibleTaskOrder & { scope: string }>({
    keys: [],
    scope: "",
    settled: false,
  });
  const previews = useTaskPreviews();
  const scope = route.kind === "project" ? route.projectId : route.kind;
  const reportOrder = useCallback(
    (next: VisibleTaskOrder) => {
      previews.warm([]);
      setOrder({ ...next, scope });
    },
    [previews, scope],
  );
  const selectedKey = route.taskKey ?? null;
  // Validation gates first lookup; the list reconciles subsequent removals while
  // retaining the originating rendered tree until safe clearing is accepted.
  const [validatedKey, setValidatedKey] = useState<string | null>(null);
  const showTicket = useOpenTicketPanel();
  const [paneUnavailable, setPaneUnavailable] = useState(false);
  const openTicket = useCallback(() => {
    setPaneUnavailable(!showTicket());
  }, [showTicket]);
  const [attachment, setAttachment] = useState<TicketAttachment>(null);
  const detailOutlet = attachment?.element ?? null;
  const detailVisible = attachment !== null;
  const recovering = attachment?.recovery === true;
  const revealedSelection = useRef<string | null>(null);
  const [contextRevision, setContextRevision] = useState(0);
  const latestNoProjects = useRef(noProjects);
  useLayoutEffect(() => {
    latestNoProjects.current = noProjects;
  }, [noProjects]);
  const listRef = useRef<HTMLElement>(null);
  const listShortcutOwner = useMemo(() => ({ allowUnfocused: true, rootRef: listRef }), []);
  const detailRef = useRef<HTMLElement>(null);
  const canRestoreSectionFocus = useCallback(() => {
    const list = listRef.current;
    const detail = detailRef.current;
    return Boolean(list && detail && canRestoreBrowseFocus(list, detail));
  }, []);
  const detailScroll = useRef({ key: selectedKey, top: 0 });
  const {
    cancel: cancelFocus,
    arm: armFocus,
    onReady: handleReady,
  } = useBrowseFocus(selectedKey, listRef, detailRef);
  const latestOrder = useRef(order);
  useLayoutEffect(() => {
    latestOrder.current = order;
  }, [order]);
  const [returnFocusRevision, setReturnFocusRevision] = useState(0);
  const lastReturnedFocus = useRef(0);
  // List and detail can confirm the same removal in one refresh.
  const clearing = useRef({ pending: false, selectedKey });
  useLayoutEffect(() => {
    if (clearing.current.selectedKey !== selectedKey) {
      clearing.current = { pending: false, selectedKey };
    }
  }, [selectedKey]);

  const commitSelection = useCallback(
    (taskKey: string | null) => {
      const origin = clearing.current;
      if (taskKey === null && origin.pending) {
        return;
      }
      origin.pending = taskKey === null;
      navigate.toPluginPanel(PANEL_PATH, {
        replace: true,
        subPath: tasksRouteToSubPath({
          ...route,
          taskKey: taskKey ?? undefined,
        }),
      });
    },
    [navigate, route],
  );
  const requestContextChange = useCallback(
    (commit: () => void) => {
      cancelFocus();
      void session.request(() => {
        previews.warm([]);
        commit();
        // Re-evaluate durable absence after an accepted non-selection context
        // change, even when it replaced a previously failed removal request.
        setContextRevision((revision) => revision + 1);
      });
    },
    [session, cancelFocus, previews],
  );
  const requestSelection = useCallback(
    (taskKey: string, target?: BrowseFocusTarget) => {
      cancelFocus();
      // Reveal on the user's request, not after a delayed save. A later host
      // tab switch must not be undone when that save eventually finishes.
      openTicket();
      void session.request(() => {
        // A saved navigation must still point at a confirmed visible result.
        if (
          target &&
          (!latestOrder.current.settled || !latestOrder.current.keys.includes(taskKey))
        ) {
          return;
        }
        // Only an accepted destination consumes its reveal. A failed request
        // retains this callback for Retry, while cancellation consumes nothing.
        revealedSelection.current = taskKey;
        if (target) {
          armFocus(taskKey, target);
        }
        if (taskKey !== selectedKey || !target) {
          commitSelection(taskKey);
        }
      });
    },
    [session, commitSelection, selectedKey, cancelFocus, armFocus, openTicket],
  );

  const presentInOrder = selectedKey !== null && order.settled && order.keys.includes(selectedKey);
  if (selectedKey !== validatedKey && (selectedKey === null || presentInOrder)) {
    setValidatedKey(selectedKey);
  }
  useEffect(() => {
    if (selectedKey !== null && selectedKey !== validatedKey && order.settled) {
      cancelFocus();
      void session.request(() => {
        revealedSelection.current = null;
        commitSelection(null);
      });
    }
  }, [selectedKey, validatedKey, order, cancelFocus, session, commitSelection]);

  const openTaskLink = useCallback(
    (taskKey: string) => {
      const key = taskKey.toUpperCase();
      if (order.keys.includes(key)) {
        requestSelection(key);
      } else {
        navigation.go({ kind: "task", taskKey });
      }
    },
    [order.keys, requestSelection, navigation],
  );
  const onMissing = useCallback(
    (taskKey: string, stillUnavailable: () => boolean = () => true) => {
      if (taskKey !== selectedKey) {
        return;
      }
      cancelFocus();
      void session.request(() => {
        if (stillUnavailable()) {
          commitSelection(null);
        }
      });
    },
    [selectedKey, session, commitSelection, cancelFocus],
  );
  // A restored or externally accepted selection reveals the native Ticket tab.
  // Closing or switching tabs alone must not trigger an automatic reopen.
  useEffect(() => {
    if (selectedKey && selectedKey !== revealedSelection.current) {
      openTicket();
    }
    revealedSelection.current = selectedKey;
  }, [selectedKey, openTicket]);
  const unavailableContext = useMemo(
    () => (noProjects && selectedKey ? { contextRevision, selectedKey } : null),
    [noProjects, selectedKey, contextRevision],
  );
  useEffect(() => {
    if (unavailableContext) {
      onMissing(unavailableContext.selectedKey, () => latestNoProjects.current);
    }
  }, [unavailableContext, onMissing]);
  // A current settled order validates a destination in this accepted render.
  // Initial/unsettled routes still wait; a previously validated editor stays
  // mounted while authoritative removal crosses the pending-edit barrier.
  const readyKey = selectedKey === validatedKey || presentInOrder ? selectedKey : null;
  useAdjacentTaskPreviews(readyKey, {
    keys: order.keys,
    settled: order.settled && order.scope === scope && !noProjects,
  });
  const detailHidden = !detailVisible;

  useLayoutEffect(() => {
    if (detailScroll.current.key !== selectedKey) {
      detailScroll.current = { key: selectedKey, top: 0 };
    }
    if (detailOutlet?.contains(detailRef.current) && detailRef.current) {
      detailRef.current.scrollTop = detailScroll.current.top;
    }
  }, [selectedKey, detailOutlet]);
  const backToList = () =>
    requestContextChange(() => {
      setReturnFocusRevision((revision) => revision + 1);
      setPaneUnavailable(false);
    });
  const paging = useBrowseShortcuts({
    back: backToList,
    detailRef,
    listRef,
    order,
    requestSelection,
    selectedKey,
  });
  useLayoutEffect(() => {
    const list = listRef.current;
    const detail = detailRef.current;
    if (!list || !detail) {
      return;
    }
    const requestedReturn = lastReturnedFocus.current !== returnFocusRevision;
    if (requestedReturn && recovering) {
      return;
    }
    lastReturnedFocus.current = returnFocusRevision;
    // Hiding a mounted pane must not leave its controls holding keyboard focus.
    // Resize never focuses an editor, nor steals focus from another BB pane.
    if (
      (requestedReturn && canRestoreBrowseFocus(list, detail)) ||
      (detailHidden && detail.contains(document.activeElement))
    ) {
      const target =
        list.querySelector<HTMLElement>('[data-nav-item][aria-current="true"]') ?? list;
      target.focus({ preventScroll: true });
    }
  }, [detailHidden, returnFocusRevision, recovering]);
  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden" data-browse-layout="native">
      {recovering && (
        <output className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-sm">
          <span className="flex-1">
            BB couldn&apos;t open the Ticket pane. Recover your edits here.
          </span>
          <Button variant="outline" size="sm" onClick={openTicket}>
            Try Ticket pane again
          </Button>
          <Button variant="ghost" size="sm" onClick={backToList}>
            Back to list
          </Button>
        </output>
      )}
      <section
        ref={listRef}
        aria-label="Ticket list"
        hidden={recovering}
        inert={recovering}
        tabIndex={-1}
        className="flex h-full min-h-0 flex-col min-w-0 flex-1"
      >
        <div className="min-h-0 flex-1">
          <ShortcutOwner value={listShortcutOwner}>
            <ListView
              projectId={route.kind === "project" ? route.projectId : null}
              activeOnly={route.kind === "active"}
              visible={!recovering}
              selectedTaskKey={readyKey}
              onRequestSelection={requestSelection}
              onVisibleOrderChange={reportOrder}
              onRequestContextChange={requestContextChange}
              canRestoreSectionFocus={canRestoreSectionFocus}
              onSelectionUnavailable={onMissing}
              reconcileRevision={contextRevision}
              scopeUnavailable={noProjects}
            />
          </ShortcutOwner>
        </div>
      </section>
      <TicketPanelContent
        onOutletChange={setAttachment}
        onReveal={openTicket}
        recovery={paneUnavailable && selectedKey !== null}
      >
        <BrowseDetailPane
          contextRevision={contextRevision}
          detailHidden={detailHidden}
          detailRef={detailRef}
          onMissing={onMissing}
          onOpenStandalone={(taskKey) => navigation.go({ kind: "task", taskKey })}
          onReady={handleReady}
          onScroll={(top) => {
            detailScroll.current = { key: selectedKey, top };
          }}
          openTaskLink={openTaskLink}
          paging={paging}
          readyKey={readyKey}
          selectedKey={selectedKey}
        />
      </TicketPanelContent>
    </div>
  );
};
