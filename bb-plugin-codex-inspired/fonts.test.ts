import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("themes/codex-inspired.css", import.meta.url), "utf-8");
const readingScopes =
  ":is([data-message-column] [data-markdown-preview], .markdown-reader .mr-prose, .pi-subagents .pi-subagents-prose)";
const inlineCodeScopes =
  ":is([data-timeline-row-list] [data-message-column] [data-markdown-preview], [data-message-column] [data-markdown-preview], .markdown-reader .mr-prose, .pi-subagents .pi-subagents-prose)";

const declaration = function declaration(selector: string): string {
  const normalized = css
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/\(\s+/gu, "(")
    .replaceAll(/\s+\)/gu, ")");
  const start = normalized.indexOf(selector.replaceAll(/\s+/gu, " "));
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return normalized.slice(start, normalized.indexOf("}", start) + 1);
};

describe("Georgia reading typography and inline code", () => {
  it("uses system fonts with no embedded faces, downloads, or Libron leftovers", () => {
    expect(css).not.toContain("@font-face");
    expect(css).not.toContain("data:font/");
    expect(css).not.toMatch(/url\(["']?https?:/u);
    expect(css).not.toContain("Libron");
    expect(css.length).toBeLessThanOrEqual(256_000);
    expect(existsSync(new URL("themes/libron", import.meta.url))).toBe(false);
  });

  it("scopes Georgia to chat Markdown, Markdown Reader prose, and subagent prose", () => {
    const reading = declaration("[data-message-column] [data-markdown-preview],");
    expect(reading).toContain(".markdown-reader .mr-prose");
    expect(reading).toContain(".pi-subagents .pi-subagents-prose");
    expect(reading).toContain('font-family: Georgia, "Times New Roman", serif;');
    expect(reading).not.toContain("--font-sans:");
    expect(reading).not.toContain("font-size:");
    expect(reading).not.toContain("line-height:");
    expect(css).not.toContain(".mr-raw");
    expect(declaration('[data-sidebar="sidebar"] {')).toContain('"Inter Variable", Inter');
    expect(declaration('form[data-promptbox] [contenteditable="true"] {')).toContain(
      "font-family: var(--font-sans);",
    );
  });

  it("keeps controls sans and code monospaced inside reading surfaces", () => {
    expect(declaration(`${readingScopes} :is(button`)).toContain("font-family: var(--font-sans);");
    expect(declaration(`${readingScopes} :is(code`)).toContain("font-family: var(--font-mono);");
  });

  it("widens the chat stream and composer together to 960px across scroll states", () => {
    const column = declaration(
      ":is([data-page-scroll-viewport] > * > :has([data-timeline-row-list]), [data-page-scroll-viewport] [data-scroll-footer] .chat-prompt-box) {",
    );
    expect(column).toContain("max-width: 960px;");
    expect(css).not.toContain("[data-scroll-attached]");
  });

  it("shares chat reading size with the subagent prose surface", () => {
    const size = declaration(".pi-subagents .pi-subagents-prose,");
    expect(size).toContain("font-size: 1.0625rem;");
    expect(size).toContain("line-height: 1.65;");
    expect(size).toContain("text-rendering: optimizeLegibility;");
    expect(size).not.toContain("antialiased");
  });

  it("styles inline code compactly without restyling pre blocks or link colors", () => {
    const inlineCode = declaration(`:root ${inlineCodeScopes} :not(pre) > code:not(pre code) {`);
    expect(inlineCode).toContain("font-size: 0.83em;");
    expect(inlineCode).toContain("font-weight: 500;");
    expect(inlineCode).toContain("line-height: inherit;");
    expect(inlineCode).toContain("padding: 1.5px 5px;");
    expect(inlineCode).toContain("border-radius: 4px;");
    expect(inlineCode).toContain(
      "background: color-mix(in oklch, var(--muted) 92%, var(--canvas));",
    );
    expect(inlineCode).toContain("border: 1px solid var(--border-hairline);");
    expect(inlineCode).not.toContain("color:");
  });
});
