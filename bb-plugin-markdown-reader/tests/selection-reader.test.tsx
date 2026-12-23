import { fail as missingValue } from "node:assert/strict";
import { startTransition, useLayoutEffect, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  installTestPluginRuntime,
  loadPluginApp,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "../app";
import pluginServer from "../server";
import { readResultSchema } from "../source";
import type { ReaderTarget, TextSnapshot } from "../source";
import { SelectionAction } from "../selection";
import { useComposer } from "@get-bb/plugin-sdk/app";
import type { PluginComposerApi, PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  await Array.fromAsync(disposers.splice(0), async (dispose) => {
    await dispose();
  });
});
const target: ReaderTarget = {
  path: "note.md",
  source: { environmentId: null, kind: "workspace", projectId: null, threadId: "owner" },
};
const mount = async function mount(
  selectedTarget = target,
  content = "# Heading\n\nSelected prose.\n",
  draft = "Keep @owner",
) {
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: ({ input }) => Promise.try(() => input),
    pluginId: "markdown-reader",
    sdk: {
      environments: {
        get: () =>
          Promise.try(() => ({
            hostId: "remote",
            id: "env",
            path: "/work",
            projectId: "project",
            status: "ready",
          })),
      },
      files: {
        read: () =>
          Promise.try(() => ({
            content,
            // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
            contentEncoding: "utf8",
            sha256: "hash",
            sizeBytes: new TextEncoder().encode(content).length,
          })),
      },
      threads: {
        get: () => Promise.try(() => ({ environmentId: "env", id: "owner", projectId: "project" })),
        storageLocation: () =>
          Promise.try(() => ({ hostId: "remote", storageRootPath: "/storage" })),
      },
    },
  });
  pluginServer(bb);
  disposers.push(() => harness.lifecycle.dispose());
  const app = await loadPluginApp(pluginApp);
  let api: PluginComposerApi | undefined;
  const Opener = (app.fileOpeners[0] ?? missingValue("Expected app.fileOpeners[0]")).component;
  const ObservedOpener = (props: PluginFileOpenerProps) => {
    const composer = useComposer();
    useLayoutEffect(() => {
      api = composer;
    }, [composer]);
    return <Opener {...props} />;
  };
  const slot = renderSlot(
    { component: ObservedOpener },
    { ...selectedTarget, Original: () => <p>Original</p> },
    {
      composer: {
        attachmentCount: 1,
        attachments: [
          { name: "keep.txt", path: "/uploads/keep.txt", sizeBytes: 4, type: "localFile" },
        ],
        mentions: draft
          ? [{ from: 5, kind: "thread", label: "@owner", threadId: "owner", to: 11 }]
          : [],
        scope: {
          environmentId: null,
          kind: "thread",
          projectId: "proj_1",
          threadId: "destination",
        },
        text: draft,
      },
      rpc: {
        read_document: async (input) =>
          readResultSchema.parse(await harness.behavior.callRpc("read_document", input)),
      },
    },
  );
  await slot.findByRole("heading", { name: "Heading" });
  return { api: api ?? missingValue("Expected api"), harness, slot };
};
const select = function select(
  node: Node,
  start = 0,
  end = (node.textContent ?? missingValue("Expected node.textContent")).length,
) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection() ?? missingValue("Expected window.getSelection()");
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.pointerUp(node.parentElement ?? missingValue("Expected node.parentElement"));
};

