import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer as createViteServer } from "vite";
import type { ViteDevServer } from "vite";
import { reportPreviewReady } from "../../scripts/browser-fixture-runner.mjs";

const { join } = nodePath;

let requested = process.env.MARKDOWN_READER_PREVIEW_PORT ?? process.env.BB_FIXTURE_PORT ?? "0";
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--strictPort") {
    continue;
  }
  if (arg === "--port") {
    index += 1;
    requested = args[index];
  } else if (arg.startsWith("--port=")) {
    requested = arg.slice(7);
  } else {
    throw new Error(`Unknown preview argument: ${arg}`);
  }
}
if (typeof requested !== "string" || !/^\d+$/u.test(requested) || Number(requested) > 65_535) {
  throw new Error("Invalid Markdown preview port (expected 0 through 65535)");
}
const port = Number(requested);
const http = createHttpServer();
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
let cache: string | undefined;
let vite: ViteDevServer | undefined;
try {
  cache = await mkdtemp(
    join(process.env.BB_FIXTURE_RUN_DIR ?? tmpdir(), "markdown-reader-preview-"),
  );
  cancellation.signal.throwIfAborted();
  vite = await createViteServer({
    cacheDir: cache,
    configFile: false,
    resolve: { dedupe: ["react", "react-dom"] },
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: {
      hmr: { server: http },
      host: "127.0.0.1",
      middlewareMode: { server: http },
      watch: { usePolling: true },
    },
  });
  cancellation.signal.throwIfAborted();
  http.on("request", vite.middlewares);
  await (() => {
    const { promise: pendingPromise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      http.once("error", reject);
      http.listen(port, "127.0.0.1", () => resolve(undefined));
    } catch (error) {
      reject(error);
    }
    return pendingPromise;
  })();
  cancellation.signal.throwIfAborted();
  const address = http.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected owned loopback listener");
  }
  const { origin } = new URL(`http://127.0.0.1:${address.port}`);
  console.log(`Synthetic preview ready at ${origin} (${cache})`);
  reportPreviewReady(origin);
  await (() => {
    const { promise: pendingPromise2, resolve, reject: fail } = Promise.withResolvers<undefined>();
    try {
      cancellation.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    } catch (error) {
      fail(error);
    }
    return pendingPromise2;
  })();
} catch (error) {
  if (!cancellation.signal.aborted) {
    throw error;
  }
} finally {
  try {
    const closed = http.listening ? promisify(http.close).call(http) : Promise.resolve();
    http.closeAllConnections();
    try {
      // Vite can start a writer after close snapshots its optimizer cancellation targets.
      const optimizer = vite?.environments.client.depsOptimizer;
      await Promise.allSettled([optimizer?.scanProcessing]);
      await Promise.allSettled(
        Object.values(optimizer?.metadata.discovered ?? {}).map((info) => info.processing),
      );
    } finally {
      try {
        await vite?.close();
      } finally {
        await closed;
      }
    }
  } finally {
    if (cache) {
      await rm(cache, { force: true, recursive: true });
    }
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
