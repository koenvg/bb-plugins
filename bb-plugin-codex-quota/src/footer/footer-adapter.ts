export interface FooterTarget {
  container: HTMLSpanElement;
  descriptionId: string;
  trigger: HTMLButtonElement;
  commit: () => () => void;
}
type Attachment = FooterTarget & {
  rendered: boolean;
};
let nextId = 0;
const styles = `
[data-codex-quota-footer] { width: max-content !important; min-height: 2.25rem; padding-inline: .5rem !important; gap: .35rem; align-items: center; line-height: normal; flex-shrink: 0; }
/* Portal events follow React ancestry, not the native button's tree. Keep its hit target. */
[data-codex-quota-badge] { display: inline-flex; align-items: center; flex-shrink: 0; overflow: visible !important; pointer-events: none; }
[data-codex-quota-badge] [data-provider-icon] { width: 0.875rem; height: 0.875rem; flex-shrink: 0; }
[data-codex-quota-badge] > span[title] { width: auto; min-width: 4ch; white-space: nowrap; text-align: left; }
[data-codex-quota-suppressed] { display: none !important; }
`;
const isAvailable = function isAvailable(button: HTMLButtonElement): boolean {
  if (!button.isConnected || button.disabled || button.getAttribute("aria-disabled") === "true") {
    return false;
  }
  for (let node: HTMLElement | null = button; node; node = node.parentElement) {
    // Modal menus set aria-hidden on the background without removing the footer.
    // Keep its attachment and navigation suppression until it is actually hidden.
    if (node.hidden || node.inert || node.hasAttribute("inert")) {
      return false;
    }
    const style = node.ownerDocument.defaultView?.getComputedStyle(node);
    if (style?.display === "none" || style?.visibility === "hidden") {
      return false;
    }
  }
  return true;
};
const onlyMatchingElement = function onlyMatchingElement<T extends Element>(
  elements: NodeListOf<T> | undefined,
  matches: (element: T) => boolean,
): T | undefined {
  if (!elements) {
    return undefined;
  }
  let found: T | undefined;
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements.item(index);
    if (matches(element)) {
      if (found) {
        return undefined;
      }
      found = element;
    }
  }
  return found;
};
const someNode = function someNode(nodes: NodeList, matches: (node: Node) => boolean): boolean {
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes.item(index);
    if (node && matches(node)) {
      return true;
    }
  }
  return false;
};
const owns = function owns(node: Node): boolean {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return !!element?.closest("[data-codex-quota-badge], [data-codex-quota-style]");
};
/**
 * BB 0.44 DOM compatibility boundary, verified in desktop and compact Arc.
 * Identity selectors are intentionally isolated here. Missing/ambiguous targets
 * leave normal navigation alone. Never move or replace host-owned children,
 * write sidebar preferences, or retain suppression after a portal detaches.
 *
 * Discover sidebar lifetimes from changed subtrees, then observe each sidebar
 * and its outer visibility ancestors. Unrelated task changes cause no sidebar
 * scan or computed-style reads. Relevant changes share one queued microtask.
 * Stylesheet DOM/load and viewport signals recheck visibility without polling.
 * Direct CSSOM changes need a DOM/load/resize signal. Disposal revokes queued work.
 */
