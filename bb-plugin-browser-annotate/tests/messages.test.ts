import { describe, expect, it } from "vitest";
import { parsePageMessage } from "../lib/page/messages";

const save = {
  comment: "Too much padding",
  isFixed: false,
  kind: "button",
  rect: { height: 40, width: 100, x: 10, y: 20 },
  scroll: { x: 0, y: 300 },
  type: "save",
  url: "https://example.com/a",
  viewport: { height: 900, width: 1440 },
};

describe("parsePageMessage", () => {
  it("accepts every message type", () => {
    expect(parsePageMessage(save)).toEqual(save);
    expect(parsePageMessage({ comment: "x", id: "a", type: "update" })).toEqual({
      comment: "x",
      id: "a",
      type: "update",
    });
    expect(parsePageMessage({ id: "a", type: "delete" })).toEqual({ id: "a", type: "delete" });
    expect(parsePageMessage({ on: false, type: "mode" })).toEqual({ on: false, type: "mode" });
  });

  it.each([
    ["an unknown type", { type: "navigate", url: "https://evil.example" }],
    ["a non-object", "save"],
    ["a missing rect", { ...save, rect: undefined }],
    ["a string size", { ...save, rect: { ...save.rect, width: "100" } }],
    ["a blank comment", { ...save, comment: "  " }],
    ["a kind with markup", { ...save, kind: "x onerror=alert(1)" }],
    ["a rect outside the viewport", { ...save, rect: { height: 40, width: 100, x: 2000, y: 20 } }],
    ["an empty rect", { ...save, rect: { height: 40, width: 0, x: 10, y: 20 } }],
  ])("rejects %s", (_name, data) => {
    expect(parsePageMessage(data)).toBeNull();
  });

  it("clamps a rect that extends past the viewport", () => {
    const parsed = parsePageMessage({ ...save, rect: { height: 40, width: 100, x: -20, y: 880 } });

    expect(parsed).toMatchObject({ rect: { height: 20, width: 80, x: 0, y: 880 } });
  });
});
