import { Extension, getHTMLFromFragment, InputRule, Node } from "@tiptap/core";
import type { Attributes, Extensions, NodeConfig } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Link } from "@tiptap/extension-link";
import { Image } from "@tiptap/extension-image";
import { TaskList } from "@tiptap/extension-task-list";
import { TaskItem } from "@tiptap/extension-task-item";
import { Placeholder } from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import { Markdown } from "tiptap-markdown";
import type { MarkdownStorage } from "tiptap-markdown";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Fragment } from "@tiptap/pm/model";
import type { DOMOutputSpec, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Suggestion } from "@tiptap/suggestion";
import type { SuggestionProps } from "@tiptap/suggestion";
import type { IconSvgElement } from "@hugeicons/react";
import BubbleChatIcon from "@hugeicons/core-free-icons/BubbleChatIcon";

declare module "@tiptap/core" {
  interface Storage {
    markdown: MarkdownStorage;
  }
}

export type MentionItem =
  | { type: "task"; id: string; key: string; title: string }
  | { type: "thread"; id: string; title: string };

const MENTION_SCHEME = "bbtask://";
const THREAD_MENTION_SCHEME = "bbthread://";

const SVG_NS = "http://www.w3.org/2000/svg";

const svgSpecAttributes = function svgSpecAttributes(
  attrs: Record<string, string | number>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "key") {
      continue;
    }
    out[key.replaceAll(/[A-Z]/gu, (char) => `-${char.toLowerCase()}`)] = String(value);
  }
  return out;
};

const mentionIconSpec = function mentionIconSpec(icon: IconSvgElement): DOMOutputSpec {
  return [
    `${SVG_NS} svg`,
    {
      "aria-hidden": "true",
      class: "bb-tasks-mention-icon",
      fill: "none",
      viewBox: "0 0 24 24",
    },
    ...icon.map(([tag, attrs]): DOMOutputSpec => [`${SVG_NS} ${tag}`, svgSpecAttributes(attrs)]),
  ];
};

const TightTaskList = TaskList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      tight: {
        default: true,
        parseHTML: (element) =>
          element.matches('[data-tight="true"]') || !element.querySelector("p"),
        renderHTML: (attributes) => ({
          "data-tight": attributes.tight ? "true" : null,
        }),
      },
    };
  },
});

const MarkdownTaskInput = Extension.create({
  addInputRules() {
    return [
      new InputRule({
        find: /^\s*\[(?<mark>[ xX]?)\]\s$/u,
        handler: ({ range, match, chain }) => {
          const commands = chain().deleteRange(range).toggleTaskList();
          if (/[xX]/u.test(match[1] ?? "")) {
            commands.updateAttributes("taskItem", { checked: true });
          }
          commands.run();
        },
      }),
    ];
  },
  name: "markdownTaskInput",
  priority: 200,
});

interface TableMarkdownState {
  out: string;
  inTable: boolean;
  write: (value: string) => void;
  ensureNewLine: () => void;
  closeBlock: (node: ProseMirrorNode) => void;
  render: (node: ProseMirrorNode, parent: ProseMirrorNode, index: number) => void;
  renderInline: (node: ProseMirrorNode) => void;
}

const tableChildren = function tableChildren(node: ProseMirrorNode): readonly ProseMirrorNode[] {
  return node.content.content;
};

const hasMergedCell = function hasMergedCell(node: ProseMirrorNode): boolean {
  return node.attrs.colspan > 1 || node.attrs.rowspan > 1;
};

const isMarkdownTable = function isMarkdownTable(node: ProseMirrorNode): boolean {
  const [header, ...body] = tableChildren(node);
  if (!header) {
    return false;
  }
  if (
    tableChildren(header).some(
      (cell) => cell.type.name !== "tableHeader" || hasMergedCell(cell) || cell.childCount > 1,
    )
  ) {
    return false;
  }
  return !body.some((row) =>
    tableChildren(row).some(
      (cell) => cell.type.name === "tableHeader" || hasMergedCell(cell) || cell.childCount > 1,
    ),
  );
};

const renderTableCell = function renderTableCell(
  state: TableMarkdownState,
  cell: ProseMirrorNode,
): void {
  const content = cell.firstChild;
  if (!content) {
    return;
  }
  const start = state.out.length;
  if (content.type.name === "image") {
    state.render(content, cell, 0);
  } else if (content.childCount > 0) {
    state.renderInline(content);
  }
  state.out = state.out.slice(0, start) + state.out.slice(start).replaceAll("|", "\\|");
};

const MarkdownTable = Table.extend({
  addStorage() {
    return {
      markdown: {
        parse: {},
        serialize(state: TableMarkdownState, node: ProseMirrorNode) {
          if (!isMarkdownTable(node)) {
            state.write(getHTMLFromFragment(Fragment.from(node), node.type.schema));
            state.closeBlock(node);
            return;
          }

          state.inTable = true;
          for (const [rowIndex, row] of tableChildren(node).entries()) {
            state.write("| ");
            for (const [cellIndex, cell] of tableChildren(row).entries()) {
              if (cellIndex > 0) {
                state.write(" | ");
              }
              renderTableCell(state, cell);
            }
            state.write(" |");
            state.ensureNewLine();
            if (rowIndex === 0) {
              state.write(`| ${Array.from({ length: row.childCount }, () => "---").join(" | ")} |`);
              state.ensureNewLine();
            }
          }
          state.closeBlock(node);
          state.inTable = false;
        },
      },
    };
  },
});

