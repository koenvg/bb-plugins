const PIN_SETTLE_MS = 1000;
const POINTER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown"] as const;

export interface PinTarget {
  element: HTMLElement;
  inset: number;
}

export const offsetFromTop = function offsetFromTop(
  area: HTMLElement,
  { element, inset }: PinTarget,
): number {
  return element.getBoundingClientRect().top - area.getBoundingClientRect().top - inset;
};

export const pinToTop = function pinToTop(
  area: HTMLElement,
  content: HTMLElement | null,
  target: () => PinTarget | null,
  onStop: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let observer: ResizeObserver | null = null;

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearTimeout(timer);
    observer?.disconnect();
    observer = null;
    for (const event of POINTER_SCROLL_EVENTS) {
      area.removeEventListener(event, stop);
    }
    document.removeEventListener("keydown", stop);
    onStop();
  };

  const align = () => {
    if (stopped) {
      return;
    }
    const pinned = target();
    if (pinned === null || !pinned.element.isConnected) {
      return stop();
    }
    area.scrollTop += offsetFromTop(area, pinned);
  };

  timer = setTimeout(stop, PIN_SETTLE_MS);
  observer = new ResizeObserver(() => {
    align();
    clearTimeout(timer);
    timer = setTimeout(stop, PIN_SETTLE_MS);
  });
  if (content !== null) {
    observer.observe(content);
  }
  for (const event of POINTER_SCROLL_EVENTS) {
    area.addEventListener(event, stop, { passive: true });
  }
  document.addEventListener("keydown", stop);
  align();
  return stop;
};
