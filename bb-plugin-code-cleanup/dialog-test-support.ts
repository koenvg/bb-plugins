import { beforeAll } from "vitest";

const showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
};

const close = function close(this: HTMLDialogElement) {
  this.removeAttribute("open");
};

// jsdom does not implement native modality. Browser checks must verify focus containment/inertness.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = close;
});

export const lastPromptCall = <T extends { method: string }>(
  calls: readonly T[],
): T | undefined => {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call.method === "setPrompt") {
      return call;
    }
  }
  return undefined;
};
