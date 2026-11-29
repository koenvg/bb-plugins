export type ShortcutScope = "panel" | "list" | "board" | "detail";

interface ShortcutDefinition {
  id: string;
  scope: ShortcutScope;
  keys: readonly string[];
  label: string;
  repeatable?: boolean;
}

export const SHORTCUTS = [
  { id: "panel.newTask", keys: ["c"], label: "New task", scope: "panel" },
  {
    id: "panel.help",
    keys: ["?"],
    label: "Show keyboard shortcuts",
    scope: "panel",
  },
  {
    id: "panel.toggleView",
    keys: ["v"],
    label: "Switch between list and board",
    scope: "panel",
  },
  {
    id: "list.next",
    keys: ["j", "ArrowDown"],
    label: "Select next preview",
    repeatable: true,
    scope: "list",
  },
  {
    id: "list.previous",
    keys: ["k", "ArrowUp"],
    label: "Select previous preview",
    repeatable: true,
    scope: "list",
  },
  {
    id: "list.open",
    keys: ["Enter", "o"],
    label: "Focus ticket preview",
    scope: "list",
  },
  { id: "list.status", keys: ["s"], label: "Change status", scope: "list" },
  { id: "list.priority", keys: ["p"], label: "Set priority", scope: "list" },
  { id: "list.labels", keys: ["l"], label: "Edit labels", scope: "list" },
  {
    id: "board.down",
    keys: ["j", "ArrowDown"],
    label: "Next card in column",
    repeatable: true,
    scope: "board",
  },
  {
    id: "board.up",
    keys: ["k", "ArrowUp"],
    label: "Previous card in column",
    repeatable: true,
    scope: "board",
  },
  {
    id: "board.right",
    keys: ["l", "ArrowRight"],
    label: "Next column",
    repeatable: true,
    scope: "board",
  },
  {
    id: "board.left",
    keys: ["h", "ArrowLeft"],
    label: "Previous column",
    repeatable: true,
    scope: "board",
  },
  {
    id: "board.open",
    keys: ["Enter", "o"],
    label: "Open task",
    scope: "board",
  },
  { id: "board.status", keys: ["s"], label: "Change status", scope: "board" },
  { id: "board.priority", keys: ["p"], label: "Set priority", scope: "board" },
  {
    id: "detail.back",
    keys: ["Escape"],
    label: "Return to row / back from standalone task",
    scope: "detail",
  },
  {
    id: "detail.previous",
    keys: ["["],
    label: "Previous visible ticket / standalone task",
    repeatable: true,
    scope: "detail",
  },
  {
    id: "detail.next",
    keys: ["]"],
    label: "Next visible ticket / standalone task",
    repeatable: true,
    scope: "detail",
  },
  { id: "detail.status", keys: ["s"], label: "Change status", scope: "detail" },
  {
    id: "detail.priority",
    keys: ["p"],
    label: "Set priority",
    scope: "detail",
  },
  { id: "detail.labels", keys: ["l"], label: "Edit labels", scope: "detail" },
  {
    id: "detail.dispatch",
    keys: ["d"],
    label: "Choose dispatch preset",
    scope: "detail",
  },
] as const satisfies readonly ShortcutDefinition[];

export type Shortcut = (typeof SHORTCUTS)[number];
export type ShortcutId = Shortcut["id"];

export const SHORTCUT_SCOPE_LABELS: Record<ShortcutScope, string> = {
  board: "Board",
  detail: "Task",
  list: "List",
  panel: "Anywhere",
};

const KEY_LABELS: Record<string, string> = {
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  Enter: "Enter",
  Escape: "Esc",
};

export const keyLabel = function keyLabel(key: string): string {
  return KEY_LABELS[key] ?? key;
};

const normalizedKey = function normalizedKey(event: Pick<KeyboardEvent, "key" | "shiftKey">) {
  return event.key.length === 1 && !event.shiftKey ? event.key.toLowerCase() : event.key;
};

export const shortcutMatches = function shortcutMatches(
  shortcut: Shortcut,
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "repeat">,
): boolean {
  const keys: readonly string[] = shortcut.keys;
  if (!keys.includes(normalizedKey(event))) {
    return false;
  }
  return !event.repeat || "repeatable" in shortcut;
};

export const isEditableTarget = function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable ||
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
};

export const hasOpenOverlay = function hasOpenOverlay(exclude: HTMLElement | null = null): boolean {
  return Array.from(
    document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], select[multiple], select[size]:not([size="1"])',
    ),
  ).some(
    (overlay) =>
      !(exclude && (overlay.contains(exclude) || exclude.contains(overlay))) &&
      overlay.closest('[hidden], [inert], [aria-hidden="true"]') === null,
  );
};

/** Recheck ownership when asynchronous work finishes, not only on keydown.
 * Mandatory focus transfer out of a hidden pane is handled separately. */
export const canRestoreBrowseFocus = function canRestoreBrowseFocus(
  list: HTMLElement,
  detail?: HTMLElement,
): boolean {
  const active = document.activeElement;
  return (
    !hasOpenOverlay() &&
    !isEditableTarget(active) &&
    (active === document.body || list.contains(active) || detail?.contains(active) === true)
  );
};

const isOutside = function isOutside(target: EventTarget | null, root: HTMLElement): boolean {
  if (!(target instanceof Node)) {
    return false;
  }
  if (target === document.body || target === document.documentElement) {
    return false;
  }
  return !root.contains(target);
};

export const shouldIgnoreKey = function shouldIgnoreKey(
  event: KeyboardEvent,
  root: HTMLElement | null,
): boolean {
  if (event.defaultPrevented) {
    return true;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return true;
  }
  if (event.isComposing) {
    return true;
  }
  const active = document.activeElement;
  if (isEditableTarget(event.target) || isEditableTarget(active)) {
    return true;
  }
  if (active instanceof HTMLElement && active.closest("[hidden], [inert]")) {
    return true;
  }
  if (hasOpenOverlay()) {
    return true;
  }
  return root !== null && (isOutside(event.target, root) || isOutside(active, root));
};
