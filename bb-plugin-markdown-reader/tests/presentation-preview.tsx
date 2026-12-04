// Registered reader + public frontend harness. No live BB source or navigation calls.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "../app";
import type { ReaderTarget } from "../source";
import type { DestinationRequest, DestinationResult } from "../destination-types";
import report from "./fixtures/presentation.md?raw";
import lists from "./fixtures/lists.md?raw";
import "../app.css";
import "./preview.css";
import parityReport from "../../packages/markdown-document/test/fixtures/parity-report.md?raw";
import "../../packages/markdown-document/test/fixtures/parity.css";

const requireFixture = function requireFixture<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing fixture value: ${label}`);
  }
  return value;
};

const params = new URLSearchParams(location.search);
if (params.has("parity")) {
  document.documentElement.dataset.documentParity = "true";
}
const target: ReaderTarget = {
  path: params.get("path") ?? `reports/${"long-document-title-".repeat(12)}.md`,
  source: {
    environmentId: "fixture",
    experimental_hostId: "fixture-host",
    kind: "workspace",
    projectId: "fixture",
    threadId: null,
  },
};
let text;
if (params.has("parity")) {
  text = parityReport;
} else if (params.get("headings") === "none") {
  text = 'Plain text without headings.\n\n```json\n{"plain":true}\n```\n' as const;
} else if (params.get("document") === "lists") {
  text = lists;
} else {
  text = report;
}
const identity = {
  documentPath: `/fixture/${target.path}`,
  hostId: "fixture-host",
  rootPath: "/fixture",
};
document.documentElement.dataset.theme = params.get("theme") ?? "light";
const root = requireFixture(document.querySelector("#root"), 'document.getElementById("root")');
root.className = "fixture-layout";
const sentinel = document.createElement("aside");
sentinel.className = "fixture-outside fixture-sentinel";
sentinel.setAttribute("aria-label", "Host style sentinel");
for (const [tag, label] of [
  ["h2", "Adjacent chrome"],
  ["p", "Host text"],
  ["code", "Host code"],
  ["button", "Host button"],
]) {
  const element = document.createElement(requireFixture(tag, "tag"));
  element.textContent = requireFixture(label, "label");
  sentinel.append(element);
}
sentinel.style.cssText = `display:${params.has("sentinel") ? "block" : "none"};position:fixed;left:${(Number(params.get("width")) || 760) + 24}px;top:16px`;
root.append(sentinel);
const panel = document.createElement("div");
panel.className = "fixture-panel";
panel.style.cssText = `width:${Number(params.get("width")) || 760}px;max-width:100%`;
root.append(panel);
const app = await loadPluginApp(pluginApp);
const slot = renderSlot(
  requireFixture(app.fileOpeners[0], "app.fileOpeners[0]"),
  { ...target, Original: () => <p>Bound Original fixture</p> },
  {
    rpc: {
      read_document: () =>
        Promise.try(() => ({
          kind: "ready",
          snapshot: {
            ...identity,
            documentDirectory: "/fixture/reports",
            sha256: "unchanged",
            sizeBytes: new TextEncoder().encode(text).length,
            target,
            text,
          },
        })),
      resolve_destinations: (input): Promise<DestinationResult> =>
        Promise.try(() => {
          const { requests } = input as { requests: DestinationRequest[] };
          return {
            destinations: requests.map((request) => {
              if (params.has("parity") && !request.image && request.url === "notes.md") {
                return {
                  hostId: identity.hostId,
                  kind: "local-file",
                  target: { environmentId: "fixture", kind: "workspace", path: "reports/notes.md" },
                };
              }
              if (request.image && request.url === "https://fixture.invalid/diagram.png") {
                return { kind: "image", remote: true, url: request.url };
              }
              return { kind: "rejected", reason: "Unsupported fixture destination" };
            }),
            identity,
          };
        }),
    },
  },
);
// The real file-panel slot has a definite height. Give the harness wrapper that height too.
slot.container.style.height = "100%";
panel.append(slot.container);
Object.assign(window, {
  presentationFixture: { inspection: slot.inspection, panel, target, text },
});
