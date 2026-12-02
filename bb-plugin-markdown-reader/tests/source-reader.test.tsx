import { fail as missingValue } from "node:assert/strict";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "../app";
import pluginServer from "../server";
import { readResultSchema } from "../source";
import type { ReaderTarget } from "../source";
import type { LineRequest } from "@bb-plugins/markdown-document";

const targets: ReaderTarget[] = [
  {
    path: "note.md",
    source: { environmentId: null, kind: "workspace", projectId: null, threadId: "thread" },
  },
  {
    path: "/notes/note.md",
    source: {
      environmentId: null,
      experimental_hostId: "remote",
      kind: "host",
      projectId: null,
      threadId: null,
    },
  },
  {
    path: "note.md",
    source: { environmentId: null, kind: "thread-storage", projectId: null, threadId: "thread" },
  },
];
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  await Array.fromAsync(disposers.splice(0), async (dispose) => {
    await dispose();
  });
});
const mount = async function mount(
  target: ReaderTarget,
  read: () => Promise<{
    content: string;
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
    contentEncoding: "utf8" | "base64";
    sizeBytes: number;
    sha256: string;
  }>,
  lineRange?: LineRequest,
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
      files: { read },
      threads: {
        get: () =>
          Promise.try(() => ({ environmentId: "env", id: "thread", projectId: "project" })),
        storageLocation: () =>
          Promise.try(() => ({
            hostId: "remote",
            storageRootPath: "/host-data/actual-storage-root",
          })),
      },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  pluginServer(bb);
  const app = await loadPluginApp(pluginApp);
  const slot = renderSlot(
    app.fileOpeners[0] ?? missingValue("Expected app.fileOpeners[0]"),
    {
      ...target,
      Original: () => <p>Original for {target.source.kind}</p>,
      experimental_lineRange: lineRange,
    },
    {
      rpc: {
        read_document: async (input) =>
          readResultSchema.parse(await harness.behavior.callRpc("read_document", input)),
      },
    },
  );
  return {
    Opener: (app.fileOpeners[0] ?? missingValue("Expected app.fileOpeners[0]")).component,
    harness,
    slot,
  };
};
const file = function file(
  content: string,
  // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
  contentEncoding: "utf8" | "base64" = "utf8",
  sizeBytes = new TextEncoder().encode(content).length,
) {
  return { content, contentEncoding, sha256: "hash", sizeBytes };
};

