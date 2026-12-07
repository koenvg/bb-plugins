export interface PagePin {
  id: string;
  number: number;
  comment: string;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  isFixed: boolean;
}
export interface PageTheme {
  surface: string;
  text: string;
  mutedText: string;
  border: string;
  input: string;
  accent: string;
  accentText: string;
  ring: string;
  danger: string;
  font: string;
}
export interface AnnotatorApi {
  ping: () => void;
  setTheme: (theme: PageTheme) => void;
  setMode: (on: boolean) => void;
  setPins: (pins: PagePin[]) => void;
  saved: () => void;
  saveFailed: (message: string) => void;
  hide: () => Promise<void>;
  show: () => void;
  teardown: () => void;
}
export const ANNOTATOR_GLOBAL = "__bbBrowserAnnotate";
// Serialized with Function.prototype.toString and evaluated in the page, so it
// must not reference anything outside its own body.
export const installAnnotator = function installAnnotator(
  win: Window & {
    __bbBrowserAnnotate?: AnnotatorApi;
  },
  post: (message: unknown) => void,
  shadowMode: ShadowRootMode = "closed",
): AnnotatorApi {
  win.__bbBrowserAnnotate?.teardown();
  const doc = win.document;
  const DRAG_THRESHOLD = 6;
  const MAX_COMMENT = 4000;
  interface Box {
    x: number;
    y: number;
    width: number;
    height: number;
  }
  interface Selection {
    kind: string;
    pageRect: Box;
    isFixed: boolean;
  }
  const host = doc.createElement("bb-browser-annotate");
  const supportsPopover =
    typeof (host as HTMLElement & { showPopover?: unknown }).showPopover === "function" &&
    typeof (host as HTMLElement & { hidePopover?: unknown }).hidePopover === "function";
  if (supportsPopover) {
    host.popover = "manual";
  }
  host.style.cssText =
    "all: initial; position: fixed; inset: 0; width: auto; height: auto; margin: 0; padding: 0; border: 0; background: transparent; overflow: visible; z-index: 2147483647; pointer-events: none; display: block;";
  const root = host.attachShadow({ mode: shadowMode });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      --bba-surface: #fff; --bba-text: #18181b; --bba-mutedText: #71717a; --bba-border: #e4e4e7;
      --bba-input: #fff; --bba-accent: #18181b; --bba-accentText: #fafafa; --bba-ring: #a1a1aa;
      --bba-danger: #dc2626; --bba-font: system-ui, -apple-system, sans-serif;
    }
    :host::backdrop { display: none !important; }
    * { box-sizing: border-box; font: 13px/1.4 var(--bba-font); }
    .layer { position: fixed; inset: 0; pointer-events: auto; cursor: crosshair; }
    .highlight { position: fixed; pointer-events: none; border: 2px solid #fff;
      box-shadow: 0 0 0 1px rgba(0,0,0,.85), 0 0 0 4px rgba(0,0,0,.25); border-radius: 2px; }
    .tag { position: fixed; pointer-events: none; padding: 2px 6px; border-radius: 4px; background: rgba(17,17,20,.92);
      color: #fff; font-size: 11px; white-space: nowrap; }
    .drag { position: fixed; pointer-events: none; border: 2px dashed #fff; outline: 1px solid rgba(0,0,0,.85);
      background: rgba(0,0,0,.06); }
    .pin-box { position: fixed; pointer-events: none; border: 2px dashed var(--bba-accent); border-radius: 2px;
      outline: 1px solid color-mix(in srgb, var(--bba-accentText) 70%, transparent); }
    .pin { position: fixed; pointer-events: auto; cursor: pointer; min-width: 22px; height: 22px; padding: 0 6px;
      border: 2px solid var(--bba-accentText); border-radius: 11px; background: var(--bba-accent); color: var(--bba-accentText);
      font-weight: 600; font-size: 12px; display: flex; align-items: center; justify-content: center;
      box-shadow: 0 1px 4px rgba(0,0,0,.3); }
    .form { position: fixed; pointer-events: auto; width: 300px; padding: 10px; border-radius: 10px;
      background: var(--bba-surface); color: var(--bba-text); border: 1px solid var(--bba-border);
      box-shadow: 0 8px 24px rgba(0,0,0,.18); cursor: auto; }
    .form textarea { width: 100%; min-height: 64px; resize: vertical; padding: 6px 8px; border-radius: 6px;
      border: 1px solid var(--bba-border); background: var(--bba-input); color: var(--bba-text); outline: none; }
    .form textarea:focus { border-color: var(--bba-ring); box-shadow: 0 0 0 1px var(--bba-ring); }
    .row { display: flex; gap: 6px; justify-content: flex-end; align-items: center; margin-top: 8px; }
    .hint { margin-right: auto; color: var(--bba-mutedText); font-size: 11px; }
    .error { color: var(--bba-danger); font-size: 12px; margin-top: 6px; }
    button { border: 1px solid var(--bba-border); background: transparent; color: var(--bba-text); border-radius: 6px;
      padding: 4px 10px; cursor: pointer; }
    button:hover { background: color-mix(in srgb, var(--bba-text) 6%, transparent); }
    button.primary { background: var(--bba-accent); border-color: var(--bba-accent); color: var(--bba-accentText); }
    button.primary:hover { background: color-mix(in srgb, var(--bba-accent) 88%, var(--bba-surface)); }
    button.danger { color: var(--bba-danger); }
    button:disabled { opacity: .5; cursor: default; }
  `);
  root.adoptedStyleSheets = [sheet];
  const pinsLayer = doc.createElement("div");
  pinsLayer.className = "pins";
  root.append(pinsLayer);
  let modeOn = false;
  let pins: PagePin[] = [];
  let layer: HTMLDivElement | null = null;
  let highlight: HTMLDivElement | null = null;
  let tag: HTMLDivElement | null = null;
  let dragBox: HTMLDivElement | null = null;
  let hovered: Element | null = null;
  let pointerStart: {
    x: number;
    y: number;
  } | null = null;
  interface Form {
    submit: () => void;
    dismiss: () => void;
    showError: (message: string) => void;
    close: () => void;
  }
  let form: Form | null = null;
  let activeTextarea: HTMLTextAreaElement | null = null;
  let pendingSave: Form | null = null;
  let frame = 0;
  let hidden = false;
  let syncingHost = false;
  let observing = false;
  const modalStack: Element[] = [];
  const isModalDialog = (node: Element | null): node is HTMLDialogElement => {
    if (!node || node.tagName !== "DIALOG" || node === host) {
      return false;
    }
    try {
      return node.matches(":modal");
    } catch {
      return false;
    }
  };
  const isPopoverOpen = () => {
    if (!supportsPopover) {
      return false;
    }
    try {
      return host.matches(":popover-open");
    } catch {
      return false;
    }
  };
  const parentAcrossShadow = (node: Node): Element | null => {
    if (node === doc.documentElement) {
      return null;
    }
    if (node.parentElement) {
      return node.parentElement;
    }
    const parent = node.parentNode;
    if (parent && parent.nodeType === 11 && "host" in parent) {
      return (parent as ShadowRoot).host;
    }
    return null;
  };
  const isHostFocused = (): boolean => {
    let active: Element | null = doc.activeElement;
    while (active) {
      if (active === host) {
        return true;
      }
      active = active.shadowRoot?.activeElement ?? null;
    }
    return false;
  };
  const deepElementAt = function deepElementAt(x: number, y: number): Element | null {
    const previousDisplay = host.style.display;
    host.style.display = "none";
    try {
      let found = doc.elementFromPoint(x, y);
      while (found?.shadowRoot) {
        const inner = found.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === found) {
          break;
        }
        found = inner;
      }
      return found && found !== host ? found : null;
    } finally {
      host.style.display = previousDisplay;
    }
  };
  const closestModalDialog = (node: Element | null): HTMLDialogElement | null => {
    for (let current = node; current; current = parentAcrossShadow(current)) {
      if (isModalDialog(current)) {
        return current;
      }
    }
    return null;
  };
  const probeTopModal = (): HTMLDialogElement | null => closestModalDialog(deepElementAt(0, 0));
  const recordModal = (dialog: Element) => {
    const existing = modalStack.indexOf(dialog);
    if (existing !== -1) {
      modalStack.splice(existing, 1);
    }
    modalStack.push(dialog);
  };
  const pruneModalStack = () => {
    for (let index = modalStack.length - 1; index >= 0; index -= 1) {
      const candidate = modalStack[index];
      if (!candidate.isConnected || !isModalDialog(candidate)) {
        modalStack.splice(index, 1);
      }
    }
  };
  const queryModalDialogs = (): Element[] => {
    try {
      return [...doc.querySelectorAll("dialog:modal")];
    } catch {
      return [];
    }
  };
  const topModalDialog = (): Element | null => {
    pruneModalStack();
    const modals = queryModalDialogs();
    if (modals.length === 0) {
      return probeTopModal();
    }
    if (modals.length === 1) {
      return modals[0];
    }
    const last = modalStack.at(-1);
    if (last && modals.every((modal) => modalStack.includes(modal))) {
      return last;
    }
    return probeTopModal() ?? modals.at(-1) ?? null;
  };
  const Observer = (win as Window & { MutationObserver?: typeof MutationObserver })
    .MutationObserver;
  let observer: MutationObserver | null = null;
  const syncObserver = () => {
    if (!observer || !doc.documentElement) {
      return;
    }
    const shouldObserve = !hidden && (modeOn || form !== null);
    if (shouldObserve && !observing) {
      observer.observe(doc.documentElement, {
        attributeFilter: ["open"],
        attributes: true,
        childList: true,
        subtree: true,
      });
      observing = true;
    } else if (!shouldObserve && observing) {
      observer.disconnect();
      observing = false;
    }
  };
  const syncPopover = (promote: boolean, moved: boolean) => {
    if (!supportsPopover || !host.isConnected) {
      return;
    }
    const open = isPopoverOpen();
    if (promote && open) {
      host.hidePopover();
      host.showPopover();
    } else if (!open || moved) {
      host.showPopover();
    }
  };
  const syncHost = function syncHost(promote = false) {
    if (syncingHost || !doc.documentElement) {
      return;
    }
    syncingHost = true;
    try {
      const needsModalHost = !hidden && (modeOn || form !== null);
      const restoreFocus =
        needsModalHost && form !== null && activeTextarea !== null && isHostFocused();
      const target = (needsModalHost ? topModalDialog() : null) ?? doc.documentElement;
      const moved = host.parentNode !== target;
      if (moved) {
        target.append(host);
      }
      syncPopover(promote, moved);
      if (restoreFocus && activeTextarea?.isConnected) {
        activeTextarea.focus();
      }
      syncObserver();
    } finally {
      syncingHost = false;
    }
  };
  if (typeof Observer === "function") {
    observer = new Observer((records) => {
      if (syncingHost) {
        return;
      }
      let needsSync = !host.isConnected;
      let promote = false;
      for (const record of records) {
        if (record.type === "attributes" && record.target.nodeType === 1) {
          const target = record.target as Element;
          if (target.tagName === "DIALOG") {
            needsSync = true;
            if (isModalDialog(target)) {
              recordModal(target);
              promote = true;
            }
          }
        }
      }
      if (needsSync) {
        syncHost(promote);
      }
    });
  }
  syncHost();
  const element = <K extends keyof HTMLElementTagNameMap>(name: K, className: string) => {
    const created = doc.createElement(name);
    created.className = className;
    return created;
  };
  const place = (node: HTMLElement, box: Box) => {
    node.style.left = `${box.x}px`;
    node.style.top = `${box.y}px`;
    node.style.width = `${box.width}px`;
    node.style.height = `${box.height}px`;
  };
  const viewport = () => ({ height: win.innerHeight, width: win.innerWidth });
  const clipToViewport = (box: Box): Box => {
    const { width, height } = viewport();
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(width, box.x + box.width);
    const bottom = Math.min(height, box.y + box.height);
    return { height: Math.max(0, bottom - top), width: Math.max(0, right - left), x: left, y: top };
  };
  const toPage = (box: Box, isFixed: boolean): Box =>
    isFixed ? box : { ...box, x: box.x + win.scrollX, y: box.y + win.scrollY };
  const toViewport = (box: Box, isFixed: boolean): Box =>
    isFixed ? box : { ...box, x: box.x - win.scrollX, y: box.y - win.scrollY };
  const isFixedElement = (target: Element | null) => {
    for (let node = target; node && node !== doc.documentElement; node = parentAcrossShadow(node)) {
      const { position } = win.getComputedStyle(node);
      if (position === "fixed" || position === "sticky") {
        return true;
      }
    }
    return false;
  };
  const elementAt = function elementAt(x: number, y: number): Element | null {
    const found = deepElementAt(x, y);
    if (!found) {
      return null;
    }
    if (isModalDialog(found)) {
      const rect = found.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
        return null;
      }
    }
    return found;
  };
  const clearHover = function clearHover() {
    hovered = null;
    highlight?.remove();
    tag?.remove();
    highlight = null;
    tag = null;
  };
  const showHover = function showHover(target: Element) {
    hovered = target;
    const rect = target.getBoundingClientRect();
    if (highlight === null) {
      highlight = element("div", "highlight");
      root.append(highlight);
    }
    if (tag === null) {
      tag = element("div", "tag");
      root.append(tag);
    }
    place(highlight, { height: rect.height, width: rect.width, x: rect.left, y: rect.top });
    tag.textContent = `${target.tagName.toLowerCase()} ${Math.round(rect.width)}×${Math.round(rect.height)}`;
    tag.style.left = `${Math.max(0, rect.left)}px`;
    tag.style.top = `${rect.top >= 22 ? rect.top - 22 : rect.bottom + 4}px`;
  };
  const onPointerMove = function onPointerMove(event: PointerEvent) {
    if (form) {
      return;
    }
    if (pointerStart) {
      const dx = event.clientX - pointerStart.x;
      const dy = event.clientY - pointerStart.y;
      if (dragBox || Math.abs(dx) >= DRAG_THRESHOLD || Math.abs(dy) >= DRAG_THRESHOLD) {
        clearHover();
        if (dragBox === null) {
          dragBox = element("div", "drag");
          root.append(dragBox);
        }
        place(dragBox, {
          height: Math.abs(dy),
          width: Math.abs(dx),
          x: Math.min(pointerStart.x, event.clientX),
          y: Math.min(pointerStart.y, event.clientY),
        });
        return;
      }
    }
    const target = elementAt(event.clientX, event.clientY);
    if (target) {
      showHover(target);
    } else {
      clearHover();
    }
  };
  const onPointerDown = function onPointerDown(event: PointerEvent) {
    event.preventDefault();
    if (form || event.button !== 0) {
      return;
    }
    pointerStart = { x: event.clientX, y: event.clientY };
  };
  const openForm = function openForm(options: {
    anchor: Box;
    comment: string;
    onSave: (comment: string) => "pending" | "done";
    onDelete?: () => void;
  }): Form {
    form?.close();
    const node = element("div", "form");
    root.append(node);
    const textarea = element("textarea", "");
    node.append(textarea);
    textarea.maxLength = MAX_COMMENT;
    textarea.placeholder = "What should change here?";
    textarea.value = options.comment;
    const error = element("div", "error");
    const row = element("div", "row");
    node.append(row);
    const hint = element("span", "hint");
    row.append(hint);
    hint.textContent = "Enter to save";
    const { onDelete } = options;
    const remove = onDelete ? element("button", "danger") : null;
    if (remove) {
      row.append(remove);
    }
    const cancel = element("button", "");
    row.append(cancel);
    cancel.textContent = "Cancel";
    const save = element("button", "primary");
    row.append(save);
    save.textContent = "Save";
    const handle: Form = {
      close() {
        node.remove();
        if (form === handle) {
          form = null;
          activeTextarea = null;
          syncHost();
        }
        if (pendingSave === handle) {
          pendingSave = null;
        }
      },
      dismiss: () => handle.close(),
      showError(message) {
        textarea.disabled = false;
        save.disabled = false;
        error.textContent = message;
        node.append(error);
        textarea.focus();
      },
      submit() {
        if (textarea.disabled || textarea.value.trim().length === 0) {
          return;
        }
        error.remove();
        if (options.onSave(textarea.value) === "pending") {
          textarea.disabled = true;
          save.disabled = true;
        } else {
          handle.close();
        }
      },
    };
    if (remove && onDelete) {
      remove.textContent = "Delete";
      remove.addEventListener("click", () => {
        onDelete();
        handle.close();
      });
    }
    save.addEventListener("click", () => handle.submit());
    cancel.addEventListener("click", () => handle.dismiss());
    const { width, height } = viewport();
    const below = options.anchor.y + options.anchor.height + 8;
    const top = below + 150 <= height ? below : Math.max(8, options.anchor.y - 158);
    node.style.left = `${Math.min(Math.max(8, options.anchor.x), Math.max(8, width - 308))}px`;
    node.style.top = `${Math.min(top, Math.max(8, height - 158))}px`;
    form = handle;
    activeTextarea = textarea;
    syncHost();
    textarea.focus();
    return handle;
  };
  const onPointerUp = function onPointerUp(event: PointerEvent) {
    event.preventDefault();
    if (!pointerStart || form) {
      return;
    }
    const start = pointerStart;
    pointerStart = null;
    let selection: Selection | null = null;
    if (dragBox) {
      dragBox.remove();
      dragBox = null;
      const box = clipToViewport({
        height: Math.abs(event.clientY - start.y),
        width: Math.abs(event.clientX - start.x),
        x: Math.min(start.x, event.clientX),
        y: Math.min(start.y, event.clientY),
      });
      selection = { isFixed: false, kind: "region", pageRect: toPage(box, false) };
    } else {
      const target = hovered ?? elementAt(event.clientX, event.clientY);
      if (!target) {
        return;
      }
      const rect = target.getBoundingClientRect();
      const isFixed = isFixedElement(target);
      const box = clipToViewport({
        height: rect.height,
        width: rect.width,
        x: rect.left,
        y: rect.top,
      });
      selection = { isFixed, kind: target.tagName.toLowerCase(), pageRect: toPage(box, isFixed) };
    }
    if (selection.pageRect.width <= 0 || selection.pageRect.height <= 0) {
      return;
    }
    const chosen = selection;
    clearHover();
    const opened = openForm({
      anchor: toViewport(chosen.pageRect, chosen.isFixed),
      comment: "",
      onSave: (comment) => {
        pendingSave = opened;
        post({
          comment,
          isFixed: chosen.isFixed,
          kind: chosen.kind,
          rect: toViewport(chosen.pageRect, chosen.isFixed),
          scroll: { x: win.scrollX, y: win.scrollY },
          type: "save",
          url: win.location.href,
          viewport: viewport(),
        });
        return "pending";
      },
    });
  };
  const renderPins = function renderPins() {
    pinsLayer.replaceChildren();
    for (const pin of pins) {
      const box = toViewport(pin.rect, pin.isFixed);
      const outline = element("div", "pin-box");
      pinsLayer.append(outline);
      place(outline, box);
      const badge = element("div", "pin");
      pinsLayer.append(badge);
      badge.textContent = String(pin.number);
      badge.title = pin.comment;
      badge.style.left = `${box.x - 11}px`;
      badge.style.top = `${box.y - 11}px`;
      badge.addEventListener("pointerdown", (event) => event.preventDefault());
      badge.addEventListener("click", () => {
        clearHover();
        openForm({
          anchor: toViewport(pin.rect, pin.isFixed),
          comment: pin.comment,
          onDelete: () => post({ id: pin.id, type: "delete" }),
          onSave: (comment) => {
            post({ comment, id: pin.id, type: "update" });
            return "done";
          },
        });
      });
    }
  };
  const onScroll = function onScroll() {
    if (frame) {
      return;
    }
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      renderPins();
    });
  };
  const setMode = (on: boolean) => {
    modeOn = on;
    if (on) {
      syncHost(true);
    }
    if (on && !layer) {
      layer = element("div", "layer");
      pinsLayer.before(layer);
      layer.addEventListener("pointermove", onPointerMove);
      layer.addEventListener("pointerdown", onPointerDown);
      layer.addEventListener("pointerup", onPointerUp);
      layer.addEventListener("pointerleave", () => {
        if (!pointerStart) {
          clearHover();
        }
      });
      layer.addEventListener("click", (event) => event.preventDefault());
      layer.addEventListener("contextmenu", (event) => event.preventDefault());
    } else if (!on && layer) {
      layer.remove();
      layer = null;
      clearHover();
      dragBox?.remove();
      dragBox = null;
      pointerStart = null;
      if (form && form === pendingSave) {
        form.close();
      }
    }
    if (!on) {
      syncHost();
    }
  };
  const onKey = function onKey(event: KeyboardEvent) {
    if (form && isHostFocused()) {
      event.stopImmediatePropagation();
      if (event.type !== "keydown" || event.isComposing) {
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        form.submit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        form.dismiss();
      }
      return;
    }
    if (form && event.type === "keydown" && !event.isComposing && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      form.dismiss();
      return;
    }
    if (event.type !== "keydown" || event.key !== "Escape" || !modeOn || form) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    setMode(false);
    post({ on: false, type: "mode" });
  };
  const onFocus = function onFocus(event: FocusEvent) {
    const targetsHost =
      event.target === host ||
      (typeof event.composedPath === "function" && event.composedPath().includes(host));
    if (
      (event.type === "focusin" && targetsHost) ||
      (event.type === "focusout" && event.relatedTarget === host)
    ) {
      event.stopImmediatePropagation();
    }
  };
  const onToggle = function onToggle(event: Event) {
    if (syncingHost || event.target === host || hidden) {
      return;
    }
    if (
      (event as Event & { newState?: string }).newState === "open" &&
      (modeOn || form !== null || pins.length > 0)
    ) {
      syncHost(true);
    }
  };
  const onClose = function onClose(event: Event) {
    if (syncingHost || event.target === host) {
      return;
    }
    if (modeOn || form !== null) {
      syncHost();
    }
  };
  const keyEvents = ["keydown", "keyup", "keypress"] as const;
  for (const type of [
    "pointerdown",
    "pointerup",
    "pointermove",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "contextmenu",
    "input",
    "focusin",
    "wheel",
  ]) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }
  win.addEventListener("scroll", onScroll, { capture: true, passive: true });
  win.addEventListener("resize", onScroll, { passive: true });
  win.addEventListener("focusin", onFocus, true);
  win.addEventListener("focusout", onFocus, true);
  win.addEventListener("toggle", onToggle, true);
  win.addEventListener("close", onClose, true);
  for (const type of keyEvents) {
    win.addEventListener(type, onKey, true);
  }
  const api: AnnotatorApi = {
    async hide() {
      hidden = true;
      syncHost();
      host.style.visibility = "hidden";
      const { promise, resolve } = Promise.withResolvers<undefined>();
      win.requestAnimationFrame(() => {
        win.requestAnimationFrame(() => {
          resolve(undefined);
        });
      });
      await promise;
    },
    ping() {
      syncHost();
    },
    saveFailed(message) {
      pendingSave?.showError(message);
      pendingSave = null;
    },
    saved() {
      pendingSave?.close();
    },
    setMode,
    setPins(next) {
      pins = next;
      syncHost(next.length > 0);
      renderPins();
    },
    setTheme(theme) {
      for (const [key, value] of Object.entries(theme)) {
        if (value) {
          host.style.setProperty(`--bba-${key}`, value);
        } else {
          host.style.removeProperty(`--bba-${key}`);
        }
      }
    },
    show() {
      hidden = false;
      host.style.visibility = "visible";
      syncHost(true);
    },
    teardown() {
      observer?.disconnect();
      observing = false;
      if (frame) {
        win.cancelAnimationFrame(frame);
      }
      win.removeEventListener("scroll", onScroll, { capture: true });
      win.removeEventListener("resize", onScroll);
      win.removeEventListener("focusin", onFocus, true);
      win.removeEventListener("focusout", onFocus, true);
      win.removeEventListener("toggle", onToggle, true);
      win.removeEventListener("close", onClose, true);
      for (const type of keyEvents) {
        win.removeEventListener(type, onKey, true);
      }
      host.remove();
      if (win.__bbBrowserAnnotate === api) {
        delete win.__bbBrowserAnnotate;
      }
    },
  };
  win.__bbBrowserAnnotate = api;
  return api;
};
