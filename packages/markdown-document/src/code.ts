import { refractor } from "refractor/core";
import markup from "refractor/markup";
import css from "refractor/css";
import javascript from "refractor/javascript";
import typescript from "refractor/typescript";
import json from "refractor/json";
import bash from "refractor/bash";
import python from "refractor/python";
import { visit } from "unist-util-visit";
import type { ElementContent, Root } from "hast";

for (const grammar of [markup, css, javascript, typescript, json, bash, python]) {
  refractor.register(grammar);
}

const languages: Readonly<Record<string, string>> = {
  bash: "bash",
  css: "css",
  html: "markup",
  javascript: "javascript",
  js: "javascript",
  json: "json",
  markup: "markup",
  py: "python",
  python: "python",
  sh: "bash",
  shell: "bash",
  ts: "typescript",
  typescript: "typescript",
  xml: "markup",
};
const encoder = new TextEncoder();
const MAX_CODE_BYTES = 20 * 1024;
const MAX_TOKEN_NODES = 16_384;
const MAX_TOKEN_DEPTH = 64;
type PassiveTokens = Readonly<{ nodes: ElementContent[]; text: string }>;

const passiveTokens = function passiveTokens(input: unknown): PassiveTokens {
  let remaining = MAX_TOKEN_NODES;
  const parse = function parse(nodes: unknown, depth: number): PassiveTokens {
    if (!Array.isArray(nodes) || depth > MAX_TOKEN_DEPTH) {
      throw new Error("Invalid token tree");
    }
    let text = "";
    const safe: ElementContent[] = [];
    for (const node of nodes) {
      remaining -= 1;
      if (remaining < 0 || !node || typeof node !== "object") {
        throw new Error("Invalid token");
      }
      if (node.type === "text" && typeof node.value === "string") {
        text += node.value;
        safe.push({ type: "text", value: node.value });
      } else if (node.type === "element" && node.tagName === "span") {
        const children = parse(node.children, depth + 1);
        const classes: unknown = node.properties?.className;
        safe.push({
          children: children.nodes,
          properties: {
            className: Array.isArray(classes)
              ? classes.filter((value) => typeof value === "string" && /^[a-z-]+$/u.test(value))
              : [],
          },
          tagName: "span",
          type: "element",
        });
        text += children.text;
      } else {
        throw new Error("Unexpected syntax node");
      }
    }
    return { nodes: safe, text };
  };
  return parse(input, 0);
};

export const boundedCode = function boundedCode() {
  return (tree: Root) => {
    visit(tree, "element", (node) => {
      if (node.tagName !== "pre" || node.children.length !== 1) {
        return;
      }
      const [code] = node.children;
      if (code?.type !== "element" || code.tagName !== "code" || code.children.length !== 1) {
        return;
      }
      const [value] = code.children;
      if (value?.type !== "text") {
        return;
      }
      const classes = code.properties.className;
      const label = Array.isArray(classes)
        ? classes.find((c) => typeof c === "string" && c.startsWith("language-"))
        : null;
      const name = typeof label === "string" ? label.slice(9).toLowerCase() : "";
      const language = Object.hasOwn(languages, name) ? languages[name] : undefined;
      if (!language || encoder.encode(value.value).byteLength > MAX_CODE_BYTES) {
        return;
      }
      try {
        const tokens = passiveTokens(refractor.highlight(value.value, language).children);
        if (tokens.text === value.value) {
          code.children = tokens.nodes;
        }
      } catch {
        // Leave the original code as plain text if highlighting fails.
      }
    });
  };
};
