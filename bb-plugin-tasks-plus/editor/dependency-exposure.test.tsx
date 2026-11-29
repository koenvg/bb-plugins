// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { cleanup, render, waitFor } from "@testing-library/react";
import { Editor, mergeAttributes } from "@tiptap/core";
import { DOMSerializer, Schema } from "@tiptap/pm/model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorExtensions } from "./extensions";
import { TasksEditor } from "./tasks-editor";

afterEach(cleanup);

const expectNoInjectedAttributes = function expectNoInjectedAttributes(surface: Element): void {
  expect(
    surface.querySelector("[onerror], [onclick], [data-inherited-canary], [__proto__]"),
  ).toBeNull();
};

describe("Tiptap advisory input boundaries", () => {
  it("keeps JSON-origin prototype attributes out of DOM serialization", () => {
    const malicious = JSON.parse(
      '{"__proto__":{"data-inherited-canary":"injected","src":"x-invalid://canary","onerror":"alert(1)"}}',
    );
    // Cover both copying into an empty result and merging between ordinary attributes.
    for (const attributes of [
      mergeAttributes(malicious),
      mergeAttributes({ alt: "kept" }, malicious, { title: "kept" }),
    ]) {
      expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
      expect(attributes["data-inherited-canary"]).toBeUndefined();
      expect(attributes.src).toBeUndefined();
      expect(attributes.onerror).toBeUndefined();

      const schema = new Schema({
        nodes: {
          doc: { content: "image" },
          image: { toDOM: () => ["img", attributes] },
          text: {},
        },
      });
      const fragment = DOMSerializer.fromSchema(schema).serializeFragment(
        schema.node("doc", null, [schema.node("image")]).content,
      );
      const image = fragment.firstChild as HTMLImageElement;
      expect(image.getAttribute("data-inherited-canary")).toBeNull();
      expect(image.getAttribute("src")).toBeNull();
      expect(image.getAttribute("onerror")).toBeNull();
      expect(image.getAttribute("alt")).toBe(attributes.alt ?? null);
    }
  });

  const html =
    '<img src="https://example.com/image.png" alt="kept" onerror="alert(1)" __proto__="injected" data-inherited-canary="injected">';

  it("discards unknown attributes when Tasks loads and replaces Markdown with raw HTML", async () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<TasksEditor value={html} onChange={onChange} />);
    const surface = container.querySelector(".tiptap") ?? missingValue("Expected a non-null value");
    expect(surface.querySelector("img")?.getAttribute("alt")).toBe("kept");
    expectNoInjectedAttributes(surface);

    rerender(<TasksEditor value={html.replace("kept", "replaced")} onChange={onChange} />);
    await waitFor(() => {
      expect(surface.querySelector("img")?.getAttribute("alt")).toBe("replaced");
    });
    expectNoInjectedAttributes(surface);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("does not pass unknown JSON attributes through the fixed editor schema", () => {
    // Tasks accepts strings, not this JSON. Keep the schema boundary checked too.
    const content = JSON.parse(
      '{"type":"doc","content":[{"type":"image","attrs":{"src":"https://example.com/image.png","alt":"kept","__proto__":{"data-inherited-canary":"injected","onerror":"alert(1)"},"onerror":"alert(1)"}}]}',
    );
    const editor = new Editor({ content, extensions: createEditorExtensions() });
    try {
      expect(editor.view.dom.querySelector("img")?.getAttribute("alt")).toBe("kept");
      expectNoInjectedAttributes(editor.view.dom);
      expect(editor.getHTML()).not.toContain("injected");
    } finally {
      editor.destroy();
    }
  });
});
