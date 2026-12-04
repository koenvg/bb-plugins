import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import path2 from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { runLocalHarness } from "./local-lifecycle.mjs";

const { resolve, join } = path2;

const here = import.meta.dirname;
const repo = resolve(here, "../../..");
const tasks = join(repo, "bb-plugin-tasks-plus");
const quota = join(repo, "bb-plugin-codex-quota");
const require = createRequire(join(quota, "package.json"));
const { build } = require("esbuild");
const { compile } = require("@tailwindcss/node");
const { Scanner } = require("@tailwindcss/oxide");
const output = resolve(process.argv[2]);
await runLocalHarness({
  execute: async ({ resources, capture }) => {
    await mkdir(join(output, "data"));
    process.env.TMPDIR = join(output, "data");
    await symlink(join(tasks, "node_modules"), join(output, "node_modules"), "dir");
    const write = (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2));
    let backend;
    let server;
    try {
      await build({
        bundle: true,
        entryPoints: [join(here, "local-backend.ts")],
        format: "esm",
        outfile: join(output, "backend.mjs"),
        packages: "external",
        platform: "node",
        tsconfig: join(tasks, "tsconfig.json"),
      });
      const { createLocalBackend } = await import(join(output, "backend.mjs"));
      backend = createLocalBackend("bbp60-home-413", 413);
      resources.backend = backend;
      await write("fixture.json", backend.fixture);
      const graph = await build({
        alias: {
          "@get-bb/plugin-sdk": join(tasks, "node_modules/@get-bb/plugin-sdk/dist/index.js"),
          "@get-bb/plugin-sdk/app": join(tasks, "node_modules/@get-bb/plugin-sdk/dist/app.js"),
          "@get-bb/plugin-sdk/internal/plugin-app-collector": join(
            tasks,
            "node_modules/@get-bb/plugin-sdk/dist/internal/plugin-app-collector.js",
          ),
          react: join(tasks, "node_modules/react"),
          "react-dom": join(tasks, "node_modules/react-dom"),
        },
        bundle: true,
        define: { "process.env.NODE_ENV": '"production"' },
        entryPoints: [join(here, "local-ui.tsx")],
        format: "esm",
        jsx: "automatic",
        metafile: true,
        minify: true,
        outfile: join(output, "app.js"),
        platform: "browser",
        sourcemap: true,
        target: "chrome120",
        tsconfig: join(tasks, "tsconfig.json"),
      });
      const inputs = Object.keys(graph.metafile.inputs);
      if (
        !inputs.some((x) => x.endsWith("/react.production.js")) ||
        !inputs.some((x) => x.endsWith("/react-dom-client.production.js")) ||
        inputs.some((x) => x.endsWith("/react.development.js"))
      ) {
        throw new Error("Not production React");
      }
      await write("build.json", graph.metafile);
      const css = await compile(await readFile(join(tasks, "tests/preview.css"), "utf-8"), {
        base: join(tasks, "tests"),
        onDependency: () => {
          // Ignore Tailwind dependency notifications during one-shot build.
        },
      });
      const scanner = new Scanner({
        sources: [
          {
            base: tasks,
            negated: false,
            pattern: "{components,editor,shell,views}/**/*.{ts,tsx,css}",
          },
          { base: join(quota, "src"), negated: false, pattern: "**/*.{ts,tsx}" },
        ],
      });
      await writeFile(
        join(output, "lab.css"),
        `${css.build(
          scanner.scan(),
        )}\n:root{--background:white;--foreground:#242424;--muted:#f2f2f2;--muted-foreground:#666;--border:#ddd;--border-hairline:#e5e5e5;--input:#bbb;--popover:white;--popover-foreground:#242424;--primary:#242424;--primary-foreground:white;--accent:#eee;--accent-foreground:#242424;--ring:#777;--radius:6px;--bb-sidebar-row-height:34px}*{box-sizing:border-box}body{margin:0;font:13px/1.43 system-ui}button,input{font:inherit}button[data-nav-item]{background:transparent;border:0}.lab-sidebar{display:none}.lab-ticket[hidden]{display:none!important}.lab-workspace{display:grid;grid-template-columns:60% 40%;height:100vh}.lab-list,.lab-ticket{height:100%;min-width:0;overflow:hidden}.lab-ticket{border-left:1px solid #ddd;display:flex;flex-direction:column}.lab-ticket>div{flex:1;min-height:0}`,
      );
      const hashes = {};
      await Array.fromAsync(["app.js", "app.css", "lab.css", "fixture.json"], async (name) => {
        hashes[name] = createHash("sha256")
          .update(await readFile(join(output, name)))
          .digest("hex");
      });
      await write("provenance.json", {
        commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim(),
        dirty: execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf-8" }),
        hashes,
        node: process.version,
        production: true,
        rows: 413,
      });
      let signalIndex = backend.harness.realtimeSignals.length;
      server = createServer(async (req, res) => {
        try {
          const currentOrigin = `http://127.0.0.1:${server.address().port}`;
          if (req.headers.host !== new URL(currentOrigin).host) {
            return res.writeHead(403).end();
          }
          const path = new URL(req.url, currentOrigin).pathname;
          if (req.method === "POST" && path.startsWith("/api/v1/plugins/tasks-plus/rpc/")) {
            let body = "";
            for await (const chunk of req) {
              body += chunk;
            }
            const result = await backend.call(path.split("/").at(-1), JSON.parse(body));
            const signals = backend.harness.realtimeSignals.slice(signalIndex);
            signalIndex += signals.length;
            return res
              .writeHead(200, { "Content-Type": "application/json" })
              .end(JSON.stringify({ ok: true, result, signals }));
          }
          if (req.method === "GET" && path === "/counts") {
            return res
              .writeHead(200, { "Content-Type": "application/json" })
              .end(JSON.stringify(backend.calls));
          }
          const files = {
            "/app.css": { contentType: "text/css", file: "app.css" },
            "/app.js": { contentType: "text/javascript", file: "app.js" },
            "/app.js.map": { contentType: "text/html", file: "app.js.map" },
            "/fixture.json": { contentType: "application/json", file: "fixture.json" },
            "/lab.css": { contentType: "text/css", file: "lab.css" },
          };
          const asset = files[path];
          if (req.method !== "GET" || (path !== "/" && !asset)) {
            return res.writeHead(403).end();
          }
          const bytes =
            path === "/"
              ? '<!doctype html><title>Owned Tasks HOME LIST 413</title><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/lab.css"><script type="module" src="/app.js"></script>'
              : await readFile(join(output, asset.file));
          res
            .writeHead(200, {
              "Content-Security-Policy":
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'",
              "Content-Type": asset?.contentType ?? "text/html",
            })
            .end(bytes);
        } catch (error) {
          res
            .writeHead(500, { "Content-Type": "application/json" })
            .end(JSON.stringify({ error: error.message, ok: false }));
        }
      });
      resources.server = server;
      await (() => {
        const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
        try {
          server.listen(0, "127.0.0.1", resolvePromise);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
      const origin = `http://127.0.0.1:${server.address().port}`;
      await write("ownership.json", {
        database: backend.databasePath,
        origin,
        pid: process.pid,
        repo,
      });
      console.log(`BB_FIXTURE_READY ${JSON.stringify({ origin })}`);
      await (() => {
        const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
        try {
          process.once("SIGINT", resolvePromise);
          process.once("SIGTERM", resolvePromise);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
    } finally {
      await capture("calls.json", () => backend?.calls ?? []);
    }
  },
  output,
  phase: "home-server",
});
