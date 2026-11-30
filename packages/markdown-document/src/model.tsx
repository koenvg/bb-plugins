import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import GithubSlugger from "github-slugger";
import { visit } from "unist-util-visit";
import type { Element as HastElement, Root, RootContent } from "hast";
import type { ReactNode } from "react";
import { createSourceLines } from "./source-lines.js";
import type { SourceLines } from "./source-lines.js";
import {
  DestinationLink,
  DestinationImage,
  MAX_DESTINATIONS,
  MAX_IMAGES,
  checkedDestination,
  destinationKey,
} from "./destinations.js";
import type { DestinationRequest } from "./destinations.js";
import { boundedCode } from "./code.js";

export interface DocumentHeading {
  readonly level: number;
  readonly text: string;
  readonly fragment: string;
  readonly id: string;
  readonly line: number;
}
export interface DocumentModel {
  readonly content: ReactNode;
  readonly namespace: string;
  readonly headings: readonly DocumentHeading[];
  readonly sourceLines: SourceLines;
  readonly requests: readonly DestinationRequest[];
  readonly fragmentTarget: (fragment: string) => string | null;
}

const headingText = function headingText(node: RootContent): string {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type !== "element") {
    return "";
  }
  if (node.tagName === "img") {
    return String(node.properties.alt || "Image");
  }
  return node.children.map(headingText).join("");
};

const containsImage = function containsImage(node: RootContent): boolean {
  return node.type === "element" && (node.tagName === "img" || node.children.some(containsImage));
};
/** Namespace parser-generated IDs and their references before source heading IDs
 * are assigned. Passive footnotes retain reader-local accessibility descriptions. */
const scopeGeneratedIds = function scopeGeneratedIds(tree: Root, namespace: string) {
  const ids = new Map<string, string>();
  visit(tree, "element", (node) => {
    if (node.properties.id) {
      ids.set(String(node.properties.id), `${namespace}-generated-${ids.size}`);
    }
  });
  visit(tree, "element", (node) => {
    const { properties } = node;
    if (properties.id) {
      properties.id = ids.get(String(properties.id));
    }
    if (properties.ariaDescribedBy) {
      const references = Array.isArray(properties.ariaDescribedBy)
        ? properties.ariaDescribedBy
        : String(properties.ariaDescribedBy).split(" ");
      properties.ariaDescribedBy = references.map((id) => ids.get(String(id)) ?? id);
    }
    const { href } = properties;
    if (
      typeof href === "string" &&
      href.startsWith("#") &&
      ids.has(href.slice(1)) &&
      (properties.dataFootnoteRef !== undefined || properties.dataFootnoteBackref !== undefined)
    ) {
      properties.href = `#${ids.get(href.slice(1))}`;
    }
  });
  return ids;
};

let modelSequence = 0;
export const createDocumentModel = function createDocumentModel(
  text: string,
  namespace: string,
): DocumentModel {
  const headings: DocumentHeading[] = [];
  const fragments = new Map<string, string>();
  const used = new Map<string, number>();
  const legacySlugger = new GithubSlugger();
  const scope = `${namespace.replaceAll(/[^\w-]/gu, (unit) => "-".repeat(unit.length))}-${(modelSequence += 1)}`;
  const requests: DestinationRequest[] = [];
  const requested = new Set<string>();
  const fragmentTarget = (fragment: string) => {
    if (!fragment.startsWith("#")) {
      return null;
    }
    try {
      return fragments.get(decodeURIComponent(fragment.slice(1)).normalize("NFC")) ?? null;
    } catch {
      return null;
    }
  };
  const components: Components = {
    a: ({
      node,
      href = "",
      children,
      id,
      title,
      "aria-describedby": description,
      "aria-label": label,
    }) => {
      const imageLink = node && containsImage(node);
      const destinationLink = (
        <DestinationLink
          url={href}
          fragmentTarget={fragmentTarget}
          id={imageLink ? undefined : id}
          title={title}
          aria-describedby={description}
          aria-label={imageLink ? undefined : label}
        >
          {imageLink
            ? `Open linked destination: ${headingText(node).replaceAll(/\s+/gu, " ").trim() || "Image"}`
            : children}
        </DestinationLink>
      );
      return imageLink ? (
        <span id={id} className="mr-image-link">
          {children} {destinationLink}
        </span>
      ) : (
        destinationLink
      );
    },
    img: ({ src = "", alt, title }) => <DestinationImage url={src} alt={alt} title={title} />,
    pre: ({ children }) => <pre aria-label="Code block">{children}</pre>,
    table: ({ children }) => (
      <section className="mr-table-scroll" aria-label="Markdown table">
        <table>{children}</table>
      </section>
    ),
  };
  const collectHeadings = function collectHeadings() {
    return (tree: Root) => {
      const generated = scopeGeneratedIds(tree, scope);
      for (const [original, id] of generated) {
        fragments.set(original, id);
        fragments.set(id, id);
      }
      visit(tree, "element", (node: HastElement) => {
        if (node.properties.id) {
          node.properties.tabIndex = -1;
        }
        const url = (() => {
          if (node.tagName === "a") {
            return node.properties.href;
          }
          if (node.tagName === "img") {
            return node.properties.src;
          }
          return null;
        })();
        if (
          typeof url === "string" &&
          !url.startsWith("#") &&
          checkedDestination(url, node.tagName === "img")
        ) {
          const request = Object.freeze({ image: node.tagName === "img", url });
          const key = destinationKey(request);
          if (
            !requested.has(key) &&
            requests.length < MAX_DESTINATIONS &&
            (!request.image || requests.filter((r) => r.image).length < MAX_IMAGES)
          ) {
            requested.add(key);
            requests.push(request);
          }
        }
        // Only source-backed headings belong in the document outline. The parser
        // also emits a positionless accessibility label for used footnotes.
        if (!/^h[1-6]$/u.test(node.tagName) || !node.position) {
          return;
        }
        const label = headingText(node).normalize("NFC").replaceAll(/\s+/gu, " ").trim();
        const base =
          label
            .toLowerCase()
            .replaceAll(/[^\p{L}\p{N}\p{M}_\s-]/gu, "")
            .replaceAll(/\s+/gu, "-") || "section";
        let fragment = base;
        let suffix = used.get(base) ?? 1;
        while (used.has(fragment)) {
          fragment = `${base}-${suffix}`;
          suffix += 1;
        }
        used.set(base, suffix);
        used.set(fragment, 1);
        const id = `${scope}-heading-${fragment}`;
        node.properties.id = id;
        node.properties.tabIndex = -1;
        fragments.set(fragment, id);
        const legacy = legacySlugger.slug(headingText(node)).normalize("NFC");
        if (!fragments.has(legacy)) {
          fragments.set(legacy, id);
        }
        headings.push({
          fragment,
          id,
          level: Number(node.tagName[1]),
          line: node.position.start.line,
          text: label,
        });
      });
    };
  };
  const content = /^(?:\uFEFF)?[ \t\r\n]*$/u.test(text)
    ? null
    : Markdown({
        children: text,
        components,
        rehypePlugins: [collectHeadings, boundedCode],
        remarkPlugins: [remarkGfm, remarkFrontmatter],
        skipHtml: true,
        urlTransform: (url) => url,
      });
  return Object.freeze({
    content,
    fragmentTarget,
    headings: Object.freeze(headings.map((h) => Object.freeze(h))),
    namespace,
    requests: Object.freeze(requests),
    sourceLines: createSourceLines(text),
  });
};
