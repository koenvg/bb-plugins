import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  experimental_useSidebarThreads,
  experimental_useSidebarThreadSplit,
  useSdk,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
  useSidebarThreadRowStatuses,
  useSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import type {
  PluginBrowserBbSdk,
  PluginSidebarSection,
  PluginSidebarThread,
  PluginSidebarThreadRowStatus,
  PluginThreadListProps,
  ExperimentalProviderIconProps,
} from "@get-bb/plugin-sdk/app";
import { NameDialog } from "./name-dialog";
import type { NameRequest } from "./name-dialog";
import { useThreadListActions, useThreadListNavigation } from "./sidebar-actions";
import {
  cancelPrPanelRequest,
  requestPrPanel,
} from "../bb-plugin-github-insight/pr-panel-navigation";
import { ActionMenu, FOCUS_RING, TOOL_BUTTON } from "./action-menu";
import type { MenuItem } from "./action-menu";
import { groupMenuItems, newThreadScope, snoozeMenuItems, threadMenuItems } from "./thread-actions";
import { projectBadge } from "./project-badge";
import { Tip } from "./tip";
import { PrBadgeView } from "./pr-badge";
import { readSummary } from "./pr-insight";
import type { PrSummary } from "./pr-insight";
import { useSummaries } from "./use-summaries";
import { createSnoozeClient, SnoozeOwner, useSnoozeControls } from "./snooze-client";
import type { SnoozeClient } from "./snooze-client";
import { snoozeCommands } from "./snooze-commands";
import { wakeLabel, wakeTitle } from "./snooze-model";
import type { SnoozeControls } from "./snooze-model";
import { useNow } from "./use-now";
import { buildForest, visibleItems, naturalTreePlacements } from "./list-model";
import type { TreePlacement, Lifecycle, ListItem, ListOptions, SortField } from "./list-model";
import type { Tab } from "./tabs";
import { DEFAULT_PREFERENCES, readPreferences, savePreferences } from "./preferences";
import { isSettled, needsAttention, relativeTime, rowState, workItems } from "./row-cues";
import { RunningGlyph } from "./running-glyph";
import { ANTIGRAVITY_PROVIDER_ID, AntigravityIcon } from "./antigravity-icon";

const OVERSCAN = 5;

const HEIGHTS: Record<ListItem["kind"], number> = { group: 36, thread: 48 };
const CHILD_INDENT = 24;

type Provider = ExperimentalProviderIconProps["provider"] & { displayName?: string };

const ProviderGlyph = ({
  thread,
  provider,
  quiet,
}: {
  thread: PluginSidebarThread;
  provider: Provider;
  quiet: boolean;
}) => {
  let dot = thread.isUnread ? "bg-primary" : null;
  if (needsAttention(thread)) {
    dot = "bg-destructive";
  }
  return (
    <Tip
      text={provider.displayName ?? provider.id}
      className="z-10 row-start-1 flex size-4 items-center justify-center"
    >
      <span data-provider-glyph="" className="relative flex size-4 items-center justify-center">
        <ProviderIcon
          providerKind="agent"
          provider={provider}
          aria-hidden
          className={`size-4 ${quiet ? "opacity-50" : ""}`}
        />
        {dot ? (
          <span
            aria-hidden
            className={`absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-sidebar ${dot}`}
          />
        ) : null}
      </span>
    </Tip>
  );
};

const STATE_TONE = {
  danger: "bg-destructive/10 text-destructive",
  live: "text-primary",
  muted: "text-muted-foreground",
};

