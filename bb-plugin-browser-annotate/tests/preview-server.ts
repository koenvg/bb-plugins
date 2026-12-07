import { createServer } from "node:http";
import { promisify } from "node:util";
import { reportPreviewReady } from "../../scripts/browser-fixture-runner.mjs";
import { annotatorInstallScript } from "../lib/page/script";

const requested = process.env.BROWSER_ANNOTATE_PREVIEW_PORT ?? process.env.BB_FIXTURE_PORT ?? "0";
if (!/^\d+$/u.test(requested) || Number(requested) > 65_535) {
  throw new Error("Invalid BROWSER_ANNOTATE_PREVIEW_PORT (expected 0 through 65535)");
}
const port = Number(requested);

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:," />
  <title>Browser Annotate Modal Fixture</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      margin: 0;
      padding: 40px;
      min-height: 150vh;
      background: #f8fafc;
      color: #0f172a;
    }
    ::backdrop {
      background: rgba(220, 38, 38, 0.35);
    }
    #bg-heading {
      margin: 0 0 16px;
      width: 320px;
    }
    #bg-button {
      padding: 10px 18px;
      font-size: 14px;
    }
    dialog {
      border: 1px solid #cbd5e1;
      border-radius: 12px;
      padding: 24px;
      width: 360px;
      background: #fff;
      color: #0f172a;
    }
    dialog#native-modal[open] {
      display: flex;
      flex-direction: column;
      gap: 12px;
      overflow: hidden;
      transform: translate(0px, 0px);
    }
    dialog#spaced-modal {
      padding: 20px;
      width: 320px;
    }
    dialog#spaced-modal > :not(:last-child) {
      margin-block-end: 16px;
    }
    dialog#spaced-modal > :last-child {
      border-bottom: 2px solid #0f172a;
    }
    dialog::backdrop {
      background: rgba(15, 23, 42, 0.5);
    }
    .actions {
      display: flex;
      gap: 8px;
      justify-content: flex-end;
    }
    .aria-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      background: rgba(15, 23, 42, 0.45);
      display: none;
      align-items: center;
      justify-content: center;
    }
    .aria-backdrop.open {
      display: flex;
    }
    .aria-modal {
      background: #fff;
      padding: 24px;
      border-radius: 12px;
      width: 340px;
      border: 1px solid #cbd5e1;
    }
    #page-popover {
      position: fixed;
      left: 520px;
      top: 120px;
      margin: 0;
      padding: 16px;
      width: 240px;
      border: 1px solid #94a3b8;
      border-radius: 8px;
      background: #fff;
    }
  </style>
