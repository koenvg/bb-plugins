import { beforeAll } from "vitest";

// jsdom does not implement native modality. Browser checks must verify focus containment/inertness.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute("open");
  };
});

export function lastPromptCall<T extends { method: string }>(calls: readonly T[]): T | undefined {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call.method === "setPrompt") {
      return call;
    }
  }
  return undefined;
}
