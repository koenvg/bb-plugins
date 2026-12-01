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