describe("source to rendered reader integration", () => {
  it.each(targets)(
    "loads and refreshes $source.kind Preview/Raw through the validated read-only RPC",
    async (target) => {
      let text = "# First\r\n\r\nActual é text  \r\n";
      const { slot, harness } = await mount(target, () => Promise.try(() => file(text)));
      await slot.findByRole("heading", { name: "First" });
      fireEvent.click(slot.getByRole("button", { name: "Raw" }));
      expect(slot.getByLabelText("Raw Markdown").textContent).toBe(text);
      text = '# Refreshed\n\n```json\n{"actual":true}  \n```\n';
      // Source changes alone do not update the loaded snapshot. There is no watch/poll.
      expect(slot.getByLabelText("Raw Markdown").textContent).not.toBe(text);
      expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(1);
      fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(slot.getByLabelText("Raw Markdown").textContent).toBe(text));
      fireEvent.click(slot.getByRole("button", { name: "Preview" }));
      await slot.findByRole("heading", { name: "Refreshed" });
      const reads = harness.inspection.sdk.callsTo("files.read");
      expect(reads).toHaveLength(2);
      for (const [input] of reads) {
        expect(input).toMatchObject({
          hostId: "remote",
          rootPath: {
            host: "/notes",
            "thread-storage": "/host-data/actual-storage-root",
            workspace: "/work",
          }[target.source.kind],
        });
      }
      expect(
        harness.inspection.sdk.calls.every((call) =>
          ["threads.get", "threads.storageLocation", "environments.get", "files.read"].includes(
            call.path,
          ),
        ),
      ).toBe(true);
    },
  );
  it.each(targets)(
    "recovers $source.kind from missing, inaccessible, and disconnected reads with Retry",
    async (target) => {
      await Array.fromAsync(
        ["File missing", "Access denied", "Host disconnected"],
        async (message) => {
          let fail = true;
          const { slot, harness } = await mount(target, () =>
            Promise.try(() => {
              if (fail) {
                throw new Error(message);
              }
              return file("# Recovered");
            }),
          );
          await slot.findByText(message);
          expect(slot.queryByRole("article")).toBeNull();
          fail = false;
          fireEvent.click(slot.getByRole("button", { name: "Retry" }));
          await slot.findByRole("heading", { name: "Recovered" });
          expect(slot.queryByRole("alert")).toBeNull();
          expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(2);
          slot.lifecycle.unmount();
        },
      );
    },
  );
  it.each(targets)(
    "reports explicit empty, size, non-text and encoding states for $source.kind with bound Original",
    async (target) => {
      await Array.fromAsync(
        [
          [file(""), "This file is empty."],
          [
            // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
            file("not sent to reader", "utf8", 1_048_577),
            "This file exceeds the 1 MiB reader limit. Use BB preview.",
          ],
          [file("a\0b"), "This file contains non-text control characters. Use BB preview."],
          [file("/w==", "base64", 1), "This file is not valid UTF-8 text. Use BB preview."],
        ] as const,
        async ([response, message]) => {
          const { slot, harness } = await mount(target, () => Promise.try(() => response));
          await slot.findByText(message);
          fireEvent.click(slot.getByRole("button", { name: "Raw" }));
          if (response.content === "") {
            expect(slot.getByLabelText("Raw Markdown").textContent).toBe("");
            expect(slot.queryByRole("button", { name: "Open in BB preview" })).toBeNull();
          } else {
            expect(slot.queryByLabelText("Raw Markdown")).toBeNull();
            fireEvent.click(slot.getByRole("button", { name: "Open in BB preview" }));
            await slot.findByText(`Original for ${target.source.kind}`);
          }
          expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(1);
          expect(slot.inspection.navigateCalls).toHaveLength(0);
          slot.lifecycle.unmount();
        },
      );
    },
  );
  it.each(targets)(
    "labels $source.kind retained snapshots stale after rejection and clears the label after Retry",
    async (target) => {
      let response = file("# Last snapshot");
      const { slot } = await mount(target, () => Promise.try(() => response));
      await slot.findByRole("heading", { name: "Last snapshot" });
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- The BB SDK wire contract uses the literal "utf8".
      response = file("rejected source", "utf8", 1_048_577);
      fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
      await slot.findByText("Refresh failed. Showing stale snapshot.");
      expect(slot.getByRole("heading", { name: "Last snapshot" })).toBeTruthy();
      fireEvent.click(slot.getByRole("button", { name: "Raw" }));
      expect(slot.getByLabelText("Raw Markdown").textContent).toBe("# Last snapshot");
      expect(slot.container.textContent).not.toContain("rejected source");
      response = file("# Current");
      fireEvent.click(slot.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(slot.getByLabelText("Raw Markdown").textContent).toBe("# Current"),
      );
      expect(slot.queryByRole("alert")).toBeNull();
    },
  );
  it.each(targets)(
    "navigates $source.kind source lines without another SDK read or write",
    async (target) => {
      const text = "# Actual\r\n\r\n  Source é  \r\n";
      const { slot, harness, Opener } = await mount(target, () => Promise.try(() => file(text)), {
        endLineNumber: 3,
        startLineNumber: 3,
      });
      const raw = await slot.findByLabelText("Raw Markdown");
      expect(raw.textContent).toBe(text);
      expect(raw.querySelector('[data-highlighted="true"]')?.textContent).toBe("  Source é  \r\n");
      fireEvent.click(slot.getByRole("button", { name: "Preview" }));
      const heading = await slot.findByRole("heading", { name: "Actual" });
      slot.lifecycle.rerender(
        <Opener
          {...target}
          Original={() => <p>Bound Original</p>}
          experimental_lineRange={{ endLineNumber: 3, startLineNumber: 3 }}
        />,
      );
      expect(slot.getByLabelText("Raw Markdown").textContent).toBe(text);
      fireEvent.click(slot.getByRole("button", { name: "Preview" }));
      expect(slot.getByRole("heading", { name: "Actual" }).id).toBe(heading.id);
      expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(1);
      expect(harness.inspection.sdk.callsTo("files.write")).toHaveLength(0);
      expect(slot.inspection.navigateCalls).toHaveLength(0);
    },
  );
});
