// Browser fixture. RPC responses and native opening are fake; image GETs are intercepted.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "../app";
import type { ReaderTarget } from "../source";
import type { DestinationResult, DestinationRequest } from "../destination-types";
import "../app.css";
import "./preview.css";
import { requireFixtureValue } from "../require-fixture-value.test-support.js";

const params = new URLSearchParams(location.search);
const source = params.get("source") ?? "workspace";
const target: ReaderTarget =
  source === "host"
    ? {
        path: "/notes/note.md",
        source: {
          environmentId: null,
          experimental_hostId: "remote",
          kind: "host",
          projectId: null,
          threadId: null,
        },
      }
    : {
        path: "reports/note.md",
        source: {
          environmentId: "env",
          kind: source === "thread-storage" ? "thread-storage" : "workspace",
          projectId: null,
          threadId: "thread",
        },
      };
let rootPath;
if (source === "host") {
  rootPath = "/notes" as const;
} else if (source === "thread-storage") {
  rootPath = "/storage" as const;
} else {
  rootPath = "/work" as const;
}
const nextTarget = {
  host: { hostId: "remote", kind: "host", path: "/notes/next.md" },
  "thread-storage": { kind: "thread-storage", path: "reports/next.md", threadId: "thread" },
  workspace: { environmentId: "env", kind: "workspace", path: "reports/next.md" },
} as const;
const nextFile =
  source === "thread-storage" || source === "host" ? nextTarget[source] : nextTarget.workspace;

const identity = {
  documentPath: `${rootPath}/${source === "host" ? "" : "reports/"}note.md`,
  hostId: "remote",
  rootPath,
};
const text =
  "# Destinations\n\n[sibling](next.md) [web](https://example.com/guide) [here](#destinations)\n\nUnsafe: [script](javascript:alert(1)) [escape](../../outside.md)\n\n[![Local picture](picture.png)](next.md)\n\n![Confined symlink alt](escape.png)\n\n![Remote picture](https://images.test/picture.png)\n\n![Rejected SVG alt](active.svg)\n\nFootnote[^1].\n\n[^1]: Local note.\n";
let reads = 0;
let resolutions = 0;
document.documentElement.dataset.theme = params.get("theme") ?? "light";
requireFixtureValue(document.querySelector<HTMLElement>("#root")).style.cssText =
  `width:${Number(params.get("width")) || 760}px;max-width:100%;height:850px`;
const app = await loadPluginApp(pluginApp);
const slot = renderSlot(
  app.fileOpeners[0],
  { ...target, Original: () => <p>Bound Original fixture</p> },
  {
    openFilePreview: () => true,
    openUrl: () => true,
    rpc: {
      read_document: () =>
        Promise.try(() => {
          document.documentElement.dataset.fixtureReads = String((reads += 1));
          return {
            kind: "ready",
            snapshot: {
              ...identity,
              documentDirectory: identity.documentPath.slice(
                0,
                identity.documentPath.lastIndexOf("/"),
              ),
              sha256: "unchanged",
              sizeBytes: text.length,
              target,
              text,
            },
          };
        }),
      resolve_destinations: (input): Promise<DestinationResult> =>
        Promise.try(() => {
          const { requests } = input as { requests: DestinationRequest[] };
          resolutions += 1;
          const generation = resolutions;
          document.documentElement.dataset.fixtureResolutions = String(generation);
          return {
            destinations: requests.map((request) => {
              if (request.url.startsWith("https://")) {
                return request.image
                  ? { kind: "image", remote: true, url: request.url }
                  : { kind: "external-url", url: request.url };
              }
              if (request.url === "next.md" && !request.image) {
                return {
                  hostId: "remote",
                  kind: "local-file",
                  target: nextFile,
                };
              }
              if (["picture.png", "escape.png"].includes(request.url) && request.image) {
                return {
                  kind: "image",
                  remote: false,
                  url: `/api/v1/plugins/markdown-reader/http/image?asset=fixture-${generation}-${request.url.replace(".", "_")}`,
                };
              }
              return { kind: "rejected", reason: "Unsafe or unsupported fixture destination" };
            }),
            identity,
          };
        }),
    },
  },
);
if (params.get("panel") === "viewport") {
  requireFixtureValue(document.querySelector<HTMLElement>("#root")).style.height = "100dvh";
  slot.container.style.height = "100%";
}
requireFixtureValue(document.querySelector<HTMLElement>("#root")).append(slot.container);
Object.assign(window, {
  destinationFixture: {
    inspection: slot.inspection,
    text,
    unmount: () => slot.lifecycle.unmount(),
  },
});