const StateOrTime = ({
  thread,
  hasDraft,
  rowStatus,
  now,
  wakeAt,
}: {
  thread: PluginSidebarThread;
  hasDraft: boolean;
  rowStatus: PluginSidebarThreadRowStatus | null;
  now: number;
  wakeAt: number | undefined;
}) => {
  const state = rowState(thread, hasDraft, rowStatus);
  const fade =
    "transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0 group-has-[[aria-haspopup=menu][aria-expanded=true]]/row:opacity-0 [@media(hover:none)]:hidden";
  const timeClass = `text-[11px] tabular-nums text-muted-foreground ${fade}`;
  if (!state && wakeAt !== undefined) {
    return (
      <time
        dateTime={new Date(wakeAt).toISOString()}
        title={wakeTitle(wakeAt)}
        className={timeClass}
      >
        {wakeLabel(wakeAt)}
      </time>
    );
  }
  if (!state) {
    return (
      <time dateTime={new Date(thread.updatedAt).toISOString()} className={timeClass}>
        {relativeTime(thread.updatedAt, now)}
      </time>
    );
  }
  return (
    <span
      title={state.title}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1 text-[11px] font-medium leading-4 ${STATE_TONE[state.tone]} ${fade}`}
    >
      {state.tone === "live" ? <RunningGlyph /> : null}
      {state.label === "Working" ? <span className="sr-only">{state.label}</span> : state.label}
    </span>
  );
};

const RowDetail = ({
  thread,
  rowStatus,
}: {
  thread: PluginSidebarThread;
  rowStatus: PluginSidebarThreadRowStatus | null;
}) => {
  const items = workItems(thread);
  if (rowStatus) {
    items.unshift({
      error: rowStatus.tone === "error",
      icon: rowStatus.icon,
      key: "status",
      text: rowStatus.label,
      title: rowStatus.label,
    });
  }
  const branch = thread.environment?.branchName;
  const cell =
    "col-start-2 row-start-2 flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground";
  if (items.length === 0) {
    return branch ? (
      <span className={`${cell} gap-1`} title={branch}>
        <Icon name="GitBranch" className="size-3 shrink-0" aria-hidden />
        <span className="truncate font-mono text-[11px]">{branch}</span>
      </span>
    ) : (
      <span className={cell} />
    );
  }
  return (
    <span className={cell}>
      {items.map((item) => (
        <Tip
          key={item.key}
          text={item.title}
          className={`z-10 inline-flex min-w-0 shrink-0 items-center gap-0.5 tabular-nums last:shrink ${item.error ? "text-destructive" : ""}`}
        >
          <Icon name={item.icon} className="size-3 shrink-0" aria-hidden />
          <span aria-hidden className="truncate">
            {item.text}
          </span>
          <span className="sr-only">{item.title}</span>
        </Tip>
      ))}
    </span>
  );
};

const ThreadRow = ({
  item,
  provider,
  activeThreadId,
  now,
  onToggle,
  onNavigate,
  sdk,
  sections,
  pinned,
  pullRequest,
  wakeAt,
  snoozes,
  requestName,
}: {
  provider: Provider;
  wakeAt: number | undefined;
  snoozes: SnoozeControls;
  requestName: (request: NameRequest) => void;
  pullRequest: PrSummary | null;
  item: Extract<ListItem, { kind: "thread" }>;
  activeThreadId: string | null;
  now: number;
  onToggle: (id: string) => void;
  onNavigate: () => void;
  sdk: PluginBrowserBbSdk;
  sections: readonly PluginSidebarSection[];
  pinned: readonly PluginSidebarThread[];
}) => {
  const { thread } = item;
  const actions = useThreadListActions(thread);
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const { splitProps, isAvailable: splitAvailable } = experimental_useSidebarThreadSplit(thread.id);
  const hasDraft =
    hasUnsubmittedDraft &&
    !rowStatus &&
    thread.indicator !== "draft" &&
    thread.indicator !== "working-draft";
  const selected = thread.id === activeThreadId;
  const quiet = isSettled(thread, rowStatus) && !selected;
  return (
    <div
      className={`group/row relative flex min-w-0 items-start ${item.context ? "opacity-60" : ""}`}
      style={{ height: HEIGHTS.thread, paddingLeft: `${item.depth * CHILD_INDENT}px` }}
    >
      <div
        className={`grid h-full min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)_auto] grid-rows-[1.25rem_1.25rem] content-center items-center gap-x-2 rounded-lg px-2 ${selected ? "bg-sidebar-accent" : "group-hover/row:bg-sidebar-accent/60"}`}
      >
        {item.hasChildren ? (
          <span className="relative col-start-1 row-start-1 flex size-4">
            <span
              className={`flex transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0 [@media(hover:none)]:opacity-0 ${item.collapsed ? "opacity-0" : ""}`}
            >
              <ProviderGlyph thread={thread} provider={provider} quiet={quiet} />
            </span>
            <button
              type="button"
              aria-label={`${item.collapsed ? "Expand" : "Collapse"} ${thread.displayTitle}`}
              aria-expanded={!item.collapsed}
              className={`absolute inset-0 z-10 flex items-center justify-center rounded text-muted-foreground transition-opacity hover:text-foreground group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100 ${item.collapsed ? "" : "opacity-0"} ${FOCUS_RING}`}
              onClick={() => onToggle(item.id)}
            >
              <Icon
                name={item.collapsed ? "ChevronRight" : "ChevronDown"}
                className="size-3.5"
                aria-hidden
              />
            </button>
          </span>
        ) : (
          <ProviderGlyph thread={thread} provider={provider} quiet={quiet} />
        )}
        <a
          {...splitProps}
          href={thread.href}
          data-sidebar-thread-shortcut-target=""
          data-sidebar-thread-id={thread.id}
          aria-current={selected ? "page" : undefined}
          aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
          onPointerDownCapture={() => cancelPrPanelRequest()}
          onClick={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return;
            }
            event.preventDefault();
            cancelPrPanelRequest();
            actions.open(thread.id);
            onNavigate();
          }}
          className={`col-start-2 row-start-1 truncate text-[13px] after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring ${quiet ? "text-muted-foreground" : "text-foreground"} ${thread.isUnread ? "font-semibold" : ""}`}
        >
          {thread.displayTitle}
        </a>
        <span className="relative z-10 col-start-3 row-start-1 flex items-center justify-end gap-1.5">
          {shortcut ? (
            <kbd className="rounded border border-border px-1 font-sans text-[10px] leading-4 text-muted-foreground">
              {shortcut.label}
            </kbd>
          ) : null}
          <span className="relative flex h-5 min-w-7 items-center justify-end">
            <StateOrTime
              thread={thread}
              hasDraft={hasDraft}
              rowStatus={rowStatus}
              now={now}
              wakeAt={wakeAt}
            />
            <span className="absolute -right-1 top-1/2 -translate-y-1/2 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-[[aria-expanded=true]]:opacity-100 [@media(hover:none)]:opacity-100">
              <ActionMenu
                label={`Actions for ${thread.displayTitle}`}
                items={[
                  ...snoozeMenuItems(thread, wakeAt, snoozes),
                  ...threadMenuItems(
                    thread,
                    actions,
                    sdk,
                    sections,
                    pinned,
                    splitAvailable,
                    onNavigate,
                    requestName,
                  ),
                ]}
              />
            </span>
          </span>
        </span>
        <RowDetail thread={thread} rowStatus={rowStatus} />
        <span className="relative z-10 col-start-3 row-start-2 flex justify-end">
          <PrBadgeView
            pullRequest={pullRequest}
            onActivate={() =>
              requestPrPanel(thread.id, () => {
                actions.open(thread.id);
                onNavigate();
              })
            }
          />
        </span>
      </div>
    </div>
  );
};

const TABS = [
  { empty: "Nothing needs you.", label: "Needs attention", value: "attention" },
  { empty: "Nothing in flight.", label: "In flight", value: "inflight" },
  { empty: "No threads", label: "All", value: "all" },
] as const satisfies readonly { value: Tab; label: string; empty: string }[];
const ACTIVE_ONLY: readonly Lifecycle[] = ["active"];
const LIFECYCLES: [readonly Lifecycle[], string][] = [
  [["active"], "Active"],
  [["archived"], "Archived"],
  [["active", "archived"], "Both"],
];

const BY_DATE: [ListOptions["direction"], string][] = [
  ["desc", "Newest first"],
  ["asc", "Oldest first"],
];
const DIRECTIONS: Record<SortField, [ListOptions["direction"], string][]> = {
  created: BY_DATE,
  title: [
    ["asc", "A to Z"],
    ["desc", "Z to A"],
  ],
  updated: BY_DATE,
};

const listOptionItems = function listOptionItems(
  prefs: ListOptions,
  update: (change: Partial<ListOptions>) => void,
  reset: () => void,
): MenuItem[] {
  const radio = <K extends "mode" | "sort" | "direction">(
    section: string,
    key: K,
    choices: [ListOptions[K], string][],
  ) =>
    choices.map(([value, label]): MenuItem => ({
      checked: prefs[key] === value,
      label,
      run: () => update({ [key]: value }),
      section,
    }));
  const lifecycles =
    prefs.tab === "all"
      ? LIFECYCLES.map(([value, label]): MenuItem => ({
          checked: prefs.lifecycles.join(",") === value.join(","),
          label,
          run: () => update({ lifecycles: value }),
          section: "Show",
        }))
      : [];
  return [
    ...lifecycles,
    ...radio("Group by", "mode", [
      ["project", "Project"],
      ["machine", "Machine"],
      ["section", "Section"],
    ]),
    ...radio("Sort by", "sort", [
      ["updated", "Last updated"],
      ["created", "Created"],
      ["title", "Title"],
    ]),
    ...radio("Order", "direction", DIRECTIONS[prefs.sort]),
    { label: "Reset list preferences", run: reset },
  ];
};

const TabBar = ({
  tab,
  panelId,
  onSelect,
}: {
  tab: Tab;
  panelId: string;
  onSelect: (tab: Tab) => void;
}) => {
  const ids = useId();
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex(({ value }) => value === tab);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, End: TABS.length - 1, Home: 0 }[
      event.key
    ];
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    const target = TABS[(next + TABS.length) % TABS.length];
    if (!target) {
      return;
    }
    onSelect(target.value);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${target.value}"]`)?.focus();
  };
  return (
    <div
      role="tablist"
      tabIndex={-1}
      aria-label="Threads"
      onKeyDown={move}
      className="flex h-7 min-w-0 flex-1 items-center rounded-md bg-sidebar-accent/60 p-0.5"
    >
      {TABS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          role="tab"
          id={`${ids}-${value}`}
          data-tab={value}
          aria-selected={tab === value}
          aria-controls={panelId}
          tabIndex={tab === value ? 0 : -1}
          onClick={() => onSelect(value)}
          className={`relative flex h-6 min-w-0 flex-1 items-center justify-center rounded-[5px] px-2 text-xs font-medium transition-colors ${FOCUS_RING} ${
            tab === value
              ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08)]"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <span className="truncate">{label}</span>
        </button>
      ))}
    </div>
  );
};

const GroupHeader = ({
  item,
  onToggle,
  onNewThread,
  menu,
}: {
  item: Extract<ListItem, { kind: "group" }>;
  onToggle: () => void;
  onNewThread: (() => void) | null;
  menu: MenuItem[];
}) => {
  const countId = useId();
  const urgent = item.scope.kind === "attention";
  const badge =
    item.scope.kind === "project" ? projectBadge(item.scope.projectId, item.label) : null;
  return (
    <div className="flex items-end" style={{ height: HEIGHTS.group }}>
      <span id={countId} hidden>
        {item.count} threads
      </span>
      <div className="group/header relative flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 hover:bg-sidebar-accent/60">
        <button
          type="button"
          aria-expanded={!item.collapsed}
          aria-label={`${item.collapsed ? "Expand" : "Collapse"} ${item.label}`}
          aria-describedby={countId}
          className={`absolute inset-0 rounded-md ${FOCUS_RING}`}
          onClick={onToggle}
        />
        {badge ? (
          <span
            aria-hidden
            data-project-badge=""
            className="pointer-events-none flex size-5 shrink-0 items-center justify-center rounded-md border border-black/15 text-[11px] font-semibold shadow-sm"
            style={{ backgroundColor: badge.background, color: badge.foreground }}
          >
            {badge.letter}
          </span>
        ) : null}
        <span
          className={`pointer-events-none min-w-0 flex-1 truncate text-[13px] font-semibold ${urgent ? "text-destructive" : "text-foreground/90"}`}
        >
          {item.label}
        </span>
        {urgent ? (
          <span className="pointer-events-none shrink-0 rounded-full bg-destructive/10 px-1.5 text-[11px] font-medium leading-4 tabular-nums text-destructive">
            {item.count}
          </span>
        ) : null}
        {onNewThread ? (
          <button
            type="button"
            aria-label={`New thread in ${item.label}`}
            title={`New thread in ${item.label}`}
            className={`${TOOL_BUTTON} relative z-10 opacity-0 transition-opacity group-focus-within/header:opacity-100 group-hover/header:opacity-100`}
            onClick={onNewThread}
          >
            <Icon name="Plus" className="size-3.5" aria-hidden />
          </button>
        ) : null}
        {menu.length > 0 ? (
          <span className="relative z-10 opacity-0 transition-opacity group-focus-within/header:opacity-100 group-hover/header:opacity-100 has-[[aria-expanded=true]]:opacity-100">
            <ActionMenu label={`More for ${item.label}`} items={menu} />
          </span>
        ) : null}
        <Icon
          name="ChevronDown"
          aria-hidden
          className={`pointer-events-none size-3 shrink-0 text-muted-foreground transition-transform ${item.collapsed ? "-rotate-90" : ""}`}
        />
      </div>
    </div>
  );
};

const samePlacements = function samePlacements(
  previous: ReadonlyMap<string, TreePlacement>,
  current: ReadonlyMap<string, TreePlacement>,
) {
  if (previous === current) {
    return true;
  }
  if (previous.size !== current.size) {
    return false;
  }
  for (const [id, placement] of current) {
    const prior = previous.get(id);
    if (prior?.rootId !== placement.rootId || prior.tab !== placement.tab) {
      return false;
    }
  }
  return true;
};

const useThreadListWindow = function useThreadListWindow(items: readonly ListItem[]) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  useEffect(() => {
    const node = scroller.current;
    if (!node) {
      return;
    }
    const measure = () => setViewportHeight(node.clientHeight || 600);
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const offsets = useMemo(() => {
    const tops = [0];
    let top = 0;
    for (const item of items) {
      top += HEIGHTS[item.kind];
      tops.push(top);
    }
    return tops;
  }, [items]);
  const indexAt = (y: number) => {
    let low = 0;
    let high = items.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if ((offsets[mid + 1] ?? Infinity) <= y) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return Math.min(low, Math.max(0, items.length - 1));
  };
  const start = Math.max(0, indexAt(scrollTop) - OVERSCAN);
  const end = Math.min(items.length, indexAt(scrollTop + viewportHeight) + 1 + OVERSCAN);
  const windowItems = items.slice(start, end);
  return { end, offsets, scroller, setScrollTop, start, windowItems };
};

const ThreadListNotices = ({
  status,
  archiveLoading,
  archiveError,
  empty,
  emptyCopy,
}: {
  status: string;
  archiveLoading: boolean;
  archiveError: boolean;
  empty: boolean;
  emptyCopy: string;
}) => (
  <>
    {status === "loading" ? <output className="block">Loading threads…</output> : null}
    {status === "error" ? <p role="alert">Threads are unavailable.</p> : null}
    {archiveLoading ? (
      <output className="block p-2 text-muted-foreground">Loading archived threads…</output>
    ) : null}
    {archiveError ? (
      <p role="alert" className="p-2 text-destructive">
        Archived threads are unavailable.
      </p>
    ) : null}
    {status === "ready" && !archiveLoading && !archiveError && empty ? (
      <p className="p-2 text-muted-foreground">{emptyCopy}</p>
    ) : null}
  </>
);

const ArchivePagination = ({
  archived,
  showArchive,
  status,
  archiveError,
}: {
  archived: ReturnType<typeof experimental_useSidebarThreads>["experimental_archived"];
  showArchive: boolean;
  status: string;
  archiveError: boolean;
}) => {
  if (
    !showArchive ||
    !archived ||
    (!archiveError && (status !== "ready" || !archived.hasNextPage))
  ) {
    return null;
  }
  let label = archived.isFetchingNextPage ? "Loading more…" : "Show more";
  if (archived.isFetchNextPageError || archiveError) {
    label = "Retry archive";
  }
  return (
    <button
      type="button"
      disabled={archived.isFetchingNextPage}
      className="mt-2 w-full rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50"
      onClick={() => {
        void archived.fetchNextPage().catch(() => {
          // Archive pagination errors surface via archived.isFetchNextPageError.
        });
      }}
    >
      {label}
    </button>
  );
};

const useHeldTree = function useHeldTree(
  placements: ReadonlyMap<string, TreePlacement>,
  activeThreadId: PluginThreadListProps["activeThreadId"],
) {
  const [previous, setPrevious] = useState<{
    placements: ReadonlyMap<string, TreePlacement>;
    heldTree: TreePlacement | undefined;
  }>({ heldTree: undefined, placements: new Map() });
  const selected = activeThreadId ? placements.get(activeThreadId) : undefined;
  const priorPlacement = activeThreadId ? previous.placements.get(activeThreadId) : undefined;
  let heldTree = selected;
  if (selected && previous.heldTree?.rootId === selected.rootId) {
    ({ heldTree } = previous);
  } else if (selected && priorPlacement?.rootId === selected.rootId) {
    heldTree = priorPlacement;
  }
  if (!samePlacements(previous.placements, placements) || previous.heldTree !== heldTree) {
    setPrevious({ heldTree, placements });
  }
  return heldTree;
};

const ThreadList = (props: PluginThreadListProps & { snoozeClient: SnoozeClient }) => {
  const [prefs, setPrefs] = useState(readPreferences);
  const [nameRequest, setNameRequest] = useState<NameRequest | null>(null);
  const lifecycles = prefs.tab === "all" ? prefs.lifecycles : ACTIVE_ONLY;
  const {
    status,
    threads,
    projects,
    sections,
    experimental_archived: archived,
  } = experimental_useSidebarThreads({ experimental_lifecycles: lifecycles });
  // Display lifecycle filters must not change selection eligibility or tree identity.
  const { threads: activeThreads } = experimental_useSidebarThreads({
    experimental_lifecycles: ACTIVE_ONLY,
  });
  const actions = useThreadListNavigation();
  const sdk = useSdk();
  const now = useNow();
  const { providers } = experimental_useProviders();
  const insight = useSummaries();
  const pullRequests = useMemo(
    () =>
      new Map(
        Object.entries(insight.summaries).map(
          ([id, value]) => [id, readSummary(value, now)] as const,
        ),
      ),
    [insight.summaries, now],
  );
  const providerById = useMemo(
    () => new Map<string, Provider>(providers.map((provider) => [provider.id, provider])),
    [providers],
  );
  const pinned = useMemo(() => {
    const forest = buildForest(threads);
    return threads
      .filter((row) => row.isPinned && !row.isHidden && !row.isArchived && !forest.parentOf(row))
      .toSorted((a, b) => {
        if (a.pinSortKey === b.pinSortKey) {
          return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        }
        if (a.pinSortKey === null) {
          return 1;
        }
        if (b.pinSortKey === null) {
          return -1;
        }
        return a.pinSortKey.localeCompare(b.pinSortKey);
      });
  }, [threads]);
  const snoozes = useSnoozeControls(props.snoozeClient);
  const rowStatuses = useSidebarThreadRowStatuses();
  const placements = useMemo(
    () => naturalTreePlacements(activeThreads, pullRequests, snoozes.snoozed, rowStatuses),
    [activeThreads, pullRequests, snoozes.snoozed, rowStatuses],
  );
  const heldTree = useHeldTree(placements, props.activeThreadId);
  const items = useMemo(
    () =>
      visibleItems(
        threads,
        projects,
        sections,
        prefs,
        pullRequests,
        snoozes.snoozed,
        heldTree,
        rowStatuses,
      ),
    [threads, projects, sections, prefs, pullRequests, snoozes.snoozed, heldTree, rowStatuses],
  );
  const { scroller, setScrollTop, offsets, start, end, windowItems } = useThreadListWindow(items);
  const tabCopy = TABS.find(({ value }) => value === prefs.tab) ?? TABS[0];
  useEffect(() => savePreferences(prefs), [prefs]);
  const update = (change: Partial<ListOptions>) =>
    setPrefs((current) => ({ ...current, ...change }));
  const toggle = (
    field: keyof Pick<ListOptions, "collapsedGroups" | "collapsedThreads">,
    id: string,
  ) => {
    setPrefs((current) => ({
      ...current,
      [field]: current[field].includes(id)
        ? current[field].filter((entry) => entry !== id)
        : [...current[field], id],
    }));
  };
  const newThreadAction = (group: Extract<ListItem, { kind: "group" }>) => {
    const scope = newThreadScope(group);
    return scope
      ? () => {
          actions.openNewThread({ ...scope, focusPrompt: true });
          props.onNavigate();
        }
      : null;
  };
  const panelId = useId();
  const showArchive = lifecycles.includes("archived");
  const archiveLoading = showArchive && archived?.status === "loading";
  const archiveError = showArchive && archived?.status === "error";
  return (
    <div className="flex h-full min-h-0 flex-col p-2 text-sm text-foreground">
      <div className="mb-1 flex h-8 shrink-0 items-center gap-1">
        <TabBar tab={prefs.tab} panelId={panelId} onSelect={(tab) => update({ tab })} />
        {prefs.mode === "section" ? (
          <button
            type="button"
            aria-label="Create section"
            title="Create section"
            className={TOOL_BUTTON}
            onClick={() => {
              setNameRequest({
                action: "Create",
                failure: "Could not create section.",
                initialName: "",
                save: (name) => sdk.threadSections.create({ name }),
                title: "Create section",
              });
            }}
          >
            <Icon name="FolderPlus" className="size-3.5" aria-hidden />
          </button>
        ) : null}
        <ActionMenu
          label="List options"
          items={listOptionItems(prefs, update, () => setPrefs(DEFAULT_PREFERENCES))}
          icon={<Icon name="SlidersHorizontal" className="size-3.5" aria-hidden />}
        />
      </div>
      {insight.loaded && !insight.insightAvailable ? (
        <p role="note" className="mb-1 px-2 text-[11px] text-muted-foreground">
          PR status needs the GitHub Insight plugin.
        </p>
      ) : null}
      <div
        ref={scroller}
        id={panelId}
        role="tabpanel"
        aria-label={tabCopy.label}
        data-testid="thread-scroll"
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <ThreadListNotices
          status={status}
          archiveLoading={archiveLoading}
          archiveError={archiveError}
          empty={items.length === 0}
          emptyCopy={tabCopy.empty}
        />
        {status === "ready" ? (
          <>
            <div aria-hidden="true" style={{ height: offsets[start] }} />
            {windowItems.map((item) =>
              item.kind === "group" ? (
                <GroupHeader
                  key={item.id}
                  item={item}
                  onToggle={() => toggle("collapsedGroups", item.id)}
                  onNewThread={newThreadAction(item)}
                  menu={groupMenuItems(item, sdk, setNameRequest)}
                />
              ) : (
                <ThreadRow
                  key={item.id}
                  item={item}
                  provider={
                    providerById.get(item.thread.providerId) ?? { id: item.thread.providerId }
                  }
                  activeThreadId={props.activeThreadId}
                  now={now}
                  onToggle={(id) => toggle("collapsedThreads", id)}
                  onNavigate={props.onNavigate}
                  sdk={sdk}
                  sections={sections}
                  pinned={pinned}
                  pullRequest={pullRequests.get(item.thread.id) ?? null}
                  wakeAt={snoozes.snoozed.get(item.thread.id)}
                  snoozes={snoozes}
                  requestName={setNameRequest}
                />
              ),
            )}
            <div
              aria-hidden="true"
              style={{ height: (offsets[items.length] ?? 0) - (offsets[end] ?? 0) }}
            />
          </>
        ) : null}
        <ArchivePagination
          archived={archived}
          showArchive={showArchive}
          status={status}
          archiveError={archiveError}
        />
      </div>
      {nameRequest ? (
        <NameDialog request={nameRequest} onDismiss={() => setNameRequest(null)} />
      ) : null}
    </div>
  );
};

export default definePluginApp((app) => {
  const snoozeClient = createSnoozeClient();
  for (const command of snoozeCommands(snoozeClient)) {
    app.commands.register(command);
  }
  app.slots.experimental_providerIcon({
    icon: AntigravityIcon,
    providerId: ANTIGRAVITY_PROVIDER_ID,
    providerKind: "agent",
  });
  app.slots.experimental_appOverlay({
    component: () => <SnoozeOwner client={snoozeClient} />,
    id: "snooze-state",
  });
  app.slots.experimental_threadList({
    component: (props) => <ThreadList {...props} snoozeClient={snoozeClient} />,
    description: "Threads and the status of their branch pull requests.",
    id: "pr-status",
    title: "Threads with PRs",
  });
});
