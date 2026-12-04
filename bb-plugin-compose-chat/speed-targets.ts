export interface SpeedTarget {
  id: number;
  frame: HTMLElement;
  mode: "Fast" | "Ultrafast";
  left: number;
  top: number;
  width: number;
  height: number;
  radius: number;
  cornerAngle: number;
  theme: "light" | "dark";
  visible: boolean;
  clip: string;
}

const margin = 64;
export const speedLayerMargin = margin;
const owned = "[data-compose-speed-owned]";
const surfaceColors = new Map<string, boolean>();

const lightSurface = function lightSurface(element: HTMLElement): boolean {
  const color = getComputedStyle(element).backgroundColor;
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light" || explicit === "dark") {
    return explicit === "light";
  }
  const rgb = color.match(/^rgba?\(\s*(?<red>[\d.]+)[, ]+(?<green>[\d.]+)[, ]+(?<blue>[\d.]+)/u);
  if (rgb) {
    return Number(rgb[1]) * 0.2126 + Number(rgb[2]) * 0.7152 + Number(rgb[3]) * 0.0722 > 160;
  }
  // Chromium computes modern theme colors as oklab/color(). Resolve through CSS,
  // not a theme-name assumption. No host pixels, text or images are read.
  const cached = surfaceColors.get(color);
  if (cached !== undefined) {
    return cached;
  }
  const canvas = document.createElement("canvas");
  canvas.height = 1;
  canvas.width = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return false;
  }
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  const light = r * 0.2126 + g * 0.7152 + b * 0.0722 > 160;
  if (surfaceColors.size >= 16) {
    surfaceColors.clear();
  }
  surfaceColors.set(color, light);
  return light;
};

const speedMode = function speedMode(composer: HTMLElement): SpeedTarget["mode"] | undefined {
  const picker = composer.querySelector('button[aria-label^="Provider, model and reasoning"]');
  const titles = [...(picker?.querySelectorAll("[title]") ?? [])].map((element) =>
    (element.getAttribute("title") ?? "").replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()),
  );
  if (titles.some((title) => title.endsWith("(ultrafast mode)"))) {
    return "Ultrafast";
  }
  if (titles.some((title) => title.endsWith("(fast mode)"))) {
    return "Fast";
  }
  return undefined;
};

const clipFrame = function clipFrame(frame: HTMLElement, style: CSSStyleDeclaration) {
  const clip = { bottom: innerHeight, left: 0, right: innerWidth, top: 0 };
  let opaque = style.opacity !== "0";
  for (let parent = frame.parentElement; parent; parent = parent.parentElement) {
    const css = getComputedStyle(parent);
    if (css.opacity === "0") {
      opaque = false;
    }
    const bounds = parent.getBoundingClientRect();
    if (/auto|scroll|hidden|clip/u.test(css.overflowX)) {
      clip.left = Math.max(clip.left, bounds.left + parent.clientLeft);
      clip.right = Math.min(clip.right, bounds.left + parent.clientLeft + parent.clientWidth);
    }
    if (/auto|scroll|hidden|clip/u.test(css.overflowY)) {
      clip.top = Math.max(clip.top, bounds.top + parent.clientTop);
      clip.bottom = Math.min(clip.bottom, bounds.top + parent.clientTop + parent.clientHeight);
    }
  }
  return { clip, opaque };
};

const inViewport = function inViewport(
  rect: DOMRect,
  bottom: number,
  clip: ReturnType<typeof clipFrame>["clip"],
): boolean {
  return (
    rect.right > clip.left && rect.left < clip.right && bottom > clip.top && rect.top < clip.bottom
  );
};

const joinedNewThreadFooter = function joinedNewThreadFooter(
  form: HTMLElement,
  wrapper: HTMLElement | null,
): HTMLElement | null {
  if (wrapper) {
    return null;
  }
  const sibling = (form.closest<HTMLElement>("[data-composer-box]") ?? form).nextElementSibling;
  return sibling instanceof HTMLElement && sibling.querySelector("[data-promptbox-project-control]")
    ? sibling
    : null;
};