const omitCellAlignment: Pick<NodeConfig, "addAttributes"> = {
  addAttributes() {
    const attributes: Attributes = { ...this.parent?.() };
    delete attributes.align;
    return attributes;
  },
};

const createMentionNode = function createMentionNode({
  name,
  idAttribute,
  dataAttribute,
  scheme,
  className,
  role,
  icon,
}: {
  name: string;
  idAttribute: "key" | "threadId";
  dataAttribute: string;
  scheme: string;
  className: string;
  role?: string;
  icon?: IconSvgElement;
}) {
  return Node.create({
    addAttributes() {
      return {
        [idAttribute]: { default: "" },
        label: { default: "" },
      };
    },
    addStorage() {
      return {
        markdown: {
          serialize(
            state: { write: (value: string) => void },
            node: { attrs: Record<string, string> },
          ) {
            const id = node.attrs[idAttribute];
            state.write(`[${node.attrs.label || id}](${scheme}${id})`);
          },
        },
      };
    },
    atom: true,
    group: "inline",
    inline: true,
    name,
    parseHTML() {
      return [
        {
          getAttrs: (element) => {
            const id = element.getAttribute(dataAttribute) ?? "";
            return id ? { [idAttribute]: id, label: element.textContent || id } : false;
          },
          tag: `span[${dataAttribute}]`,
        },
        {
          getAttrs: (element) => {
            const href = element.getAttribute("href") ?? "";
            const id = href.slice(scheme.length);
            return id ? { [idAttribute]: id, label: element.textContent || id } : false;
          },
          priority: 100,
          tag: `a[href^="${scheme}"]`,
        },
      ];
    },
    renderHTML({ node }) {
      const id = String(node.attrs[idAttribute]);
      return [
        "span",
        { [dataAttribute]: id, class: className, ...(role ? { role } : {}) },
        ...(icon ? [mentionIconSpec(icon)] : []),
        String(node.attrs.label || id),
      ];
    },
    renderText({ node }) {
      return String(node.attrs.label || node.attrs[idAttribute]);
    },
    selectable: true,
  });
};

const TaskMention = createMentionNode({
  className: "bb-tasks-mention",
  dataAttribute: "data-task-mention",
  idAttribute: "key",
  name: "taskMention",
  scheme: MENTION_SCHEME,
});

const ThreadMention = createMentionNode({
  className: "bb-tasks-mention bb-tasks-thread-mention",
  dataAttribute: "data-thread-mention",
  icon: BubbleChatIcon,
  idAttribute: "threadId",
  name: "threadMention",
  role: "link",
  scheme: THREAD_MENTION_SCHEME,
});

const TrailingParagraph = Extension.create({
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        appendTransaction: (_transactions, _oldState, newState) => {
          if (!editor.isEditable) {
            return null;
          }
          const last = newState.doc.lastChild;
          const { paragraph } = newState.schema.nodes;
          if (!paragraph || !last || !last.type.isLeaf) {
            return null;
          }
          return newState.tr.insert(newState.doc.content.size, paragraph.create());
        },
        key: new PluginKey("trailingParagraph"),
      }),
    ];
  },
  name: "trailingParagraph",
});

export interface MentionSuggestionHandle {
  getItems: (query: string) => Promise<MentionItem[]>;
  onChange: (props: SuggestionProps<MentionItem, MentionItem>) => void;
  onExit: () => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
}

const MentionSuggestion = Extension.create<{
  handle: MentionSuggestionHandle | null;
}>({
  addOptions() {
    return { handle: null };
  },
  addProseMirrorPlugins() {
    const { handle } = this.options;
    if (!handle) {
      return [];
    }
    return [
      Suggestion<MentionItem, MentionItem>({
        char: "@",
        command: ({ editor, range, props }) => {
          const node =
            props.type === "thread"
              ? {
                  attrs: { label: props.title, threadId: props.id },
                  type: ThreadMention.name,
                }
              : {
                  attrs: { key: props.key, label: props.key },
                  type: TaskMention.name,
                };
          editor
            .chain()
            .focus()
            .insertContentAt(range, [node, { text: " ", type: "text" }])
            .run();
        },
        editor: this.editor,
        items: ({ query }) => handle.getItems(query),
        pluginKey: new PluginKey("taskMentionSuggestion"),
        render: () => ({
          onExit: () => handle.onExit(),
          onKeyDown: (props) => handle.onKeyDown(props.event),
          onStart: (props) => handle.onChange(props),
          onUpdate: (props) => handle.onChange(props),
        }),
      }),
    ];
  },
  name: "taskMentionSuggestion",
});

export const createEditorExtensions = function createEditorExtensions(options?: {
  placeholder?: () => string;
  mentionHandle?: MentionSuggestionHandle;
}): Extensions {
  return [
    StarterKit.configure({ link: false, listKeymap: false, trailingNode: false, underline: false }),
    Link.configure({ autolink: true, openOnClick: false }),
    Image.configure({ allowBase64: false }),
    TightTaskList,
    TaskItem.configure({ nested: true }),
    MarkdownTable.configure({ renderWrapper: true }),
    TableRow,
    TableHeader.extend(omitCellAlignment),
    TableCell.extend(omitCellAlignment),
    MarkdownTaskInput,
    TaskMention,
    ThreadMention,
    TrailingParagraph,
    MentionSuggestion.configure({
      handle: options?.mentionHandle ?? null,
    }),
    Placeholder.configure({
      placeholder: () => options?.placeholder?.() ?? "",
    }),
    Markdown.configure({
      bulletListMarker: "-",
      html: true,
      linkify: true,
      tightLists: true,
      transformPastedText: true,
    }),
  ];
};