</head>
<body>
  <h1 id="bg-heading">Easy Allergies Menu</h1>
  <button id="bg-button" type="button">Delete Menu</button>

  <dialog id="nested-modal" role="dialog" aria-modal="true">
    <h2 id="nested-title">Second Confirmation</h2>
    <button id="nested-confirm" type="button">Yes, really delete</button>
  </dialog>

  <dialog id="spaced-modal" role="dialog" aria-modal="true">
    <p id="spaced-first">First row</p>
    <button id="spaced-last" type="button">Last action</button>
  </dialog>

  <dialog id="native-modal" role="alertdialog" aria-modal="true">
    <h2 id="native-title">Delete menu?</h2>
    <p id="native-copy">This action cannot be undone.</p>
    <div class="actions">
      <button id="native-cancel" type="button">Cancel</button>
      <button id="native-confirm" type="button">Confirm Delete</button>
    </div>
  </dialog>

  <div id="aria-backdrop" class="aria-backdrop">
    <div id="aria-modal" class="aria-modal" role="dialog" aria-modal="true" tabindex="-1">
      <h2 id="aria-title">ARIA Confirmation</h2>
      <p id="aria-copy">Trapped focus modal.</p>
      <button id="aria-confirm" type="button">Confirm ARIA</button>
    </div>
  </div>

  <div id="page-popover" popover="auto">
    <p id="popover-copy">Page Popover Menu</p>
    <button id="popover-action" type="button">Popover Action</button>
  </div>

  <div id="shadow-modal-host"></div>

  <script>
    window.__fixture = {
      clicks: [],
      keys: [],
      messages: [],
      ariaDismissed: false,
      focusTrapSteals: 0,
    };
    window.bb = {
      postMessage(message) {
        window.__fixture.messages.push(message);
      },
    };
    for (const id of ["bg-button", "native-cancel", "native-confirm", "nested-confirm", "aria-confirm", "popover-action"]) {
      document.getElementById(id).addEventListener("click", () => {
        window.__fixture.clicks.push(id);
      });
    }
    const nativeModal = document.getElementById("native-modal");
    nativeModal.addEventListener("click", (event) => {
      if (event.target === nativeModal) {
        nativeModal.close("backdrop");
      }
    });
    document.addEventListener("keydown", (event) => {
      window.__fixture.keys.push(event.key);
    }, true);

    const ariaBackdrop = document.getElementById("aria-backdrop");
    const ariaModal = document.getElementById("aria-modal");
    const ariaConfirm = document.getElementById("aria-confirm");
    const isAriaOpen = () => ariaBackdrop.classList.contains("open");
    document.addEventListener("focusin", (event) => {
      if (isAriaOpen() && !ariaModal.contains(event.target)) {
        window.__fixture.focusTrapSteals += 1;
        ariaConfirm.focus();
      }
    }, true);
    document.addEventListener("focusout", (event) => {
      if (isAriaOpen() && event.relatedTarget && !ariaModal.contains(event.relatedTarget)) {
        window.__fixture.focusTrapSteals += 1;
        ariaConfirm.focus();
      }
    }, true);
    document.addEventListener("pointerdown", (event) => {
      if (isAriaOpen() && !ariaModal.contains(event.target)) {
        window.__fixture.ariaDismissed = true;
        ariaBackdrop.classList.remove("open");
      }
    });

    const shadowHost = document.getElementById("shadow-modal-host");
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    shadowRoot.innerHTML =
      '<dialog id="shadow-modal" role="dialog" aria-modal="true"><button id="shadow-confirm" type="button">Shadow Confirm</button></dialog>';
    shadowRoot.getElementById("shadow-confirm").addEventListener("click", () => {
      window.__fixture.clicks.push("shadow-confirm");
    });

    window.openAriaModal = () => {
      ariaBackdrop.classList.add("open");
      ariaConfirm.focus();
    };
  </script>
</body>
</html>`;

const assets = new Map<string, { body: Buffer; type: string }>([
  ["/", { body: Buffer.from(html, "utf-8"), type: "text/html" }],
  [
    "/annotator.js",
    { body: Buffer.from(annotatorInstallScript(), "utf-8"), type: "text/javascript" },
  ],
]);

const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const asset = assets.get(path);
  if (!asset || !["GET", "HEAD"].includes(request.method ?? "")) {
    response.writeHead(404).end("Not found");
    return;
  }
  response.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Type": `${asset.type}; charset=utf-8`,
  });
  response.end(request.method === "HEAD" ? undefined : asset.body);
});

const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);

try {
  await (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        resolve(undefined);
      });
    } catch (error) {
      reject(error);
    }
    return promise;
  })();
  cancellation.signal.throwIfAborted();
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected owned loopback listener");
  }
  const { origin } = new URL(`http://127.0.0.1:${address.port}`);
  console.log(`Synthetic preview ready at ${origin}`);
  reportPreviewReady(origin);
  await (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      cancellation.signal.addEventListener(
        "abort",
        () => {
          resolve(undefined);
        },
        { once: true },
      );
    } catch (error) {
      reject(error);
    }
    return promise;
  })();
} catch (error) {
  if (!cancellation.signal.aborted) {
    throw error;
  }
} finally {
  try {
    if (server.listening) {
      const closed = promisify(server.close).call(server);
      server.closeAllConnections();
      await closed;
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
