import { afterEach, beforeEach, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { requireFixtureValue } from "./require-fixture-value.test-support.js";

let restore = () => {
  // Replaced in beforeEach once spies are installed.
};
beforeEach(() => {
  const bounds = {
    bottom: 240,
    height: 240,
    left: 0,
    right: 960,
    toJSON() {
      // Unused DOMRect serializer stub.
    },
    top: 0,
    width: 960,
    x: 0,
    y: 0,
  };
  const html = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(bounds);
  const svg = vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockReturnValue(bounds);
  const width = requireFixtureValue(Object.getOwnPropertyDescriptor(window, "innerWidth"));
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 2400 });
  restore = () => {
    html.mockRestore();
    svg.mockRestore();
    Object.defineProperty(window, "innerWidth", width);
  };
});
afterEach(() => restore());
export const queryReadout = function queryReadout() {
  return document.querySelector<HTMLElement>(".live-output-rate-tooltip:not([hidden])");
};
export const readout = function readout() {
  const element = queryReadout();
  if (!element) {
    throw new Error("Expected visible native output readout");
  }
  return element;
};
export const move = function move(chart: Element, options: { clientX: number; clientY?: number }) {
  fireEvent(chart, new MouseEvent("pointermove", { bubbles: true, clientY: 110, ...options }));
};
export const leave = function leave(chart: Element) {
  fireEvent(
    requireFixtureValue(chart.parentElement),
    new MouseEvent("mouseleave", { bubbles: false }),
  );
};
