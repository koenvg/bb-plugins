import { useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";

export interface ResizeHandleProps {
  className?: string;
  controls?: string;
  label: string;
  max: number;
  min: number;
  missingParentMessage?: string;
  onCommit: (width: number) => void;
  onPreview: (width: number) => void;
  onReset: () => void;
  side: "left" | "right";
  value: number;
}

const BASE_CLASS =
  "absolute inset-y-0 z-10 m-0 border-0 w-1 cursor-col-resize touch-none transition-colors duration-150 hover:bg-ring/40 focus-visible:bg-ring/60 focus-visible:outline-none data-[dragging=true]:bg-ring/60 motion-reduce:transition-none";

const renderedWidth = function renderedWidth(handle: HTMLElement, message: string): number {
  const parent = handle.parentElement;
  if (!parent) {
    throw new Error(message);
  }
  return parent.getBoundingClientRect().width;
};

export const ResizeHandle = ({
  className,
  controls,
  label,
  max,
  min,
  missingParentMessage = "Resize handle has no parent.",
  onCommit,
  onPreview,
  onReset,
  side,
  value,
}: ResizeHandleProps) => {
  const drag = useRef<{ startWidth: number; startX: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const direction = side === "right" ? 1 : -1;

  const onPointerDown = function onPointerDown(event: PointerEvent<HTMLHRElement>) {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startWidth = renderedWidth(event.currentTarget, missingParentMessage);
    drag.current = { startWidth, startX: event.clientX, width: startWidth };
    setDragging(true);
  };

  const onPointerMove = function onPointerMove(event: PointerEvent<HTMLHRElement>) {
    if (drag.current === null) {
      return;
    }
    drag.current.width =
      drag.current.startWidth + direction * (event.clientX - drag.current.startX);
    onPreview(drag.current.width);
  };

  const endDrag = function endDrag() {
    if (drag.current === null) {
      return;
    }
    onCommit(drag.current.width);
    drag.current = null;
    setDragging(false);
  };

  const onKeyDown = function onKeyDown(event: KeyboardEvent<HTMLHRElement>) {
    let step = 0;
    if (event.key === "ArrowRight") {
      step = 10 * direction;
    } else if (event.key === "ArrowLeft") {
      step = -10 * direction;
    }
    if (step === 0) {
      return;
    }
    event.preventDefault();
    onCommit(renderedWidth(event.currentTarget, missingParentMessage) + step);
  };

  const edgeClass = side === "right" ? "-right-0.5" : "-left-0.5";
  const classes = [BASE_CLASS, edgeClass, className].filter(Boolean).join(" ");

  return (
    <hr
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      data-dragging={dragging}
      className={classes}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
};
