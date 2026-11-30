// @vitest-environment jsdom
import { fail as missingValue } from "node:assert/strict";
import { StrictMode, useRef } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useAttachmentPreview } from "./attachment-preview";
import { AttachmentsGrid } from "./attachments";
import type { Attachment } from "../../shared/contract";
import { CompactViewportOverrideProvider } from "../../components/ui/hooks/use-compact-viewport";
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog";

const openUrl = vi.fn(() => true);
const TestTree = function TestTree({ children }: { children: React.ReactNode }) {
  return children;
};
const render = function render(ui: React.ReactNode) {
  const slot = renderSlot({ component: TestTree }, { children: ui }, { openUrl });
  return {
    ...slot,
    rerender: (next: React.ReactNode) => slot.rerender(<TestTree>{next}</TestTree>),
  };
};

const a: Attachment = {
  createdAt: "2026-07-20T00:00:00.000Z",
  fileName: "NOTES.MARKDOWN",
  id: "attachment-a",
  isImage: false,
  mime: "application/octet-stream",
  sizeBytes: 12,
  taskId: "task-a",
};
const b: Attachment = { ...a, fileName: "other.md", id: "attachment-b" };
const pending: { resolve: (response: Response) => void; signal: AbortSignal; url: string }[] = [];
const deferredFetch = function deferredFetch() {
  pending.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url, options) =>
      (() => {
        const { promise, resolve: settle, reject } = Promise.withResolvers<Response>();
        try {
          pending.push({ resolve: settle, signal: options.signal, url: String(url) });
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })(),
    ),
  );
};
const reply = function reply(item: Attachment, text: string, extra = {}) {
  return Response.json({
    attachmentId: item.id,
    byteSize: new TextEncoder().encode(text).byteLength,
    fileName: item.fileName,
    text,
    ...extra,
  });
};
const resolve = async function resolve(index: number, response: Response) {
  await act(() =>
    Promise.try(() =>
      (pending[index] ?? missingValue("Expected pending[index]")).resolve(response),
    ),
  );
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  openUrl.mockClear();
});

const Fixture = ({
  taskId = "task-a",
  confirmed,
  compact = false,
  another = false,
  listbox = false,
}: {
  taskId?: string;
  confirmed?: Attachment[];
  compact?: boolean;
  another?: boolean;
  listbox?: boolean;
}) => {
  const fallback = useRef<HTMLButtonElement>(null);
  const preview = useAttachmentPreview({
    confirmedAttachments: confirmed,
    fallbackRef: fallback,
    taskId,
  });
  const handleOpen = preview.open;
  return (
    <CompactViewportOverrideProvider isCompactViewport={compact}>
      <button type="button" ref={fallback}>
        Task control
      </button>
      <input aria-label="Draft" defaultValue="unfinished" />
      <AttachmentsGrid
        attachments={confirmed ?? [a, b]}
        onPreview={handleOpen}
        onRemove={(item) => Promise.try(() => preview.removed(item.id))}
        onError={() => {}}
      />
      <button
        type="button"
        onClick={() =>
          preview.open(a, fallback.current ?? missingValue("Expected fallback.current"))
        }
      >
        Replace with A
      </button>
      <button
        type="button"
        onClick={() =>
          preview.open(b, fallback.current ?? missingValue("Expected fallback.current"))
        }
      >
        Replace with B
      </button>
      <button type="button" onClick={() => preview.removed(a.id)}>
        Confirm removed A
      </button>
      {preview.dialog}
      {listbox ? (
        <select size={2} aria-label="Newer choices" defaultValue="selected">
          <option value="selected">Selected choice</option>
        </select>
      ) : null}
      {another ? (
        <Dialog open>
          <DialogContent>
            <DialogTitle>Newer overlay</DialogTitle>
            <button type="button">Newer action</button>
          </DialogContent>
        </Dialog>
      ) : null}
    </CompactViewportOverrideProvider>
  );
};
const mount = function mount(props: Parameters<typeof Fixture>[0] = {}) {
  return render(
    <StrictMode>
      <Fixture {...props} />
    </StrictMode>,
  );
};
const openA = function openA() {
  fireEvent.click(screen.getByRole("button", { name: a.fileName }));
};
const close = function close() {
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
};

