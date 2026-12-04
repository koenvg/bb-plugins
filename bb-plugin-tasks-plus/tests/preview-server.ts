import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer as createViteServer, DevEnvironment } from "vite";
import type { ViteDevServer } from "vite";
import { reportPreviewReady } from "../../scripts/browser-fixture-runner.mjs";
import { projectSettingsFixtureDir, serveProjectSettingsFixture } from "./project-settings-fixture";

const { join } = path;

const requested = process.env.BB_FIXTURE_PORT ?? "0";
if (!/^\d+$/u.test(requested) || Number(requested) > 65_535) {
  throw new Error("Invalid Tasks preview port (expected 0 through 65535)");
}

const http = createServer();
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
let cache: string | undefined;
let vite: ViteDevServer | undefined;
try {
  cache = await mkdtemp(join(process.env.BB_FIXTURE_RUN_DIR ?? tmpdir(), "tasks-preview-"));
  cancellation.signal.throwIfAborted();
  const root = fileURLToPath(new URL("../", import.meta.url));
  vite = await createViteServer({
    cacheDir: cache,
    configFile: join(root, "vite.config.ts"),
    environments: {
      client: {
        dev: {
          createEnvironment: (name, config) => new DevEnvironment(name, config, { hot: false }),
        },
      },
    },
    root,
    server: {
      hmr: { server: http },
      host: "127.0.0.1",
      middlewareMode: { server: http },
    },
  });
  cancellation.signal.throwIfAborted();
  const { middlewares } = vite;
  const projectSettingsDir = projectSettingsFixtureDir();
  http.on("request", (request, response) => {
    if (!projectSettingsDir) {
      middlewares(request, response);
      return;
    }
    void serveProjectSettingsFixture(projectSettingsDir, request, response).then(
      (handled) => {
        if (!handled) {
          middlewares(request, response);
        }
        return null;
      },
      () => {
        if (!response.headersSent) {
          response.statusCode = 500;
        }
        response.end();
      },
    );
  });
  await (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      http.once("error", reject);
      http.listen(Number(requested), "127.0.0.1", () => {
        resolve(undefined);
      });
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();
  cancellation.signal.throwIfAborted();
  const address = http.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected owned loopback listener");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  console.log(`Synthetic preview ready at ${origin} (${cache})`);
  reportPreviewReady(origin);
  await (() => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    try {
      cancellation.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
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
      const optimizer = vite?.environments.client.depsOptimizer;
      await Promise.allSettled([optimizer?.scanProcessing]);
      await Promise.allSettled(
        Object.values(optimizer?.metadata.discovered ?? {}).map((info) => info.processing),
      );
    } finally {
      try {
        await Promise.all(
          Object.values(vite?.environments ?? {}).map((environment) => environment.close()),
        );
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