it("discards a deferred selection when the destination changes away and back", async () => {
  installTestPluginRuntime();
  const snapshot: TextSnapshot = {
    documentDirectory: "/work",
    documentPath: "/work/note.md",
    hostId: "remote",
    rootPath: "/work",
    sha256: "hash",
    sizeBytes: 15,
    target,
    text: "Selected prose.",
  };
  const append = vi.fn(() => null);
  const Fixture = () => {
    const [draft, setDraft] = useState("a");
    const panel = useRef<HTMLDivElement>(null);
    return (
      <>
        <div ref={panel}>
          <p className="mr-prose">{snapshot.text}</p>
        </div>
        <button
          type="button"
          ref={(button) => {
            if (button && draft === "b") {
              setDraft("a");
            }
          }}
          onClick={() => setDraft("b")}
        >
          Switch draft
        </button>
        <SelectionAction
          panel={panel}
          snapshot={snapshot}
          view="preview"
          destination={{ append, available: true, key: draft }}
          revision={0}
        />
      </>
    );
  };
  const screen = render(<Fixture />);
  const prose = screen.getByText(snapshot.text);
  const range = document.createRange();
  range.selectNodeContents(prose);
  const selection = window.getSelection() ?? missingValue("Expected window.getSelection()");
  selection.addRange(range);

  await act(() =>
    Promise.try(() => {
      startTransition(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      fireEvent.click(screen.getByRole("button", { name: "Switch draft" }));
    }),
  );

  expect(screen.queryByRole("button", { name: "Add to chat" })).toBeNull();
  expect(append).not.toHaveBeenCalled();

  select(prose.firstChild ?? missingValue("Expected a non-null value"), 0, 8);
  fireEvent.click(screen.getByRole("button", { name: "Add to chat" }));
  expect(append).toHaveBeenCalledExactlyOnceWith(
    "> note.md\n> workspace · host remote\n> Selected\n",
  );
});
it("appends selected Preview prose to the associated draft without replacing, sending, or file access", async () => {
  const { slot, harness } = await mount();
  const original = slot.inspection.composer.draft;
  const calls = [...harness.inspection.sdk.calls];
  select(
    slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"),
    0,
    8,
  );
  fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
  await waitFor(() =>
    expect(slot.inspection.composer.text).toBe(
      "Keep @owner\n\n> note.md\n> workspace · host remote\n> Selected\n",
    ),
  );
  expect(slot.inspection.composer.draft.mentions).toEqual(original.mentions);
  expect(slot.inspection.composer.attachmentCount).toBe(1);
  expect(slot.inspection.composer.draft.attachments).toEqual(original.attachments);
  expect(slot.inspection.composer.focusCount).toBe(1);
  expect(slot.inspection.composer.submits).toEqual([]);
  expect(harness.inspection.sdk.calls).toEqual(calls);
  expect(slot.inspection.rpcCalls.map((call) => call.method)).toEqual(["read_document"]);
});

it.each([
  ["workspace", "note.md", "> note.md:3-4\n> workspace · host remote\n"],
  ["host", "/notes/note.md", "> /notes/note.md:3-4\n> host · host remote\n"],
  [
    "thread-storage",
    "note.md",
    "> note.md:3-4\n> thread-storage · host remote · owner thread owner\n",
  ],
] as const)(
  "quotes exact Raw text for %s and excludes a next-line start boundary",
  async (kind, path, reference) => {
    const { slot, harness } = await mount(
      { path, source: { ...target.source, experimental_hostId: "remote", kind } },
      "# Heading\n\n  alpha **one**\n\n  beta `two`\n",
      "",
    );
    fireEvent.click(slot.getByRole("button", { name: "Raw" }));
    const spans = slot.getByLabelText("Raw Markdown").querySelectorAll("[data-source-line]");
    const range = document.createRange();
    range.setStart(
      (spans[2] ?? missingValue("Expected spans[2]")).firstChild ??
        missingValue("Expected a non-null value"),
      2,
    );
    range.setEnd(
      (spans[4] ?? missingValue("Expected spans[4]")).firstChild ??
        missingValue("Expected a non-null value"),
      0,
    );
    (window.getSelection() ?? missingValue("Expected window.getSelection()")).removeAllRanges();
    (window.getSelection() ?? missingValue("Expected window.getSelection()")).addRange(range);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
    expect(slot.inspection.composer.text).toBe(`${reference}> alpha **one**\n> \n> \n`);
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(1);
  },
);
it.each([
  {
    content: `\uFEFF# Heading\r\n${"\n".repeat(300)}  é😀 one\r\n\r  beta\nlast`,
    expected: "> note.md:302-303\n> workspace · host remote\n> é😀 one\n> \n> \n",
    from: "é😀 one",
    label: "inside a multi-line group with BOM, Unicode, CRLF and lone CR",
    to: "  beta",
  },
  {
    content: `# Heading\r\n${Array.from({ length: 1000 }, (_, i) => `line ${i + 1}\r\n`).join("")}`,
    expected: "> note.md:8-10\n> workspace · host remote\n> line 7\n> line 8\n> line 9\n> \n",
    from: "line 7\r\n",
    label: "across group boundaries with a next-line start endpoint",
    to: "line 10\r\n",
  },
])("cites source lines $label", async ({ content, from, to, expected }) => {
  const { slot } = await mount(target, content, "");
  fireEvent.click(slot.getByRole("button", { name: "Raw" }));
  const raw = slot.getByLabelText("Raw Markdown");
  const boundary = (offset: number): [Node, number] => {
    let remaining = offset;
    const walker = document.createTreeWalker(raw, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const { length } = node.textContent ?? missingValue("Expected node.textContent");
      if (remaining <= length) {
        return [node, remaining];
      }
      remaining -= length;
      node = walker.nextNode();
    }
    throw new Error("Selection offset outside source");
  };
  const range = document.createRange();
  range.setStart(...boundary(content.indexOf(from)));
  range.setEnd(...boundary(content.indexOf(to)));
  (window.getSelection() ?? missingValue("Expected window.getSelection()")).removeAllRanges();
  (window.getSelection() ?? missingValue("Expected window.getSelection()")).addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
  expect(slot.inspection.composer.text).toBe(expected);
  expect(slot.inspection.composer.submits).toEqual([]);
  expect(slot.inspection.composer.focusCount).toBe(1);
});

it("cites an element-boundary selection in grouped Raw", async () => {
  const { slot } = await mount(target, `# Heading\r\n${"\n".repeat(300)}`, "");
  fireEvent.click(slot.getByRole("button", { name: "Raw" }));
  const raw = slot.getByLabelText("Raw Markdown");
  const range = document.createRange();
  range.setStart(raw, 0);
  range.setEnd(raw, 1);
  (window.getSelection() ?? missingValue("Expected window.getSelection()")).removeAllRanges();
  (window.getSelection() ?? missingValue("Expected window.getSelection()")).addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
  expect(slot.inspection.composer.text).toBe(
    "> note.md:1-3\n> workspace · host remote\n> # Heading\n> \n> \n> \n",
  );
});

it("keeps storage ownership separate from the recipient and preserves a selected draft range", async () => {
  const { slot, api } = await mount({
    ...target,
    source: { ...target.source, kind: "thread-storage" },
  });
  const insert = vi.spyOn(api, "insert");
  const replace = vi.spyOn(api, "replace");
  select(
    slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"),
    0,
    8,
  );
  fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
  // The public harness has no caret. Explicit placement is the SDK contract
  // that protects a selected range; actual editor selection is a native check.
  expect(insert).toHaveBeenCalledWith(expect.any(String), { at: "end", block: true });
  expect(replace).not.toHaveBeenCalled();
  expect(slot.inspection.composer.scope).toEqual({
    environmentId: null,
    kind: "thread",
    projectId: "proj_1",
    threadId: "destination",
  });
  expect(slot.inspection.composer.text).toBe(
    "Keep @owner\n\n> note.md\n> thread-storage · host remote · owner thread owner\n> Selected\n",
  );
});
it("discards a pending quote when the associated composer changes", async () => {
  const { slot } = await mount();
  select(slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"));
  const button = await slot.findByRole("button", { name: "Add to chat" });
  await slot.behavior.setComposerScope({
    environmentId: null,
    kind: "thread",
    projectId: "proj_1",
    threadId: "other",
  });
  fireEvent.click(button);
  expect(slot.queryByRole("button", { name: "Add to chat" })).toBeNull();
  expect(slot.inspection.composer.text).toBe("Keep @owner");
  expect(slot.inspection.composer.submits).toEqual([]);
});
it("shows an unavailable action for a queued-message editor without changing its draft", async () => {
  const { slot } = await mount();
  await slot.behavior.setComposerScope({
    environmentId: null,
    kind: "queued-message",
    projectId: "proj_1",
    queuedMessageId: "queue",
    threadId: "destination",
  });
  select(slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"));
  const button = await slot.findByRole("button", { name: "Add to chat" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button);
  expect(slot.inspection.composer.text).toBe("Keep @owner");
  expect(slot.inspection.composer.focusCount).toBe(0);
  expect(slot.getByRole("status").textContent).toBe("No associated chat draft is available.");
});
it("reports rejected insertion once, with no retry or draft loss", async () => {
  const { slot, api } = await mount();
  const insert = vi.spyOn(api, "insert").mockImplementation(() => {
    throw new Error("Unavailable");
  });
  select(slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"));
  const button = await slot.findByRole("button", { name: "Add to chat" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(slot.getByRole("alert").textContent).toContain("Could not add");
  expect(slot.inspection.composer.text).toBe("Keep @owner");
  expect(slot.inspection.composer.focusCount).toBe(0);
});
it("does not repeat a successful insertion when focus fails", async () => {
  const { slot, api } = await mount();
  const insert = vi.spyOn(api, "insert");
  vi.spyOn(api, "focus").mockImplementation(() => {
    throw new Error("Not mounted");
  });
  select(
    slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"),
    0,
    8,
  );
  const button = await slot.findByRole("button", { name: "Add to chat" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(slot.getByRole("alert").textContent).toContain("Selection added to the draft");
  expect(slot.inspection.composer.text).toBe(
    "Keep @owner\n\n> note.md\n> workspace · host remote\n> Selected\n",
  );
  expect(slot.inspection.composer.submits).toEqual([]);
});

it.each([
  ["host", "/notes/note.md", "> /notes/note.md\n> host · host remote\n"],
  ["thread-storage", "note.md", "> note.md\n> thread-storage · host remote · owner thread owner\n"],
  [
    "workspace",
    "note.md",
    "> note.md\n> workspace · host remote · project project · environment env\n",
  ],
] as const)(
  "uses captured %s provenance for Preview with no inferred source lines",
  async (kind, path, reference) => {
    const { slot } = await mount(
      {
        path,
        source: {
          environmentId: "env",
          experimental_hostId: "remote",
          kind,
          projectId: "project",
          threadId: "owner",
        },
      },
      "# Heading\n\nSelected prose.\n",
      "",
    );
    select(
      slot.getByText("Selected prose.").firstChild ?? missingValue("Expected a non-null value"),
      0,
      8,
    );
    fireEvent.click(await slot.findByRole("button", { name: "Add to chat" }));
    expect(slot.inspection.composer.text).toBe(`${reference}> Selected\n`);
  },
);
