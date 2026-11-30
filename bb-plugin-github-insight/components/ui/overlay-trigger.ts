import type { MouseEvent } from "react";
import { cn } from "../../lib/utils";

const OVERLAY_TRIGGER_CLASS_NAME = "select-none";

type OverlayTriggerClassNameResolver = (className?: string) => string;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export const getOverlayTriggerClassName: OverlayTriggerClassNameResolver = (className) =>
  cn(OVERLAY_TRIGGER_CLASS_NAME, className);

const isKeyboardInputElement = function isKeyboardInputElement(
  element: Element,
): element is HTMLElement {
  if (element instanceof HTMLTextAreaElement) {
    return true;
  }
  if (element instanceof HTMLInputElement) {
    return !element.disabled && !element.readOnly && !NON_TEXT_INPUT_TYPES.has(element.type);
  }
  if (!(element instanceof HTMLElement)) {
    return false;
  }

  return element.isContentEditable || element.closest("[contenteditable='true']") !== null;
};

export const blurActiveKeyboardInputWithin = function blurActiveKeyboardInputWithin(
  container: Element | null,
): void {
  if (typeof document === "undefined") {
    return;
  }

  const activeElement = document.activeElement;
  if (!activeElement || !isKeyboardInputElement(activeElement)) {
    return;
  }
  if (container !== null && !container.contains(activeElement)) {
    return;
  }

  activeElement.blur();
};

export const blurActiveKeyboardInputBeforeOverlayOpen =
  function blurActiveKeyboardInputBeforeOverlayOpen(): void {
    blurActiveKeyboardInputWithin(null);
  };

export const blurActiveKeyboardInputBeforeOverlayClose =
  function blurActiveKeyboardInputBeforeOverlayClose(): void {
    blurActiveKeyboardInputWithin(null);
  };

export const preventOverlayTriggerSelection = function preventOverlayTriggerSelection(
  event: MouseEvent,
): void {
  event.preventDefault();
};

let lastInputModality: "pointer" | "keyboard" = "pointer";

if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    () => {
      lastInputModality = "keyboard";
    },
    { capture: true },
  );
  document.addEventListener(
    "pointerdown",
    () => {
      lastInputModality = "pointer";
    },
    { capture: true },
  );
}

export const isLastInputKeyboard = function isLastInputKeyboard(): boolean {
  return lastInputModality === "keyboard";
};
