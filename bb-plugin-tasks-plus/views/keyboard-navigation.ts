const NAV_ITEM = "[data-nav-item]";
const COLUMN = "[data-board-column]";

const navItems = function navItems(scope: ParentNode): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(NAV_ITEM)];
};

const focusItem = function focusItem(item: HTMLElement | undefined): boolean {
  if (item === undefined) {
    return false;
  }
  item.focus();
  item.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
};

const clamp = function clamp(index: number, length: number): number {
  return Math.min(Math.max(index, 0), length - 1);
};

export const focusedNavItem = function focusedNavItem(
  container: HTMLElement | null,
): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.matches(NAV_ITEM)) {
    return null;
  }
  return container?.contains(active) ? active : null;
};

export const focusedTaskKey = function focusedTaskKey(
  container: HTMLElement | null,
): string | null {
  return (
    focusedNavItem(container)?.closest<HTMLElement>("[data-task-key]")?.dataset.taskKey ?? null
  );
};

const currentItem = function currentItem(
  container: HTMLElement,
  items: readonly HTMLElement[],
): HTMLElement | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) {
    return undefined;
  }
  const task = active.closest("[data-task-key]");
  return items.find((item) => item === active || item.closest("[data-task-key]") === task);
};

export const moveFocusInList = function moveFocusInList(
  container: HTMLElement | null,
  delta: 1 | -1,
): boolean {
  if (container === null) {
    return false;
  }
  const items = navItems(container);
  if (items.length === 0) {
    return false;
  }
  const current = currentItem(container, items);
  return focusItem(
    current === undefined ? items[0] : items[clamp(items.indexOf(current) + delta, items.length)],
  );
};

export const moveFocusAcrossColumns = function moveFocusAcrossColumns(
  container: HTMLElement | null,
  delta: 1 | -1,
): boolean {
  if (container === null) {
    return false;
  }
  const columns = [...container.querySelectorAll<HTMLElement>(COLUMN)].filter(
    (column) => navItems(column).length > 0,
  );
  const current = focusedNavItem(container);
  if (current === null) {
    return focusItem(navItems(container)[0]);
  }
  const columnIndex = columns.findIndex((column) => column.contains(current));
  const source = columns[columnIndex];
  if (source === undefined) {
    return focusItem(navItems(container)[0]);
  }
  const target = columns[columnIndex + delta];
  if (target === undefined) {
    return true;
  }
  const row = navItems(source).indexOf(current);
  const targetItems = navItems(target);
  return focusItem(targetItems[clamp(row, targetItems.length)]);
};

export const moveFocusInColumn = function moveFocusInColumn(
  container: HTMLElement | null,
  delta: 1 | -1,
): boolean {
  if (container === null) {
    return false;
  }
  const current = focusedNavItem(container);
  const column = current?.closest<HTMLElement>(COLUMN);
  if (!current || !column) {
    return focusItem(navItems(container)[0]);
  }
  const items = navItems(column);
  return focusItem(items[clamp(items.indexOf(current) + delta, items.length)]);
};
