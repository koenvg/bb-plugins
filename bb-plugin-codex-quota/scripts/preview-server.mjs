import { build } from "esbuild";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { reportPreviewReady } from "../../scripts/browser-fixture-runner.mjs";

const { dirname, join } = nodePath;
const scripts = import.meta.dirname;
const packageRoot = dirname(scripts);
const requested = process.env.CODEX_QUOTA_PREVIEW_PORT ?? process.env.BB_FIXTURE_PORT ?? "0";
if (!/^\d+$/u.test(requested) || Number(requested) > 65_535) {
  throw new Error("Invalid CODEX_QUOTA_PREVIEW_PORT (expected 0 through 65535)");
}
const port = Number(requested);
const suites = [
  "activity",
  "collector",
  "identity",
  `import`,
  "calendar",
  "native-usage",
  "saved",
  "footer",
];
let root;
let server;
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
try {
  root = await mkdtemp(join(process.env.BB_FIXTURE_RUN_DIR ?? tmpdir(), "codex-quota-preview-"));
  cancellation.signal.throwIfAborted();
  // Node also runs this preview lifecycle test. Compile .js-to-.ts source imports before loading.
  const fixtureArtifact = join(root, "native-usage-fixture.mjs");
  await build({
    bundle: true,
    entryPoints: [join(scripts, "prepare-native-usage-fixture.ts")],
    format: "esm",
    outfile: fixtureArtifact,
    platform: "node",
    plugins: [
      {
        name: "fixture-dependencies",
        setup(builder) {
          const dependency = /^[^./]/u;
          // esbuild compiles the filter in Go, where Unicode is implicit and the u flag is invalid.
          const filter = new RegExp(dependency.source, dependency.flags.replace("u", ""));
          // Keep installed dependencies at their real package roots, including Pi's runtime metadata.
          builder.onResolve({ filter }, (args) => ({
            external: true,
            path: import.meta.resolve(args.path),
          }));
        },
      },
    ],
  });
  cancellation.signal.throwIfAborted();
  const { prepareNativeUsageFixture } = await import(pathToFileURL(fixtureArtifact).href);
  const nativeUsageReports = await prepareNativeUsageFixture(join(packageRoot, "fixtures"));
  cancellation.signal.throwIfAborted();
  const css = await compile(await readFile(join(scripts, "preview.css"), "utf-8"), {
    base: scripts,
    onDependency() {
      // Static preview stylesheet has no watched dependency graph.
    },
  });
  cancellation.signal.throwIfAborted();
  const scanner = new Scanner({
    sources: [
      { base: join(packageRoot, "src"), negated: false, pattern: "**/*" },
      { base: scripts, negated: false, pattern: "*-preview.tsx" },
    ],
  });
  await writeFile(join(root, "app.css"), css.build(scanner.scan()));
  const html = await readFile(join(scripts, "activity-preview.html"), "utf-8");
  const buildSuite = async (index) => {
    if (index >= suites.length) {
      return;
    }
    const suite = suites[index];
    cancellation.signal.throwIfAborted();
    await build({
      bundle: true,
      // The public SDK testing renderer uses React.act, which requires the development build.
      define: {
        __NATIVE_USAGE_REPORTS__: JSON.stringify(nativeUsageReports),
        "process.env.NODE_ENV": '"development"',
      },
      entryPoints: [join(scripts, `${suite}-preview.tsx`)],
      format: "esm",
      jsx: "automatic",
      outfile: join(root, `${suite}.js`),
      platform: "browser",
    });
    await writeFile(
      join(root, `${suite}.html`),
      html
        .replace("activity-preview.js", `${suite}.js`)
        .replace('href="app.css"', 'href="/app.css"'),
    );
    await buildSuite(index + 1);
  };
  await buildSuite(0);
  cancellation.signal.throwIfAborted();
  server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    const name = path === "/" ? "activity.html" : path.slice(1);
    if (
      !["app.css", ...suites.flatMap((suite) => [`${suite}.js`, `${suite}.html`])].includes(name)
    ) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(join(root, name));
      let contentType = "text/html";
      if (name.endsWith(".js")) {
        contentType = "text/javascript";
      } else if (name.endsWith(".css")) {
        contentType = "text/css";
      }
      response
        .writeHead(200, {
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'",
          "Content-Type": contentType,
        })
        .end(body);
    } catch {
      response.writeHead(500).end();
    }
  });
  const started = Promise.withResolvers();
  try {
    server.once("error", started.reject);
    server.listen(port, "127.0.0.1", started.resolve);
  } catch (error) {
    started.reject(error);
  }
  await started.promise;
  cancellation.signal.throwIfAborted();
  const { origin } = new URL(`http://127.0.0.1:${server.address().port}`);
  console.log(`Synthetic preview ready at ${origin} (${root})`);
  reportPreviewReady(origin);
  await once(cancellation.signal, "abort");
} catch (error) {
  if (!cancellation.signal.aborted) {
    throw error;
  }
} finally {
  try {
    if (server?.listening) {
      const closed = promisify(server.close).call(server);
      server.closeAllConnections();
      await closed;
    }
  } finally {
    if (root) {
      await rm(root, { force: true, recursive: true });
    }
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