const measureComposer = function measureComposer(
  composer: HTMLElement,
  modal: boolean,
  nodes: Set<Element>,
  idOf: (frame: HTMLElement) => number,
): SpeedTarget | null {
  const mode = speedMode(composer);
  if (mode === undefined) {
    return null;
  }
  const form = composer.querySelector<HTMLElement>("form[data-promptbox]");
  if (!form) {
    return null;
  }
  const wrapper = form.closest<HTMLElement>("[data-follow-up-composer]");
  const frame = wrapper && !Object.hasOwn(form.dataset, "promptboxCompact") ? wrapper : form;
  const style = getComputedStyle(frame);
  const rect = frame.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden") {
    return null;
  }
  nodes.add(frame);
  let { bottom } = rect;
  // BB's new-thread footer is a sibling; its seam is internal to one frame.
  const footer = joinedNewThreadFooter(form, wrapper);
  if (footer) {
    const footerRect = footer.getBoundingClientRect();
    if (Math.abs(footerRect.left - rect.left) < 2 && Math.abs(footerRect.width - rect.width) < 2) {
      bottom = Math.max(bottom, footerRect.bottom);
      nodes.add(footer);
    }
  }
  const { clip, opaque } = clipFrame(frame, style);
  const height = bottom - rect.top;
  const id = idOf(frame);
  const visible =
    opaque && !modal && document.visibilityState !== "hidden" && inViewport(rect, bottom, clip);
  const inset = [
    clip.top - rect.top + margin,
    rect.right + margin - clip.right,
    bottom + margin - clip.bottom,
    clip.left - rect.left + margin,
  ].map((n) => Math.max(0, n));
  return {
    clip: `inset(${inset.join("px ")}px)`,
    cornerAngle: (Math.atan2(rect.width, height) * 180) / Math.PI,
    frame,
    height,
    id,
    left: rect.left,
    mode,
    radius:
      Number(
        style.borderTopLeftRadius.match(
          /^\s*[+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/u,
        )?.[0],
      ) || 14,
    theme: lightSurface(frame) ? "light" : "dark",
    top: rect.top,
    visible,
    width: rect.width,
  };
};

/** Read-only native DOM boundary. No polling, native node moves or style writes. */
export const observeSpeedTargets = function observeSpeedTargets(
  publish: (targets: SpeedTarget[]) => void,
): () => void {
  let disposed = false;
  let scheduled = 0;
  let signature = "";
  let nextId = 0;
  const ids = new WeakMap<HTMLElement, number>();
  const observed = new Set<Element>();
  const resizeRef: { current: ResizeObserver | undefined } = { current: undefined };
  const targetId = function targetId(frame: HTMLElement): number {
    let id = ids.get(frame);
    if (id === undefined) {
      nextId += 1;
      id = nextId;
      ids.set(frame, id);
    }
    return id;
  };

  const reconcile = function reconcile() {
    scheduled = 0;
    if (disposed) {
      return;
    }
    const targets: SpeedTarget[] = [];
    const nodes = new Set<Element>();
    const active = document.documentElement.dataset.composeChat === "active";
    const modal = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
    ].some(
      (el) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden",
    );
    if (active) {
      for (const composer of document.querySelectorAll<HTMLElement>("[data-app-composer]")) {
        const target = measureComposer(composer, modal, nodes, targetId);
        if (target === null) {
          continue;
        }
        targets.push(target);
      }
    }
    for (const node of observed) {
      if (!nodes.has(node)) {
        resizeRef.current?.unobserve(node);
        observed.delete(node);
      }
    }
    for (const node of nodes) {
      if (!observed.has(node)) {
        resizeRef.current?.observe(node);
        observed.add(node);
      }
    }
    const next = JSON.stringify(targets.map(({ frame: _frame, ...target }) => target));
    if (signature !== next) {
      signature = next;
      publish(targets);
    }
  };

  const schedule = function schedule() {
    if (!disposed && !scheduled) {
      scheduled = requestAnimationFrame(reconcile);
    }
  };

  resizeRef.current =
    typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
  const observer = new MutationObserver((records) => {
    if (records.some((r) => !(r.target instanceof Element && r.target.closest(owned)))) {
      schedule();
    }
  });

  observer.observe(document.documentElement, {
    attributeFilter: [
      "title",
      "class",
      "style",
      "hidden",
      "aria-hidden",
      "aria-modal",
      "data-state",
      "data-theme",
      "data-compose-chat",
    ],
    attributes: true,
    childList: true,
    subtree: true,
  });
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  document.addEventListener("visibilitychange", schedule);
  document.addEventListener("transitionend", schedule, true);
  document.addEventListener("animationend", schedule, true);
  reconcile();
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    cancelAnimationFrame(scheduled);
    observer.disconnect();
    resizeRef.current?.disconnect();
    observed.clear();
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    document.removeEventListener("visibilitychange", schedule);
    document.removeEventListener("transitionend", schedule, true);
    document.removeEventListener("animationend", schedule, true);
  };
};