it("uses BB URL preferences once and local heading focus without another saved-ID read", async () => {
  deferredFetch();
  mount();
  openA();
  await resolve(
    0,
    reply(
      a,
      "# Target\n\n[jump](#target) [external](https://example.org/report) [relative](../secret.md) ![alt](./secret.png)",
    ),
  );
  const dialog = screen.getByRole("dialog", { name: a.fileName });
  fireEvent.click(within(dialog).getByRole("link", { name: "external" }));
  expect(openUrl.mock.calls).toEqual([["https://example.org/report"]]);
  fireEvent.click(within(dialog).getByRole("link", { name: "jump" }), { ctrlKey: true });
  expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Target" }));
  expect(within(dialog).getByText("relative").tagName).toBe("SPAN");
  expect(within(dialog).getByText("alt").textContent).toBe("alt");
  expect(pending.map((request) => request.url)).toEqual([
    "/api/v1/plugins/tasks-plus/http/attachments/preview?attachmentId=attachment-a",
  ]);
});

describe("task-scoped attachment owner", () => {
  it("starts Preview, shares exact immutable Raw without refetch/write, and retains original download", async () => {
    deferredFetch();
    mount();
    openA();
    expect(screen.getByRole("status").textContent).toBe("Loading Markdown preview…");
    expect(screen.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      "/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=attachment-a",
    );
    const text =
      "\uFEFF---\r\ntitle: notes\r\n---\r\n\r\n# Notes\r\n\r\n```unknown\r\n\tx  \r\n```\r\n";
    await resolve(0, reply(a, text));
    expect(screen.getByRole("heading", { level: 1, name: "Notes" }).textContent).toBe("Notes");
    expect(screen.getByRole("button", { name: "Preview" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByLabelText("Raw Markdown").textContent).toBe(text);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(pending.map(({ url }) => url)).toEqual([
      "/api/v1/plugins/tasks-plus/http/attachments/preview?attachmentId=attachment-a",
    ]);
    expect(screen.getByLabelText("Draft").getAttribute("value")).toBe("unfinished");
    close();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("discards late responses after close, replacement and A to B to A", async () => {
    deferredFetch();
    mount();
    openA();
    close();
    expect((pending[0] ?? missingValue("Expected pending[0]")).signal.aborted).toBe(true);
    await resolve(0, reply(a, "# obsolete"));
    expect(screen.queryByRole("dialog")).toBeNull();
    openA();
    fireEvent.click(screen.getByText("Replace with B"));
    fireEvent.click(screen.getByText("Replace with A"));
    await resolve(3, reply(a, "# current"));
    await resolve(2, reply(b, "# wrong B"));
    await resolve(1, reply(a, "# old A"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("current");
    expect(pending.slice(0, 3).map((request) => request.signal.aborted)).toEqual([
      true,
      true,
      true,
    ]);
  });
  it.each([false, true])("Retry keeps its original focus session, compact=%s", async (compact) => {
    deferredFetch();
    mount({ compact });
    const trigger = screen.getByRole("button", { name: a.fileName });
    trigger.focus();
    openA();
    await resolve(0, new Response("", { status: 500 }));
    const byRole = await screen.findByRole("status");
    expect(byRole.textContent).toContain("The preview could not load.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect((pending[0] ?? missingValue("Expected pending[0]")).signal.aborted).toBe(true);
    await resolve(1, reply(a, "# Retried"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Retried");
    close();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
  it.each(["close", "replacement"])(
    "rejects a deferred Retry response after %s without replacing content or focus",
    async (invalidation) => {
      deferredFetch();
      mount();
      const trigger = screen.getByRole("button", { name: a.fileName });
      trigger.focus();
      openA();
      await resolve(0, new Response("", { status: 500 }));
      expect(screen.getByRole("status").textContent).toContain("The preview could not load.");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.getByRole("status").textContent).toBe("Loading Markdown preview…");
      if (invalidation === "close") {
        close();
        await waitFor(() => expect(document.activeElement).toBe(trigger));
      }
      fireEvent.click(screen.getByText("Replace with B"));
      expect((pending[1] ?? missingValue("Expected pending[1]")).signal.aborted).toBe(true);
      await resolve(2, reply(b, "# Current B"));
      const dialog = screen.getByRole("dialog", { name: b.fileName });
      const target = within(dialog).getByRole("button", { name: "Raw" });
      target.focus();
      await resolve(1, reply(a, "# Obsolete retry A"));
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Current B");
      expect(screen.getByRole("dialog", { name: b.fileName })).toBe(dialog);
      expect(screen.queryByText("Obsolete retry A")).toBeNull();
      expect(document.activeElement).toBe(target);
      fireEvent.click(target);
      expect(screen.getByLabelText("Raw Markdown").textContent).toBe("# Current B");
      expect(pending.map(({ url }) => url)).toEqual([
        "/api/v1/plugins/tasks-plus/http/attachments/preview?attachmentId=attachment-a",
        "/api/v1/plugins/tasks-plus/http/attachments/preview?attachmentId=attachment-a",
        "/api/v1/plugins/tasks-plus/http/attachments/preview?attachmentId=attachment-b",
      ]);
    },
  );
  it.each([401, 403, 404, 413, 415, 500])(
    "shows bounded %s failure and keeps original ID Download",
    async (status) => {
      deferredFetch();
      mount();
      openA();
      await resolve(0, new Response("private path ignored", { status }));
      expect(screen.getByRole("status").textContent).toMatch(
        (() => {
          if (status === 401 || status === 403) {
            return "do not have access";
          }
          if (status === 404) {
            return "no longer available";
          }
          if (status === 413) {
            return "1 MiB";
          }
          if (status === 415) {
            return /UTF-8/u;
          }
          return "could not load";
        })(),
      );
      expect(screen.getByRole("link", { name: "Download" }).getAttribute("download")).toBe(
        "NOTES.MARKDOWN",
      );
      expect(screen.queryByRole("button", { name: "Retry" }) !== null).toBe(
        ![413, 415].includes(status),
      );
    },
  );
  it("represents empty text and an exact empty Raw", async () => {
    deferredFetch();
    mount();
    openA();
    await resolve(0, reply(a, ""));
    expect(screen.getByRole("status").textContent).toBe(
      "This file is empty. Download keeps the original file.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByLabelText("Raw Markdown").textContent).toBe("");
  });
  it.each([
    { attachmentId: "other" },
    { fileName: "other.md" },
    { byteSize: 0 },
    { byteSize: 1024 * 1024 + 1 },
    { text: "\0" },
  ])("validates response identity and bytes %j before rendering", async (extra) => {
    deferredFetch();
    mount();
    openA();
    await resolve(0, reply(a, "# forbidden", extra));
    expect(screen.getByRole("status").textContent).toContain("could not load");
    expect(screen.queryByRole("heading", { name: "forbidden" })).toBeNull();
  });
  it("bounds streamed JSON escaping allowance and cancels oversize before parsing", async () => {
    deferredFetch();
    mount();
    openA();
    const cancel = vi.fn();
    await resolve(
      0,
      new Response(
        new ReadableStream({
          cancel,
          start(controller) {
            controller.enqueue(new Uint8Array(6 * 1024 * 1024 + 4097));
          },
        }),
      ),
    );
    expect(screen.getByRole("status").textContent).toContain("could not load");
    expect(cancel.mock.calls.length).toBe(1);
  });
  it("accepts the full UTF-8 source boundary with escaped JSON and cancels oversized declared bodies", async () => {
    deferredFetch();
    mount();
    openA();
    const text = "\t".repeat(1024 * 1024);
    await resolve(0, reply(a, text));
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByLabelText("Raw Markdown").textContent).toBe(text);
    close();
    openA();
    const cancel = vi.fn();
    await resolve(
      1,
      new Response(
        new ReadableStream({
          cancel,
          start(controller) {
            controller.enqueue(new Uint8Array(1));
          },
        }),
        { headers: { "content-length": String(6 * 1024 * 1024 + 4097) } },
      ),
    );
    expect(screen.getByRole("status").textContent).toContain("could not load");
    expect(cancel.mock.calls.length).toBe(1);
  });
  it.each([false, true])(
    "rapid reopen does not let obsolete dismissal restore focus, compact=%s",
    async (compact) => {
      deferredFetch();
      mount({ compact });
      openA();
      await resolve(0, reply(a, "# Initial"));
      await screen.findByRole("heading", { level: 1, name: "Initial" });
      close();
      fireEvent.click(screen.getByText("Replace with B"));
      await resolve(1, reply(b, "# Current"));
      const heading = await screen.findByRole("heading", { level: 1, name: "Current" });
      const dialog =
        heading.closest('dialog[open], [role="dialog"]') ??
        missingValue("Expected a non-null value");
      const target = within(dialog as HTMLElement).getByRole("button", { name: "Raw" });
      target.focus();
      await act(async () => {});
      expect(document.activeElement).toBe(target);
      expect(screen.getByRole("heading", { name: b.fileName }).textContent).toBe(b.fileName);
    },
  );
  it.each([false, true])(
    "uses stable fallback when the connected trigger has a hidden ancestor, compact=%s",
    async (compact) => {
      deferredFetch();
      mount({ compact });
      const trigger = screen.getByRole("button", { name: a.fileName });
      openA();
      await resolve(0, reply(a, "# Ready"));
      await screen.findByRole("heading", { level: 1, name: "Ready" });
      (trigger.parentElement ?? missingValue("Expected trigger.parentElement")).style.display =
        "none";
      close();
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Task control" })),
      );
    },
  );
  it("closes only on confirmed removal, not undefined loading/error data", async () => {
    deferredFetch();
    const view = mount();
    openA();
    view.rerender(
      <StrictMode>
        <Fixture confirmed={undefined} />
      </StrictMode>,
    );
    expect(screen.getByRole("dialog", { name: a.fileName }).textContent).toContain(
      "Loading Markdown preview",
    );
    await resolve(0, reply(a, "# Saved"));
    view.rerender(
      <StrictMode>
        <Fixture confirmed={[]} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((pending[0] ?? missingValue("Expected pending[0]")).signal.aborted).toBe(true);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Task control" })),
    );
  });
  it("invalidates pending reads on successful deletion, task replacement and unmount", async () => {
    deferredFetch();
    const view = mount();
    openA();
    fireEvent.click(screen.getByText("Confirm removed A"));
    await resolve(0, reply(a, "# removed"));
    expect(screen.queryByRole("dialog")).toBeNull();
    openA();
    view.rerender(
      <StrictMode>
        <Fixture taskId="task-b" />
      </StrictMode>,
    );
    expect((pending[1] ?? missingValue("Expected pending[1]")).signal.aborted).toBe(true);
    await resolve(1, reply(a, "# wrong task"));
    expect(screen.queryByRole("dialog")).toBeNull();
    openA();
    view.unmount();
    expect((pending[2] ?? missingValue("Expected pending[2]")).signal.aborted).toBe(true);
    await resolve(2, reply(a, "# unmounted"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it.each([false, true])(
    "does not steal newer listbox focus during deferred dismissal, compact=%s",
    async (compact) => {
      deferredFetch();
      const view = mount({ compact });
      openA();
      await resolve(0, reply(a, "# Notes"));
      await screen.findByRole("heading", { level: 1, name: "Notes" });
      close();
      view.rerender(
        <StrictMode>
          <Fixture compact={compact} listbox />
        </StrictMode>,
      );
      const target = screen.getByRole("listbox", { name: "Newer choices" });
      target.focus();
      await act(async () => {});
      expect(document.activeElement).toBe(target);
    },
  );
  it.each([false, true])(
    "does not restore obsolete focus into a newer overlay, compact=%s",
    async (compact) => {
      deferredFetch();
      const view = mount({ compact });
      openA();
      await resolve(0, reply(a, "# Notes"));
      await screen.findByRole("heading", { level: 1, name: "Notes" });
      close();
      view.rerender(
        <StrictMode>
          <Fixture compact={compact} another />
        </StrictMode>,
      );
      const dialog = await screen.findByRole("dialog", { name: "Newer overlay" });
      const target = within(dialog).getByRole("button", { name: "Newer action" });
      target.focus();
      await act(async () => {
        await (() => {
          const { promise, resolve: done, reject } = Promise.withResolvers<unknown>();
          try {
            setTimeout(done, 30);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
      });
      expect(document.activeElement).toBe(target);
    },
  );
});

describe("saved file activation", () => {
  it.each(["a.md", "A.MD", "a.markdown", "A.MARKDOWN"])(
    "opens %s with generic MIME",
    async (fileName) => {
      deferredFetch();
      const item = { ...a, fileName };
      const fallback = { current: null };
      const Cards = () => {
        const preview = useAttachmentPreview({
          confirmedAttachments: [item],
          fallbackRef: fallback,
          taskId: "task-a",
        });
        const handleOpen = preview.open;
        return (
          <>
            <AttachmentsGrid
              attachments={[item]}
              onPreview={handleOpen}
              onRemove={async () => {}}
              onError={() => {}}
            />
            {preview.dialog}
          </>
        );
      };
      render(<Cards />);
      fireEvent.click(screen.getByRole("button", { name: fileName }));
      await resolve(0, reply(item, "# eligible"));
      expect(screen.getByRole("dialog").textContent).toContain("eligible");
    },
  );
  it("retains non-Markdown download, image priority and removal actions", () => {
    const onPreview = vi.fn();
    render(
      <AttachmentsGrid
        attachments={[
          { ...a, fileName: "notes.pdf" },
          { ...b, fileName: "picture.md", isImage: true, mime: "image/png" },
        ]}
        onPreview={onPreview}
        onRemove={async () => {}}
        onError={() => {}}
      />,
    );
    expect(screen.getByRole("link", { name: /notes.pdf/u }).getAttribute("href")).toBe(
      "/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=attachment-a",
    );
    fireEvent.click(screen.getByAltText("picture.md"));
    expect(
      screen.getByRole("dialog", { name: "picture.md" }).querySelector("img")?.getAttribute("src"),
    ).toBe("/api/v1/plugins/tasks-plus/http/attachments/download?attachmentId=attachment-b");
    expect(onPreview.mock.calls.length).toBe(0);
    fireEvent.click(screen.getByLabelText("Remove picture.md"));
    expect(screen.getByRole("heading", { name: "Remove attachment?" }).textContent).toBe(
      "Remove attachment?",
    );
  });
});