export const mountFooterAdapter = function mountFooterAdapter(
  document: Document,
  pluginId: string,
) {
  let targets: readonly FooterTarget[] = [];
  let disposed = false;
  let queued = false;
  const listeners = new Set<() => void>();
  const attached = new Map<HTMLButtonElement, Attachment>();
  const suppressed = new Set<HTMLElement | SVGElement>();
  let navigationReady = false;
  const key = `plugin:${encodeURIComponent(pluginId)}/quota`;
  const sidebarSelector = '[data-sidebar="sidebar"]';
  const sidebars = new Set<Element>();
  const initialSidebars = document.querySelectorAll(sidebarSelector);
  for (let index = 0; index < initialSidebars.length; index += 1) {
    sidebars.add(initialSidebars.item(index));
  }
  const style = document.createElement("style");
  style.dataset.codexQuotaStyle = pluginId;
  style.textContent = styles;
  document.head.append(style);
  const updateNavigation = function updateNavigation() {
    const next = new Set<HTMLElement | SVGElement>();
    if (navigationReady && !disposed) {
      for (const [button, target] of attached) {
        if (!target.rendered) {
          continue;
        }
        const sidebar = button.closest('[data-sidebar="sidebar"]');
        const candidates = sidebar?.querySelectorAll<HTMLElement | SVGElement>(
          '[data-testid="sidebar-navigation-region"] [data-sidebar-navigation-item]',
        );
        const row = onlyMatchingElement(
          candidates,
          (candidate) => candidate.dataset?.sidebarNavigationItem === `${pluginId}/quota`,
        );
        if (!row) {
          continue;
        }
        if (row.contains(document.activeElement)) {
          button.focus({ preventScroll: true });
        }
        next.add(row);
        if (!suppressed.has(row)) {
          row.dataset.codexQuotaSuppressed = "";
        }
      }
    }
    for (const row of suppressed) {
      if (!next.has(row)) {
        delete row.dataset.codexQuotaSuppressed;
      }
    }
    suppressed.clear();
    for (const row of next) {
      suppressed.add(row);
    }
  };
  const release = function release(button: HTMLButtonElement, target: Attachment) {
    target.container.remove();
    delete button.dataset.codexQuotaFooter;
    const descriptions = (button.getAttribute("aria-describedby") ?? "")
      .split(/\s+/u)
      .filter((id) => id && id !== target.descriptionId);
    if (descriptions.length) {
      button.setAttribute("aria-describedby", descriptions.join(" "));
    } else {
      button.removeAttribute("aria-describedby");
    }
    attached.delete(button);
  };
  const publish = () => {
    const next = [...attached.values()];
    if (next.length === targets.length && next.every((target, i) => target === targets[i])) {
      return;
    }
    targets = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const observers: { ancestor: MutationObserver | null; sidebar: MutationObserver | null } = {
    ancestor: null,
    sidebar: null,
  };
  const observeContext = function observeContext() {
    observers.sidebar?.disconnect();
    observers.ancestor?.disconnect();
    const ancestors = new Set<Element>();
    for (const sidebar of sidebars) {
      observers.sidebar?.observe(sidebar, {
        attributeFilter: [
          "hidden",
          "inert",
          "style",
          "class",
          "aria-disabled",
          "aria-describedby",
          "disabled",
          "data-sidebar",
          "data-testid",
          "data-footer-item",
          "data-sidebar-navigation-item",
        ],
        attributes: true,
        childList: true,
        subtree: true,
      });
      for (let node = sidebar.parentElement; node; node = node.parentElement) {
        ancestors.add(node);
      }
    }
    for (const ancestor of ancestors) {
      observers.ancestor?.observe(ancestor, {
        attributeFilter: ["hidden", "inert", "style", "class"],
        attributes: true,
      });
    }
  };
  const reconcile = function reconcile() {
    if (disposed) {
      return;
    }
    const buttons = new Set<HTMLButtonElement>();
    for (const sidebar of sidebars) {
      if (!sidebar.isConnected || !sidebar.matches(sidebarSelector)) {
        sidebars.delete(sidebar);
      }
    }
    observeContext();
    for (const sidebar of sidebars) {
      const candidates = sidebar.querySelectorAll<HTMLElement | SVGElement>(
        '[data-sidebar="footer"] [data-footer-item]',
      );
      const item = onlyMatchingElement(
        candidates,
        (candidate) => candidate.dataset?.footerItem === key,
      );
      if (!item) {
        continue;
      }
      const matches = item.querySelectorAll<HTMLButtonElement>(
        'button[data-sidebar="menu-button"]',
      );
      if (matches.length === 1 && isAvailable(matches[0])) {
        buttons.add(matches[0]);
      }
    }
    for (const [button, target] of attached) {
      if (!buttons.has(button) || target.container.parentElement !== button) {
        release(button, target);
      }
    }
    for (const button of buttons) {
      if (attached.has(button)) {
        continue;
      }
      const container = document.createElement("span");
      container.id = `codex-quota-badge-${(nextId += 1)}`;
      const descriptionId = `${container.id}-description`;
      container.dataset.codexQuotaBadge = "";
      container.dataset.bbPlugin = pluginId;
      button.dataset.codexQuotaFooter = "";
      button.append(container);
      const target: Attachment = {
        commit: () => {
          target.rendered = true;
          updateNavigation();
          return () => {
            target.rendered = false;
            updateNavigation();
          };
        },
        container,
        descriptionId,
        rendered: false,
        trigger: button,
      };
      attached.set(button, target);
    }
    // Radix rewrites this shared attribute on tooltip open/close. Preserve its
    // current references, and write only when our token is missing.
    for (const [button, { descriptionId }] of attached) {
      const descriptions = (button.getAttribute("aria-describedby") ?? "")
        .split(/\s+/u)
        .filter(Boolean);
      if (!descriptions.includes(descriptionId)) {
        button.setAttribute("aria-describedby", [...descriptions, descriptionId].join(" "));
      }
    }
    publish();
    updateNavigation();
  };
  const schedule = function schedule() {
    if (disposed || queued) {
      return;
    }
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed) {
        reconcile();
      }
    });
  };
  const relevantSidebarChange = function relevantSidebarChange(record: MutationRecord): boolean {
    if (owns(record.target)) {
      return false;
    }
    if (record.type === "childList") {
      return (
        someNode(record.addedNodes, (node) => !owns(node)) ||
        someNode(record.removedNodes, (node) => !owns(node)) ||
        someNode(record.removedNodes, (node) =>
          [...attached.values()].some((target) => node.contains(target.container)),
        )
      );
    }
    // Preserve host tooltip tokens without observing our own idempotent write.
    if (record.attributeName === "aria-describedby") {
      const target = attached.get(record.target as HTMLButtonElement);
      if (
        !target ||
        (record.target as Element)
          .getAttribute("aria-describedby")
          ?.split(/\s+/u)
          .includes(target.descriptionId)
      ) {
        return false;
      }
    }
    return true;
  };
  observers.sidebar = new MutationObserver((records) => {
    if (records.some(relevantSidebarChange)) {
      schedule();
    }
  });
  observers.ancestor = new MutationObserver(schedule);
  // Discovery checks changed subtrees, never rescans the document.
  const lifecycleObserver = new MutationObserver((records) => {
    if (disposed) {
      return;
    }
    let changed = false;
    for (const record of records) {
      if (owns(record.target)) {
        continue;
      }
      if (record.type === "attributes") {
        const element = record.target as Element;
        if (sidebars.has(element)) {
          changed = true;
        }
        if (element.matches(sidebarSelector)) {
          sidebars.add(element);
          changed = true;
        }
        continue;
      }
      for (let index = 0; index < record.removedNodes.length; index += 1) {
        const node = record.removedNodes.item(index);
        if (node && [...sidebars].some((sidebar) => node.contains(sidebar))) {
          changed = true;
        }
      }
      for (let index = 0; index < record.addedNodes.length; index += 1) {
        const node = record.addedNodes.item(index);
        if (!node || node.nodeType !== 1 || owns(node)) {
          continue;
        }
        const element = node as Element;
        const foundSidebars = element.querySelectorAll(sidebarSelector);
        for (let foundIndex = 0; foundIndex < foundSidebars.length; foundIndex += 1) {
          const sidebar = foundSidebars.item(foundIndex);
          if (sidebar.isConnected) {
            sidebars.add(sidebar);
            changed = true;
          }
        }
        if (element.matches(sidebarSelector) && element.isConnected) {
          sidebars.add(element);
          changed = true;
        }
      }
    }
    if (changed) {
      schedule();
    }
  });
  lifecycleObserver.observe(document.documentElement, {
    attributeFilter: ["data-sidebar"],
    attributes: true,
    childList: true,
    subtree: true,
  });
  const stylesheetSelector = 'style:not([data-codex-quota-style]), link[rel="stylesheet"]';
  const affectsStylesheet = function affectsStylesheet(node: Node): boolean {
    const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
    return (
      !owns(node) &&
      !!element &&
      (element.matches(stylesheetSelector) ||
        !!element.closest(stylesheetSelector) ||
        !!element.querySelector(stylesheetSelector))
    );
  };
  const stylesheetObserver = new MutationObserver((records) => {
    const relevant = records.some((record) => {
      // A link can cease to match after a rel change.
      if (
        record.type === "attributes" &&
        record.attributeName === "rel" &&
        (record.target as Element).tagName === "LINK"
      ) {
        return true;
      }
      return (
        affectsStylesheet(record.target) ||
        someNode(record.addedNodes, affectsStylesheet) ||
        someNode(record.removedNodes, affectsStylesheet)
      );
    });
    if (relevant) {
      schedule();
    }
  });
  stylesheetObserver.observe(document.head, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  const onStylesheetLoad = (event: Event) => {
    if (event.target instanceof Element && event.target.matches(stylesheetSelector)) {
      schedule();
    }
  };
  document.addEventListener("load", onStylesheetLoad, true);
  document.defaultView?.addEventListener("resize", schedule);
  reconcile();
  return {
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      lifecycleObserver.disconnect();
      observers.sidebar?.disconnect();
      observers.ancestor?.disconnect();
      stylesheetObserver.disconnect();
      document.removeEventListener("load", onStylesheetLoad, true);
      document.defaultView?.removeEventListener("resize", schedule);
      sidebars.clear();
      for (const [button, target] of attached) {
        release(button, target);
      }
      updateNavigation();
      style.remove();
      publish();
      listeners.clear();
    },
    getSnapshot: () => targets,
    setNavigationReady: (ready: boolean) => {
      navigationReady = ready;
      updateNavigation();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
