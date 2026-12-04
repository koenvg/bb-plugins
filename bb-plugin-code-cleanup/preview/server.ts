import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

const readBody = async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      throw new Error("Request too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf-8");
};
// This host owns temporary SQLite storage. It has no connection to the live BB host.
const host = createFakePluginHost({
  pluginId: "code-cleanup",
  sdk: {
    projects: {
      list: () =>
        Promise.resolve([
          { id: "fixture_alpha", kind: "standard", name: "Alpha · saved custom prompt" },
          { id: "fixture_beta", kind: "standard", name: "Beta · plugin default" },
          {
            id: "fixture_gamma",
            kind: "standard",
            name: "Gamma · disabled with custom guidance for a project with a long name that wraps",
          },
          { id: "fixture_delta", kind: "standard", name: "Delta · explicit Off, plugin default" },
          { id: "fixture_personal", kind: "personal", name: "Personal · excluded" },
        ] as never),
    },
  },
});
await plugin(host.bb);
await host.harness.behavior.runCli([
  "prompt",
  "set",
  "--project",
  "fixture_alpha",
  "--text",
  "  Fixture project guidance\n\nRecord substantial cleanup through BB Tasks only when a single tracker is linked to this project. Check for duplicates first. Keep the current work focused.\n\nThis custom prompt keeps its leading spaces and final newline.\n",
]);
await host.harness.behavior.runCli(["enable", "--project", "fixture_alpha"]);
await host.harness.behavior.runCli(["disable", "--project", "fixture_delta"]);
await host.harness.behavior.runCli(["disable", "--project", "fixture_gamma"]);
await host.harness.behavior.runCli([
  "prompt",
  "set",
  "--project",
  "fixture_gamma",
  "--text",
  "Disabled custom guidance",
]);
let failedRefreshRead = false;
const sendEvents = function sendEvents(req: IncomingMessage, res: ServerResponse, url: URL) {
  const since = Number(url.searchParams.get("since") ?? 0);
  if (req.method !== "GET" || !Number.isSafeInteger(since) || since < 0) {
    res.statusCode = 400;
    res.end("A nonnegative event cursor and GET are required");
    return;
  }
  const events = host.harness.inspection.realtimeSignals;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ cursor: events.length, signals: events.slice(since) }));
};
const sendDefaults = async function sendDefaults(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) {
  try {
    if (req.method === "POST") {
      const body = await readBody(req, 1024);
      await host.harness.behavior.setSettings(JSON.parse(body));
      if (url.searchParams.get("scenario") === "refresh-failure") {
        failedRefreshRead = true;
      }
    } else if (req.method !== "GET") {
      throw new Error("GET or POST required");
    }
    const state = (await host.harness.behavior.callRpc("getProject", {
      projectId: "fixture_beta",
    })) as {
      enableByDefault: boolean;
    };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        descriptor: host.harness.inspection.registrations.settingsDescriptors.enableByDefault,
        signals: req.method === "POST" ? host.harness.inspection.realtimeSignals.slice(-1) : [],
        value: state.enableByDefault,
      }),
    );
  } catch (error) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : "Fixture settings request failed",
      }),
    );
  }
};
const sendFixtureRpc = async function sendFixtureRpc(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) {
  try {
    if (req.method !== "POST") {
      throw new Error("POST required");
    }
    const method = url.pathname.slice("/fixture-rpc/".length);
    if (
      ![
        "listProjects",
        "listProjectSummaries",
        "getProject",
        "setEnablement",
        "setPrompt",
      ].includes(method)
    ) {
      throw new Error("Unknown fixture operation");
    }
    // Two 4096-character strings can each expand sixfold in JSON.
    const body = await readBody(req, 64 * 1024);
    const scenario = url.searchParams.get("scenario");
    await setTimeout(scenario === "slow" ? 2000 : 200);
    if (scenario === "refresh-failure" && method === "listProjectSummaries" && failedRefreshRead) {
      throw new Error("Fixture refresh failure");
    }
    if (scenario === "load-failure" && ["getProject", "listProjectSummaries"].includes(method)) {
      throw new Error("Fixture load failure");
    }
    if (scenario === "save-failure" && ["setEnablement", "setPrompt"].includes(method)) {
      throw new Error("Fixture save failure");
    }
    const result =
      scenario === "empty" && ["listProjects", "listProjectSummaries"].includes(method)
        ? []
        : await host.harness.behavior.callRpc(method, JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ result }));
  } catch (error) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : "Fixture request failed",
      }),
    );
  }
};
const server = createServer();
const vite = await createViteServer({
  appType: "custom",
  configFile: false,
  // The initial scan misses the JSX runtime that Vite injects when serving TSX.
  optimizeDeps: { include: ["react/jsx-dev-runtime"] },
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { hmr: { server }, middlewareMode: true },
});
server.on("request", async (req, res) => {
  if (
    !/^(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/u.test(
      req.headers.host ?? "",
    )
  ) {
    res.statusCode = 403;
    res.end("Unapproved preview host");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/fixture-events") {
    sendEvents(req, res, url);
    return;
  }
  if (url.pathname === "/fixture-default") {
    await sendDefaults(req, res, url);
    return;
  }
  if (url.pathname.startsWith("/fixture-rpc/")) {
    await sendFixtureRpc(req, res, url);
    return;
  }
  if (url.pathname === "/") {
    const { readFile } = await import("node:fs/promises");
    const html = await readFile(new URL("index.html", import.meta.url), "utf-8");
    res.setHeader("Content-Type", "text/html");
    res.end(await vite.transformIndexHtml(url.pathname, html));
    return;
  }
  vite.middlewares(req, res);
});
const port = Number(process.env.PORT ?? 4888);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    console.log(`Isolated Code Cleanup Settings fixture ready at http://127.0.0.1:${address.port}`);
  }
});
const stop = async function stop() {
  server.close();
  await vite.close();
  await host.harness.lifecycle.dispose();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
