import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "../app";
import type { ReaderTarget } from "../source";
import "../app.css";
import "./preview.css";

const requireFixture = function requireFixture<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing fixture value: ${label}`);
  }
  return value;
};

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "light";
const target: ReaderTarget = {
  path: "note.md",
  source: {
    environmentId: null,
    kind: (params.get("source") ?? "workspace") as ReaderTarget["source"]["kind"],
    projectId: null,
    threadId: "owner",
  },
};
const denseText = `\uFEFF# Dense\r\n${"\n".repeat(30_000)}  alpha **one**\r\n\r\n  beta \`two\`\r\n`;
const rowText = ["# Rows", ...Array.from({ length: 300 }, (_, i) => `line ${i + 1}`), ""].join(
  params.get("ending") === "crlf" ? "\r\n" : "\n",
);
const documents: Record<string, string> = {
  dense: denseText,
  raw: "# Heading\n\n  alpha **one**\n\n  beta `two`\n",
  rows: rowText,
};
const text =
  documents[params.get("document") ?? ""] ??
  "# Heading\n\nSelected prose.\n\n| Left | Right |\n| --- | --- |\n| Table cell | value |\n\n```ts\nconst answer = 42;\n```\n";
const app = await loadPluginApp(pluginApp);
let reads = 0;
const panel = requireFixture(
  document.querySelector<HTMLElement>("#root"),
  'document.getElementById("root")',
);
panel.className = "fixture-panel";
panel.style.cssText = `width:${Number(params.get("width")) || 760}px;height:90vh`;
const slot = renderSlot(
  requireFixture(app.fileOpeners[0], "app.fileOpeners[0]"),
  { ...target, Original: () => <p>Original fixture</p> },
  {
    composer: {
      attachmentCount: 1,
      attachments: [
        { name: "keep.txt", path: "/uploads/keep.txt", sizeBytes: 4, type: "localFile" },
      ],
      mentions: [{ from: 5, kind: "thread", label: "@owner", threadId: "owner", to: 11 }],
      scope: {
        environmentId: null,
        kind: "thread",
        projectId: "proj_1",
        threadId: "destination",
      },
      text: "Keep @owner",
    },
    rpc: {
      read_document: async (input) => {
        reads += 1;
        if (reads > 1 && params.has("hold-refresh")) {
          await (() => {
            const {
              promise: pendingPromise,
              resolve,
              reject: fail,
            } = Promise.withResolvers<undefined>();
            try {
              window.addEventListener("fixture-release-read", () => resolve(undefined), {
                once: true,
              });
            } catch (error) {
              fail(error);
            }
            return pendingPromise;
          })();
        }
        if (reads > 1 && params.has("fail-refresh")) {
          throw new Error("Fixture read failed");
        }
        return {
          kind: "ready",
          snapshot: {
            documentDirectory: "/work",
            documentPath: "/work/note.md",
            hostId: "remote",
            rootPath: "/work",
            sha256: "hash",
            sizeBytes: text.length,
            target: input as ReaderTarget,
            text,
          },
        };
      },
    },
  },
);
slot.container.style.height = "100%";
panel.append(slot.container);
Object.assign(window, {
  changeSelectionFile: () => {
    const Opener = requireFixture(app.fileOpeners[0], "app.fileOpeners[0]").component;
    slot.lifecycle.rerender(
      <Opener {...target} path="changed.md" Original={() => <p>Changed Original</p>} />,
    );
  },
  revealSelectionLines: (startLineNumber: number | null, endLineNumber: number | null) => {
    const Opener = requireFixture(app.fileOpeners[0], "app.fileOpeners[0]").component;
    slot.lifecycle.rerender(
      <Opener
        {...target}
        experimental_lineRange={
          startLineNumber === null || endLineNumber === null
            ? null
            : { endLineNumber, startLineNumber }
        }
        Original={() => <p>Original fixture</p>}
      />,
    );
  },
  selectionFixture: slot,
});
if (params.has("two")) {
  const second = renderSlot(
    requireFixture(app.fileOpeners[0], "app.fileOpeners[0]"),
    { ...target, Original: () => <p>Second Original</p> },
    {
      composer: {
        scope: { environmentId: null, kind: "thread", projectId: "proj_1", threadId: "second" },
      },
      rpc: {
        read_document: () =>
          Promise.try(() => ({
            kind: "ready",
            snapshot: {
              documentDirectory: "/work",
              documentPath: "/work/note.md",
              hostId: "remote",
              rootPath: "/work",
              sha256: "second",
              sizeBytes: 30,
              target,
              text: "# Second\n\nSecond reader prose.\n",
            },
          })),
      },
    },
  );
  second.container.style.height = "100%";
  panel.style.height = "45vh";
  const nextPanel = document.createElement("div");
  nextPanel.className = "fixture-panel";
  nextPanel.style.cssText = panel.style.cssText;
  nextPanel.append(second.container);
  panel.after(nextPanel);
  Object.assign(window, { secondSelectionFixture: second });
}
