import { Markdown } from "@get-bb/plugin-sdk/app";
import { Component, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { ViewRow, ViewState } from "../subagents-contract.js";

const elapsed = function elapsed(row: ViewRow) {
  const terminal = !["queued", "running", "unknown", "detached"].includes(row.state);
  const duration =
    row.durationMs ??
    (row.startedAt !== undefined && (!terminal || row.endedAt !== undefined)
      ? Math.max(0, (row.endedAt ?? row.observedAt) - row.startedAt)
      : undefined);
  if (duration === undefined) {
    return "Duration unavailable";
  }
  return `${terminal ? "Total" : "Elapsed"} ${Math.floor(duration / 1000)}s${terminal ? "" : " at observation"}`;
};
const modelLabel = function modelLabel(row: ViewRow) {
  const model = row.capture?.resolvedModel;
  return model ? `Captured model: ${model.model} · ${model.provider}` : "Model unavailable";
};
type OverviewEntry = Readonly<{ row: ViewRow; depth: number; rawPosition: number }>;
const hasCapturedWorkflowDetail = function hasCapturedWorkflowDetail(
  capture: ViewRow["capture"],
): boolean {
  if (!capture) {
    return false;
  }
  const { truncated } = capture;
  return Boolean(
    capture.task?.trim() ||
    capture.finalOutput?.trim() ||
    capture.messages?.length ||
    capture.resolvedModel ||
    capture.status !== "captured" ||
    capture.reason?.trim() ||
    truncated?.task ||
    truncated?.finalOutput ||
    (truncated && truncated.messages > 0),
  );
};

const canFlattenWorkflow = function canFlattenWorkflow(row: ViewRow, hasTraversableChild: boolean) {
  return (
    row.kind === "workflow" &&
    row.state === "complete" &&
    !row.incomplete &&
    hasTraversableChild &&
    !hasCapturedWorkflowDetail(row.capture)
  );
};
const projectRows = function projectRows(rows: readonly ViewRow[]) {
  const ordered: ViewRow[] = [];
  const overviewEntries: OverviewEntry[] = [];
  const seen = new Set<string>();
  const visit = function visit(row: ViewRow, depth: number) {
    if (seen.has(row.id)) {
      return;
    }
    seen.add(row.id);
    const rawPosition = ordered.length;
    ordered.push(row);
    const children = rows.filter((child) => child.parentId === row.id);
    const hidden = canFlattenWorkflow(
      row,
      children.some((child) => !seen.has(child.id)),
    );
    if (!hidden) {
      overviewEntries.push({ depth: Math.min(depth, 4), rawPosition, row });
    }
    for (const child of children) {
      visit(child, depth + (hidden ? 0 : 1));
    }
  };
  for (const row of rows.filter((r) => !r.parentId || !rows.some((p) => p.id === r.parentId))) {
    visit(row, 0);
  }
  for (const row of rows) {
    visit(row, 0);
  }
  return { ordered, overviewEntries };
};
const rowPresentation = function rowPresentation(row: ViewRow, orderedPosition: number) {
  const kindContext = `${row.source === "background" ? "Background" : "Foreground"} ${row.kind}`;
  return {
    childLabel: row.index === undefined ? undefined : `Child ${row.index + 1}`,
    entryLabel: `Entry ${orderedPosition + 1}`,
    label: row.label.trim() ? row.label : "Label unavailable",
    purpose:
      row.capture?.task?.trim().replaceAll(/\s+/gu, " ") || `${kindContext} · task unavailable`,
  };
};

type Tab = { kind: "agents" } | { kind: "row"; id: string };
type Navigation = { kind: "default" | "overview" | "invalid" } | { kind: "root"; id: string };
type External =
  | { kind: "settled"; consumed: Navigation }
  | { kind: "waiting"; consumed: { kind: "root"; id: string } };
interface Tabs {
  opened: readonly string[];
  active: Tab;
  external: External;
}
type TabEvent =
  | { kind: "observe"; navigation: Navigation; rows: ReadonlyMap<string, ViewRow> }
  | { kind: "open"; id: string }
  | { kind: "activate"; tab: Tab }
  | { kind: "close"; id: string }
  | { kind: "cancel-wait" };
const agentsTab: Tab = { kind: "agents" };
const sameTab = function sameTab(left: Tab, right: Tab) {
  return (
    left.kind === right.kind &&
    (left.kind !== "row" || (right.kind === "row" && left.id === right.id))
  );
};
const sameNavigation = function sameNavigation(left: Navigation, right: Navigation) {
  return (
    left.kind === right.kind &&
    (left.kind !== "root" || (right.kind === "root" && left.id === right.id))
  );
};
const tabKey = function tabKey(tab: Tab) {
  return tab.kind === "agents"
    ? "agents"
    : `row-${Array.from(tab.id, (char) => (char.codePointAt(0) ?? 0).toString(16)).join("-")}`;
};
const transition = function transition(tabs: Tabs, event: TabEvent): Tabs {
  if (event.kind === "observe") {
    const changed = !sameNavigation(tabs.external.consumed, event.navigation);
    if (!changed && tabs.external.kind !== "waiting") {
      return tabs;
    }
    const { navigation } = event;
    if (navigation.kind !== "root") {
      return { ...tabs, active: agentsTab, external: { consumed: navigation, kind: "settled" } };
    }
    const row = event.rows.get(navigation.id);
    if (row?.source === "background" && !row.parentId) {
      return {
        active: { id: row.id, kind: "row" },
        external: { consumed: navigation, kind: "settled" },
        opened: tabs.opened.includes(row.id) ? tabs.opened : [...tabs.opened, row.id],
      };
    }
    return changed
      ? { ...tabs, active: agentsTab, external: { consumed: navigation, kind: "waiting" } }
      : tabs;
  }
  const external: External = { consumed: tabs.external.consumed, kind: "settled" };
  if (event.kind === "cancel-wait") {
    return tabs.external.kind === "waiting" ? { ...tabs, external } : tabs;
  }
  if (event.kind === "open") {
    return {
      active: { id: event.id, kind: "row" },
      external,
      opened: tabs.opened.includes(event.id) ? tabs.opened : [...tabs.opened, event.id],
    };
  }
  if (event.kind === "activate") {
    return { ...tabs, active: event.tab, external };
  }
  const index = tabs.opened.indexOf(event.id);
  if (index === -1) {
    return tabs;
  }
  const previousTabId = tabs.opened[index - 1];
  let { active } = tabs;
  if (tabs.active.kind === "row" && tabs.active.id === event.id) {
    active = previousTabId === undefined ? agentsTab : { id: previousTabId, kind: "row" };
  }
  return { active, external, opened: tabs.opened.filter((id) => id !== event.id) };
};

interface SnapshotProps<Value, Snapshot> {
  children: ReactNode;
  value: Value;
  capture: (previous: Value) => Snapshot;
  committed: (previous: Value, snapshot?: Snapshot) => void;
}

class CommitSnapshot<Value, Snapshot> extends Component<
  SnapshotProps<Value, Snapshot>,
  unknown,
  Snapshot
> {
  override getSnapshotBeforeUpdate(previous: SnapshotProps<Value, Snapshot>): Snapshot {
    return this.props.capture(previous.value);
  }

  override componentDidUpdate(
    previous: SnapshotProps<Value, Snapshot>,
    _previousState: unknown,
    snapshot?: Snapshot,
  ) {
    this.props.committed(previous.value, snapshot);
  }

  override render() {
    return this.props.children;
  }
}

type ReadingSnapshot = { anchor: Element; top: number } | null;

const ConversationReader = ({ children, active }: { children: ReactNode; active: boolean }) => {
  const reader = useRef<HTMLElement>(null);
  const savedScroll = useRef(0);

  const capture = function capture(wasActive: boolean): ReadingSnapshot {
    const element = reader.current;
    if (!wasActive || !element) {
      return null;
    }
    if (!active) {
      savedScroll.current = element.scrollTop;
      return null;
    }
    const focused = element.ownerDocument.activeElement;
    const rect = element.getBoundingClientRect();
    const top = Math.max(0, rect.top);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    const focusedRect =
      focused !== element && focused && element.contains(focused)
        ? focused.getBoundingClientRect()
        : null;
    const focusedChild =
      focusedRect && focusedRect.top >= top && focusedRect.top < bottom ? focused : null;
    if (!element.scrollTop && !focusedChild) {
      return null;
    }
    const anchor =
      focusedChild ??
      (bottom > top
        ? element.ownerDocument.elementFromPoint?.(rect.left + rect.width / 2, (top + bottom) / 2)
        : null);
    if (!anchor || anchor === element || !element.contains(anchor)) {
      return null;
    }
    return { anchor, top: anchor.getBoundingClientRect().top };
  };

  const commit = function commit(wasActive: boolean, snapshot?: ReadingSnapshot) {
    const element = reader.current;
    if (!element) {
      return;
    }
    if (!wasActive && active) {
      element.scrollTop = savedScroll.current;
      return;
    }
    if (!active || !snapshot?.anchor.isConnected) {
      return;
    }
    // Use the actual anchor delta so native scroll anchoring/clamping is not applied twice.
    const shift = snapshot.anchor.getBoundingClientRect().top - snapshot.top;
    if (shift) {
      element.scrollTop += shift;
    }
  };

  const readingTabIndex = active ? 0 : -1;
  return (
    <CommitSnapshot value={active} capture={capture} committed={commit}>
      <section
        ref={reader}
        className="pi-subagents-transcript"
        aria-label="Captured conversation"
        tabIndex={readingTabIndex}
      >
        {children}
      </section>
    </CommitSnapshot>
  );
};

const CaptureTimes = ({
  capture,
  observedAt,
}: {
  capture: ViewRow["capture"];
  observedAt: number;
}) => (
  <>
    <p>Observed {new Date(observedAt).toISOString()}</p>
    <p>{capture ? `Captured ${new Date(capture.capturedAt).toISOString()}` : "Not captured"}</p>
    {capture?.resolvedModel && (
      <p>Model captured {new Date(capture.resolvedModel.capturedAt).toISOString()}</p>
    )}
    {capture?.attemptedAt !== undefined && (
      <p>Last capture attempt {new Date(capture.attemptedAt).toISOString()}</p>
    )}
  </>
);

const CaptureDetails = ({ row }: { row: ViewRow }) => {
  const { capture } = row;
  const transcript = capture?.messages;
  const limits = capture?.truncated;
  const omittedMessages = limits?.messages ?? 0;
  return (
    <details className="pi-subagents-capture">
      <summary>Capture details</summary>
      <p>
        Run {row.runId}
        {row.index === undefined ? "" : ` · child index ${row.index}`} · {row.source} · {row.kind}
      </p>
      <p>{modelLabel(row)}</p>
      {capture?.task === undefined && <p>Task attribution not captured.</p>}
      {!transcript?.length && (
        <p>
          {omittedMessages
            ? "Recent transcript omitted by the capture budget."
            : "Recent transcript not captured."}
        </p>
      )}
      <CaptureTimes capture={capture} observedAt={row.observedAt} />
      {limits?.task && <p>Task text was truncated.</p>}
      {!!omittedMessages && <p>{omittedMessages} transcript entries omitted.</p>}
      {transcript?.some((message) => message.textTruncated) && (
        <p>Transcript text was truncated.</p>
      )}
      {limits?.finalOutput && <p>Final output was truncated.</p>}
    </details>
  );
};

const renderCapturedMessages = function renderCapturedMessages(
  messages: NonNullable<ViewRow["capture"]>["messages"],
) {
  const occurrences = new Map<string, number>();
  return messages?.map((message) => {
    // Identity follows content, not its position in a changing bounded tail.
    const identity = JSON.stringify(message);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    const key = `${identity}:${occurrence}`;
    return message.kind === "text" && message.role !== "toolResult" ? (
      <section key={key} className="pi-subagents-message" aria-label={`${message.role} message`}>
        <div className="pi-subagents-heading">
          <h4>{message.role}</h4>
        </div>
        <Markdown className="pi-subagents-prose" content={message.text} />
      </section>
    ) : (
      <details key={key} className="pi-subagents-tool">
        <summary>
          {message.name || (message.kind === "toolCall" ? "Tool call" : "Tool result")}
          <span className="pi-subagents-muted">
            {message.kind === "toolCall" ? "Call" : "Result"} · {message.role}
          </span>
          {message.isError && <span className="pi-subagents-tool-error">Error</span>}
        </summary>
        <pre>{message.text}</pre>
        {message.textTruncated && <p className="pi-subagents-muted">Tool text was truncated.</p>}
      </details>
    );
  });
};

const ConversationIdentity = ({
  row,
  presentation,
  onShowOutput,
}: {
  row: ViewRow;
  presentation: ReturnType<typeof rowPresentation>;
  onShowOutput: () => void;
}) => (
  <header className="pi-subagents-identity">
    <div className="pi-subagents-heading pi-subagents-conversation-heading">
      <h3 className="pi-subagents-label">{presentation.label}</h3>
      <button type="button" disabled={!row.capture?.finalOutput} onClick={onShowOutput}>
        Final output
      </button>
    </div>
    <div className="pi-subagents-metadata">
      <span className="pi-subagents-reference">{presentation.entryLabel}</span>
      {presentation.childLabel && <span>{presentation.childLabel}</span>}
      <span
        className="pi-subagents-state"
        data-state={row.state}
        aria-label={`Execution state: ${row.state}`}
      >
        {row.state}
      </span>
      <span>{elapsed(row)}</span>
    </div>
    <p
      className="pi-subagents-activity"
      title="Activity is a reported observation. It does not confirm waiting or completion."
    >
      {row.activity || "Activity unavailable"}
    </p>
    <p className="pi-subagents-muted">Captured observation, not a live feed.</p>
  </header>
);

const CapturedTask = ({ capture }: { capture: ViewRow["capture"] }) => (
  <>
    {capture?.status !== "captured" && (
      <output className="block pi-subagents-notice">
        Capture {capture?.status ?? "not-captured"}:{" "}
        {capture?.reason ?? "No supported inspection reply has been captured."}
      </output>
    )}
    {capture?.task !== undefined && (
      <details className="pi-subagents-task" aria-label="Captured task">
        <summary>Task</summary>
        <Markdown className="pi-subagents-prose" content={capture.task} />
      </details>
    )}
  </>
);

const CapturedConversation = ({
  row,
  presentation,
  active,
}: {
  row: ViewRow;
  presentation: ReturnType<typeof rowPresentation>;
  active: boolean;
}) => {
  const output = useRef<HTMLElement>(null);
  const { capture } = row;
  const [conversationOpen, setConversationOpen] = useState(() => !capture?.finalOutput?.trim());
  return (
    <article aria-label="Child detail" className="pi-subagents-detail">
      <ConversationIdentity
        row={row}
        presentation={presentation}
        onShowOutput={() => {
          output.current?.scrollIntoView({ behavior: "instant", block: "start" });
          output.current?.focus({ preventScroll: true });
        }}
      />
      <ConversationReader active={active}>
        {row.incomplete && (
          <p className="pi-subagents-notice">
            Coverage is incomplete; missing data does not prove completion.
          </p>
        )}
        <CapturedTask capture={capture} />
        <details
          className="pi-subagents-conversation"
          open={conversationOpen}
          onToggle={(event) => setConversationOpen(event.currentTarget.open)}
        >
          <summary>
            Conversation{" "}
            <span className="pi-subagents-muted">{capture?.messages?.length ?? 0} entries</span>
          </summary>
          {renderCapturedMessages(capture?.messages)}
        </details>
        <section
          ref={output}
          tabIndex={-1}
          className="pi-subagents-output"
          aria-label="Final output"
        >
          <h4>Final output</h4>
          {capture?.finalOutput === undefined ? (
            <p>Final output not captured. This does not change the known execution outcome.</p>
          ) : (
            <Markdown className="pi-subagents-prose" content={capture.finalOutput} />
          )}
        </section>
        <CaptureDetails row={row} />
      </ConversationReader>
    </article>
  );
};

const describeTab = function describeTab(
  tab: Tab,
  row: ViewRow | undefined,
  ordered: readonly ViewRow[],
  opened: readonly string[],
) {
  if (tab.kind === "agents") {
    return { label: "Agents", position: -1, reference: undefined };
  }
  if (!row) {
    return {
      label: "Unavailable agent",
      position: -1,
      reference: `View ${opened.indexOf(tab.id) + 1}`,
    };
  }
  const position = ordered.findIndex((item) => item.id === row.id);
  const { label, entryLabel: reference } = rowPresentation(row, position);
  return { label, position, reference };
};

const tabTitle = function tabTitle(
  accessibleLabel: string,
  label: string,
  reference: string | undefined,
  row: ViewRow | undefined,
  overviewCount: number | undefined,
): string {
  if (overviewCount !== undefined) {
    return `Agents · ${overviewCount} observed entries in available history`;
  }
  return row ? `${label} · ${reference} · ${row.state}` : accessibleLabel;
};

type FocusSnapshot = { kind: "tab" } | { kind: "overview"; node: Element; index: number } | null;

const ObservationNotices = ({
  loading,
  state,
  target,
  targetAvailable,
  error,
  warning,
}: {
  loading: boolean;
  state: ViewState | undefined;
  target: string | null | undefined;
  targetAvailable: boolean;
  error: string | undefined;
  warning: string | undefined;
}) => (
  <>
    {loading && !state && <output className="block">Loading captured subagents...</output>}
    {target === null && (
      <p role="alert">Requested subagent target is invalid. Select another captured run.</p>
    )}
    {target && !loading && !targetAvailable && (
      <p role="alert">Requested background detail is unavailable. Select another captured run.</p>
    )}
    {error && <p role="alert">{error} Previously captured detail stays visible.</p>}
    {warning && <output className="block pi-subagents-history-warning">{warning}</output>}
    {!(loading && !state) && state?.availability !== "available" && (
      <output className="block">
        {state?.reason || "Subagent observation is not available for this thread."}
      </output>
    )}
    {state && state.omitted > 0 && (
      <output className="block">{state.omitted} entries omitted by the capture budget.</output>
    )}
  </>
);

export const SubagentsView = ({
  state,
  loading = false,
  error,
  warning,
  target,
  overview = false,
}: {
  state?: ViewState;
  loading?: boolean;
  error?: string;
  warning?: string;
  target?: string | null;
  overview?: boolean;
}) => {
  const { ordered, overviewEntries } = useMemo(() => projectRows(state?.rows ?? []), [state]);
  const rows = useMemo(() => new Map(ordered.map((row) => [row.id, row])), [ordered]);
  let navigation: Navigation;
  if (target === null) {
    navigation = { kind: "invalid" };
  } else if (target === undefined) {
    navigation = { kind: overview ? "overview" : "default" };
  } else {
    navigation = { id: target, kind: "root" };
  }
  const [storedTabs, setStoredTabs] = useState<Tabs>({
    active: agentsTab,
    external: { consumed: { kind: "default" }, kind: "settled" },
    opened: [],
  });
  const tabs = transition(storedTabs, { kind: "observe", navigation, rows });
  if (tabs !== storedTabs) {
    setStoredTabs(tabs);
  }
  const root = useRef<HTMLElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusRequested = useRef(false);
  const lastRevealed = useRef<Tab>(agentsTab);
  const prefix = useId();
  const tabId = (tab: Tab) => `${prefix}-tab-${tabKey(tab)}`;
  const panelId = (tab: Tab) => `${prefix}-panel-${tabKey(tab)}`;
  const captureFocus = function captureFocus(): FocusSnapshot {
    const focused = root.current?.ownerDocument.activeElement;
    if (!focused || !root.current?.contains(focused)) {
      return null;
    }
    const panel = focused.closest<HTMLElement>("[role=tabpanel]");
    if (panel) {
      const panelTab: Tab =
        panel.dataset.rowId === undefined ? agentsTab : { id: panel.dataset.rowId, kind: "row" };
      const evicted =
        panelTab.kind === "row" && !rows.has(panelTab.id) && focused.closest("article");
      if (!sameTab(panelTab, tabs.active) || evicted) {
        return { kind: "tab" };
      }
    }
    const overviewButtons: readonly (Element | null)[] = buttons.current;
    const index = overviewButtons.indexOf(focused);
    return index === -1 ? null : { index, kind: "overview", node: focused };
  };
  const repairFocus = function repairFocus(_previous: Tab, snapshot?: FocusSnapshot) {
    const button = tabButtons.current.get(tabKey(tabs.active));
    if (focusRequested.current || snapshot?.kind === "tab") {
      focusRequested.current = false;
      button?.focus({ preventScroll: true });
    } else if (
      snapshot?.kind === "overview" &&
      !snapshot.node.isConnected &&
      tabs.active.kind === "agents"
    ) {
      (buttons.current[Math.min(snapshot.index, overviewEntries.length - 1)] ?? button)?.focus({
        preventScroll: true,
      });
    }
  };
  useLayoutEffect(() => {
    if (!sameTab(lastRevealed.current, tabs.active)) {
      tabButtons.current.get(tabKey(tabs.active))?.scrollIntoView({
        behavior: "instant",
        block: "nearest",
        inline: "nearest",
      });
      lastRevealed.current = tabs.active;
    }
  });
  const activate = function activate(tab: Tab) {
    focusRequested.current = true;
    setStoredTabs((current) => transition(current, { kind: "activate", tab }));
  };
  const open = function open(id: string) {
    focusRequested.current = true;
    setStoredTabs((current) => transition(current, { id, kind: "open" }));
  };
  const close = function close(id: string, button?: HTMLButtonElement) {
    if (
      (tabs.active.kind === "row" && tabs.active.id === id) ||
      button === root.current?.ownerDocument.activeElement
    ) {
      focusRequested.current = true;
    }
    setStoredTabs((current) => transition(current, { id, kind: "close" }));
  };
  const allTabs: Tab[] = [agentsTab, ...tabs.opened.map((id) => ({ id, kind: "row" as const }))];
  const tabKeyDown = function tabKeyDown(event: KeyboardEvent<HTMLButtonElement>, tab: Tab) {
    const index = allTabs.findIndex((item) => sameTab(item, tab));
    let next: number;
    if (event.key === "ArrowRight") {
      next = (index + 1) % allTabs.length;
    } else if (event.key === "ArrowLeft") {
      next = (index + allTabs.length - 1) % allTabs.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = allTabs.length - 1;
    } else if (event.key === "Delete" && tab.kind === "row") {
      event.preventDefault();
      close(tab.id);
      return;
    } else {
      return;
    }
    const nextTab = allTabs[next];
    if (!nextTab) {
      return;
    }
    event.preventDefault();
    activate(nextTab);
  };
  const renderTab = function renderTab(tab: Tab) {
    const row = tab.kind === "row" ? rows.get(tab.id) : undefined;
    const { label, position, reference } = describeTab(tab, row, ordered, tabs.opened);
    const duplicate =
      tab.kind === "row" &&
      tabs.opened.some((id) => {
        const other = rows.get(id);
        const otherLabel = other ? rowPresentation(other, 0).label : "Unavailable agent";
        return (
          id !== tab.id &&
          otherLabel.trim().replaceAll(/\s+/gu, " ") === label.trim().replaceAll(/\s+/gu, " ")
        );
      });
    const accessibleLabel = duplicate ? `${label} ${reference}` : label;
    const overviewCount = tab.kind === "agents" && state ? ordered.length : undefined;
    const title = tabTitle(accessibleLabel, label, reference, row, overviewCount);
    const active = sameTab(tab, tabs.active);
    return (
      <div
        key={tabKey(tab)}
        role="presentation"
        className="pi-subagents-tab-slot"
        data-selected={active}
      >
        <button
          type="button"
          role="tab"
          id={tabId(tab)}
          aria-controls={panelId(tab)}
          aria-label={accessibleLabel}
          aria-selected={active}
          tabIndex={active ? 0 : -1}
          ref={(button) => {
            if (button) {
              tabButtons.current.set(tabKey(tab), button);
            } else {
              tabButtons.current.delete(tabKey(tab));
            }
          }}
          onClick={() => activate(tab)}
          onKeyDown={(event) => tabKeyDown(event, tab)}
          aria-describedby={overviewCount === undefined ? undefined : `${prefix}-agent-count`}
          title={title}
        >
          <span className="pi-subagents-tab-label">{label}</span>
          {tab.kind === "row" && (
            <span className="pi-subagents-tab-reference" aria-hidden="true">
              {row ? position + 1 : tabs.opened.indexOf(tab.id) + 1}
            </span>
          )}
          {overviewCount !== undefined && (
            <>
              <span id={`${prefix}-agent-count`} hidden>
                {`${overviewCount} observed entries in available history. Not an active-worker count.`}
              </span>
              <span className="pi-subagents-tab-count" aria-hidden="true">
                {ordered.length}
              </span>
            </>
          )}
        </button>
        {tab.kind === "row" && (
          <button
            type="button"
            className="pi-subagents-close-tab"
            aria-label={`Close ${accessibleLabel} tab`}
            title="Close view only. Does not stop the run."
            tabIndex={active ? 0 : -1}
            onClick={(event) => close(tab.id, event.currentTarget)}
          >
            <svg
              viewBox="0 0 16 16"
              width="16"
              height="16"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          </button>
        )}
      </div>
    );
  };
  const targetRow = target ? rows.get(target) : undefined;
  const targetAvailable = targetRow?.source === "background" && !targetRow.parentId;
  const content = (
    <section ref={root} aria-label="Subagents" className="pi-subagents">
      <div role="tablist" aria-label="Subagent views" className="pi-subagents-tablist">
        {renderTab(agentsTab)}
        <div role="presentation" className="pi-subagents-open-tabs">
          {allTabs.slice(1).map(renderTab)}
        </div>
      </div>
      <div className="pi-subagents-inventory">
        <p className="pi-subagents-provenance">
          Read-only · Captured observations, not a live feed.
        </p>
        <ObservationNotices
          loading={loading}
          state={state}
          target={target}
          targetAvailable={targetAvailable}
          error={error}
          warning={warning}
        />
      </div>
      <div className="pi-subagents-panels">
        <section
          role="tabpanel"
          id={panelId(agentsTab)}
          aria-labelledby={tabId(agentsTab)}
          hidden={tabs.active.kind !== "agents"}
          className="pi-subagents-tabpanel pi-subagents-overview"
        >
          {!overviewEntries.length && !loading && (
            <p>No child work has been captured. Ordinary Pi work remains available.</p>
          )}
          <nav aria-label="Observed children">
            <ul>
              {overviewEntries.map(({ row, depth, rawPosition }, index) => {
                const presentation = rowPresentation(row, rawPosition);
                return (
                  <li key={row.id} style={{ paddingInlineStart: `${depth * 12}px` }}>
                    <button
                      className="pi-subagents-row"
                      data-open={tabs.opened.includes(row.id)}
                      ref={(button) => {
                        buttons.current[index] = button;
                      }}
                      type="button"
                      aria-label={[
                        presentation.label,
                        presentation.purpose,
                        presentation.entryLabel,
                        presentation.childLabel,
                        row.state,
                        row.activity,
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => open(row.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          open(row.id);
                          return;
                        }
                        let next: number;
                        if (event.key === "ArrowDown") {
                          next = Math.min(overviewEntries.length - 1, index + 1);
                        } else if (event.key === "ArrowUp") {
                          next = Math.max(0, index - 1);
                        } else if (event.key === "Home") {
                          next = 0;
                        } else if (event.key === "End") {
                          next = overviewEntries.length - 1;
                        } else {
                          return;
                        }
                        event.preventDefault();
                        setStoredTabs((current) => transition(current, { kind: "cancel-wait" }));
                        buttons.current[next]?.focus();
                        buttons.current[next]?.scrollIntoView({
                          behavior: "instant",
                          block: "nearest",
                        });
                      }}
                    >
                      <span className="pi-subagents-row-copy">
                        <span className="pi-subagents-row-title">
                          <strong className="pi-subagents-label" title={presentation.label}>
                            {presentation.label}
                          </strong>
                          <span className="pi-subagents-reference">{presentation.entryLabel}</span>
                        </span>
                        <span className="pi-subagents-purpose pi-subagents-muted">
                          {presentation.purpose}
                        </span>
                        <span className="pi-subagents-row-meta">
                          {presentation.childLabel && (
                            <span className="pi-subagents-optional-meta">
                              {presentation.childLabel}
                            </span>
                          )}
                          <span className="pi-subagents-optional-meta">
                            {row.source} · {row.kind}
                          </span>
                          {row.capture?.status !== "captured" && (
                            <span className="pi-subagents-capture-gap" title={row.capture?.reason}>
                              Capture {row.capture?.status ?? "not-captured"}
                            </span>
                          )}
                          {row.incomplete && (
                            <span className="pi-subagents-capture-gap">Incomplete coverage</span>
                          )}
                        </span>
                        {row.activity && (
                          <span
                            className="pi-subagents-activity"
                            title="Activity is a reported observation. It does not confirm waiting or completion."
                          >
                            {row.activity}
                          </span>
                        )}
                      </span>
                      <span className="pi-subagents-row-side">
                        <span
                          className="pi-subagents-state"
                          data-state={row.state}
                          aria-label={`Execution state: ${row.state}`}
                        >
                          <span className="pi-subagents-state-dot" aria-hidden="true" />
                          {row.state}
                        </span>
                        {tabs.opened.includes(row.id) && (
                          <span className="pi-subagents-open-marker">Open</span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        </section>
        {tabs.opened.map((id) => {
          const row = rows.get(id);
          const tab: Tab = { id, kind: "row" };
          const active = sameTab(tab, tabs.active);
          return (
            <section
              key={id}
              role="tabpanel"
              id={panelId(tab)}
              aria-labelledby={tabId(tab)}
              data-row-id={id}
              hidden={!active}
              className="pi-subagents-tabpanel"
            >
              {row ? (
                <CapturedConversation
                  row={row}
                  active={active}
                  presentation={rowPresentation(
                    row,
                    ordered.findIndex((item) => item.id === id),
                  )}
                />
              ) : (
                <p className="pi-subagents-unavailable">
                  This agent is outside the available captured history. Close this view or choose
                  another agent in Agents.
                </p>
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
  return (
    <CommitSnapshot value={tabs.active} capture={captureFocus} committed={repairFocus}>
      {content}
    </CommitSnapshot>
  );
};
