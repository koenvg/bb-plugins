// All endpoints, data and browser resources are newly owned. No BB CLI or live API.
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import path2 from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fixtureDigest } from "./fixture.mjs";
import { runLocalHarness } from "./local-lifecycle.mjs";
import { measureLocalNavigation } from "./local-measurement.mjs";

const { resolve, join } = path2;
const here = import.meta.dirname;
const repo = resolve(here, "../../..");
const tasks = join(repo, "bb-plugin-tasks-plus");
const quota = join(repo, "bb-plugin-codex-quota");
const requireQuota = createRequire(join(quota, "package.json"));
const { build } = requireQuota("esbuild");
const { compile } = requireQuota("@tailwindcss/node");
const { Scanner } = requireQuota("@tailwindcss/oxide");
/** @type {typeof import("@playwright/test")} */
const { chromium } = requireQuota("@playwright/test");
const [phase] = process.argv.slice(2);
if (!["preview", "latency", "profile"].includes(phase) || !process.argv[3]) {
  throw new Error("Usage: node local-harness.mjs preview|latency|profile NEW_OUTPUT_DIR");
}
const output = resolve(process.argv[3]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf-8" }).trim();

const readSupportedSdkVersions = async function readSupportedSdkVersions() {
  const versions = Object.fromEntries(
    await Promise.all(
      [tasks, quota].map(async (root) => [
        root,
        JSON.parse(
          await readFile(join(root, "node_modules/@get-bb/plugin-sdk/package.json"), "utf-8"),
        ).version,
      ]),
    ),
  );
  const supportedSdkVersion = "0.6.157";
  for (const [root, version] of Object.entries(versions)) {
    if (version !== supportedSdkVersion) {
      throw new Error(
        `Actual SDK mismatch in ${root}: expected ${supportedSdkVersion}, got ${version}`,
      );
    }
  }
  return versions;
};

const writeProductionBundle = async function writeProductionBundle(write) {
  const browserBuild = await build({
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
    target: "chrome120",
    tsconfig: join(tasks, "tsconfig.json"),
  });
  const browserInputs = Object.keys(browserBuild.metafile.inputs);
  if (
    !browserInputs.some((name) => name.endsWith("/react.production.js")) ||
    !browserInputs.some((name) => name.endsWith("/react-dom-client.production.js")) ||
    browserInputs.some(
      (name) =>
        name.includes("/testing/app.js") ||
        name.endsWith("/react.development.js") ||
        name.endsWith("/react-dom-client.development.js"),
    )
  ) {
    throw new Error("Production React dependency graph gate failed");
  }
  await write("browser-build.json", {
    buildMode: "production",
    inputs: browserInputs,
    metafile: browserBuild.metafile,
    minify: true,
  });
};

try {
  await runLocalHarness({
    execute: async ({ ledger, resources, evidence, write, saveLedger }) => {
      ledger.repo = repo;
      ledger.sourceCommit = git("rev-parse", "HEAD");
      ledger.dirtyState = git("status", "--short");
      let backend;
      let server;
      let browserServer;
      let browser;
      let context;
      let page;
      let cdp;
      const { consoleErrors, requests, blocked } = evidence;
      const versions = await readSupportedSdkVersions();
      await mkdir(join(output, "data"), { mode: 0o700 });
      process.env.TMPDIR = join(output, "data");
      await symlink(join(tasks, "node_modules"), join(output, "node_modules"), "dir");
      await build({
        bundle: true,
        entryPoints: [join(here, "local-backend.ts")],
        format: "esm",
        outfile: join(output, "backend.mjs"),
        packages: "external",
        platform: "node",
        target: "node24",
        tsconfig: join(tasks, "tsconfig.json"),
      });
      // Resolve external backend dependencies from this owned checkout, not the evidence directory.
      const file2 = await readFile(join(output, "backend.mjs"), "utf-8");
      const backendSource = file2.replaceAll(
        'from "@get-bb/plugin-sdk/testing"',
        `from ${JSON.stringify(join(tasks, "node_modules/@get-bb/plugin-sdk/dist/testing/index.js"))}`,
      );
      await writeFile(join(output, "backend.mjs"), backendSource);
      const module = await import(join(output, "backend.mjs"));
      backend = module.createLocalBackend("bbp60-navigation-lab");
      resources.backend = backend;
      ledger.database = backend.databasePath;
      await saveLedger();
      // Confirm every fixture read through the schema-validating SDK boundary.
      await Array.fromAsync(backend.fixture.tasks, async (task) => {
        const { task: current } = await backend.call("getTaskByKey", { taskKey: task.key });
        task.revision = current.updatedAt;
      });
      backend.calls.length = 0;
      await write("fixture.json", backend.fixture);
      await writeProductionBundle(write);
      const file3 = await readFile(join(quota, "scripts/preview.css"), "utf-8");
      const cssSource = file3.replace(':where([data-bb-plugin="codex-quota"])', ":where(body)");
      const css = await compile(cssSource, {
        base: join(quota, "scripts"),
        onDependency: () => undefined,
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
      const styles = `${css.build(
        scanner.scan(),
      )}\n:root{--background:white;--foreground:#242424;--muted:#f2f2f2;--muted-foreground:#666;--border:#ddd;--border-hairline:#e5e5e5;--input:#bbb;--popover:white;--popover-foreground:#242424;--primary:#242424;--primary-foreground:white;--card:white;--card-foreground:#242424;--accent:#eee;--accent-foreground:#242424;--ring:#777;--radius:6px;--destructive:#a22;--bb-sidebar-row-height:34px;}*{box-sizing:border-box}body{margin:0;font:13px/1.43 system-ui;background:white;color:#242424}button,input{font:inherit}button{cursor:pointer}button[data-nav-item]{background:transparent;border:0}[data-sidebar="menu-button"]>svg[data-icon-root]{width:16px;height:16px;flex:none}.lab-ticket[hidden]{display:none!important}body>div:not(.lab-sidebar){margin-left:180px;height:900px}.lab-sidebar{position:absolute;inset:0 auto 0 0;width:180px;padding:12px;background:#fafafa;border-right:1px solid #ddd;display:flex;flex-direction:column;justify-content:space-between}.lab-workspace{display:grid;grid-template-columns:580px minmax(0,1fr);height:900px}.lab-list{height:100%;min-width:0;overflow:hidden}.lab-ticket{height:100%;min-width:0;overflow:hidden;border-left:1px solid #ddd;display:flex;flex-direction:column}.lab-ticket>header{height:34px;padding:8px;border-bottom:1px solid #ddd}.lab-ticket>div{flex:1;min-height:0}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}`;
      await write("lab.css", styles);
      const productionCss = await readFile(join(output, "app.css"));
      const appBytes = await readFile(join(output, "app.js"));
      const provenance = {
        buildMode: "production",
        bundleDigest: hash(appBytes),
        cpuThrottlingRate: 1,
        cssCascade: ["app.css", "lab.css"],
        dirtyState: git("status", "--short"),
        fixtureDigest: fixtureDigest(backend.fixture),
        harnessDigest: hash(
          Buffer.concat(
            await Promise.all(
              [
                "local-backend.ts",
                "local-host.tsx",
                "local-ui.tsx",
                "local-identity.mjs",
                "local-harness.mjs",
                "local-lifecycle.mjs",
                "local-measurement.mjs",
              ].map((name) => readFile(join(here, name))),
            ),
          ),
        ),
        hostCssDigest: hash(styles),
        limitations: [
          "Local headless mock ranking only, not installed acceptance.",
          "Production createRoot with a small documented PluginSdkApp host adapter; not the installed BB renderer.",
          "Host layout is a small fixed native-tab double, not the BB renderer or compact drawer.",
          "Actual quota adapter and QuotaBadge run with unavailable synthetic quota; no collector, OAuth or host transport.",
          "The fixture has no comments or files; task-owned file checks require separate provisioning.",
        ],
        machine: { architecture: process.arch, platform: process.platform },
        minify: true,
        mode: phase,
        node: process.version,
        productionCssDigest: hash(productionCss),
        react: JSON.parse(await readFile(join(tasks, "node_modules/react/package.json"), "utf-8"))
          .version,
        reactDom: JSON.parse(
          await readFile(join(tasks, "node_modules/react-dom/package.json"), "utf-8"),
        ).version,
        sdk: versions,
        sourceCommit: git("rev-parse", "HEAD"),
        sourceDigest: hash(
          Buffer.concat(
            await Promise.all(
              git("ls-files", "bb-plugin-tasks-plus", "bb-plugin-codex-quota")
                .split("\n")
                .map(async (name) =>
                  Buffer.concat([Buffer.from(`${name}\0`), await readFile(join(repo, name))]),
                ),
            ),
          ),
        ),
        viewport: [1440, 900],
      };
      evidence.provenance = provenance;
      let signalIndex = backend.harness.realtimeSignals.length;
      server = createServer(async (req, res) => {
        try {
          if (req.headers.host !== ledger.server?.host) {
            return res.writeHead(403).end();
          }
          const path = new URL(req.url, "http://127.0.0.1").pathname;
          if (req.method === "POST" && path.startsWith("/api/v1/plugins/tasks-plus/rpc/")) {
            let text = "";
            for await (const chunk of req) {
              text += chunk;
              if (text.length > 262_144) {
                throw new Error("Body too large");
              }
            }
            const result = await backend.call(path.split("/").at(-1), JSON.parse(text));
            const signals = backend.harness.realtimeSignals.slice(signalIndex);
            signalIndex = backend.harness.realtimeSignals.length;
            return res
              .writeHead(200, { "Content-Type": "application/json" })
              .end(JSON.stringify({ ok: true, result, signals }));
          }
          const files = {
            "/": { contentType: "text/html", file: "index.html" },
            "/app.css": { contentType: "text/css", file: "app.css" },
            "/app.js": { contentType: "text/javascript", file: "app.js" },
            "/fixture.json": { contentType: "application/json", file: "fixture.json" },
            "/lab.css": { contentType: "text/css", file: "lab.css" },
          };
          const asset = files[path];
          if (req.method !== "GET" || !asset) {
            return res.writeHead(403).end();
          }
          const bytes =
            path === "/"
              ? '<!doctype html><html><head><meta charset="utf-8"><title>Owned Tasks navigation lab</title><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/lab.css"></head><body><script type="module" src="/app.js"></script></body></html>'
              : await readFile(join(output, asset.file));
          res
            .writeHead(200, {
              "Content-Security-Policy":
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'",
              "Content-Type": asset.contentType,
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
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolvePromise);
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      ledger.server = { endpoint, host: new URL(endpoint).host, pid: process.pid };
      await saveLedger();
      browserServer = await chromium.launchServer({ headless: true });
      resources.browserServer = browserServer;
      ledger.browser = {
        args: browserServer.process().spawnargs,
        contextId: randomUUID(),
        endpoint: browserServer.wsEndpoint(),
        pid: browserServer.process().pid,
      };
      await saveLedger();
      browser = await chromium.connect(browserServer.wsEndpoint());
      resources.browser = browser;
      context = await browser.newContext({
        serviceWorkers: "block",
        timezoneId: "UTC",
        viewport: { height: 900, width: 1440 },
      });
      resources.context = context;
      await context.route("**/*", (route) =>
        Promise.try(() => {
          const url = new URL(route.request().url());
          if (url.origin !== endpoint) {
            blocked.push(url.href);
            return route.abort("blockedbyclient");
          }
          return route.continue();
        }),
      );
      page = await context.newPage();
      resources.page = page;
      page.on("pageerror", (error) => consoleErrors.push(error.message));
      page.on("request", (request) =>
        requests.push({ method: request.method(), url: request.url() }),
      );
      const loadedResponse = page.waitForResponse(
        (response) => response.url() === `${endpoint}/app.js`,
      );
      await page.goto(endpoint);
      const result2 = await loadedResponse;
      const loadedBundle = await result2.body();
      if (hash(loadedBundle) !== hash(appBytes)) {
        throw new Error("Loaded/served/disk bundle mismatch");
      }
      await page.waitForFunction(() => Boolean(window.lab), null, { timeout: 30_000 });
      await page.waitForSelector('[data-task-key="BENCH-1"] [data-nav-item]');
      await page.locator('[data-task-key="BENCH-1"] [data-nav-item]').click();
      await page.waitForFunction(
        () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-1",
      );
      provenance.production = await page.evaluate(() => window.lab.production);
      provenance.loadedBundleDigest = hash(loadedBundle);
      if (
        provenance.production.buildMode !== "production" ||
        provenance.production.actType !== "undefined" ||
        provenance.production.reactVersion !== provenance.react ||
        provenance.production.sdkTestingRenderer !== false
      ) {
        throw new Error("Runtime production proof failed");
      }
      await page.screenshot({ path: join(output, "early-ui.png") });
      const visibleOrder = await page
        .locator("[data-task-key]")
        .evaluateAll((rows) => rows.map((row) => row.dataset.taskKey ?? null));
      const start = visibleOrder.indexOf(backend.fixture.warmKeys[0]);
      if (
        start === -1 ||
        backend.fixture.warmKeys.some((key, i) => visibleOrder[start + i] !== key)
      ) {
        throw new Error("Warm fixture is not consecutive in actual visible order");
      }
      await write("visible-order.json", visibleOrder);
      provenance.browser = browser.version();
      provenance.browserExecutable = browserServer.process().spawnfile;
      provenance.endpoint = endpoint;
      await write("provenance.json", provenance);
      if (consoleErrors.length) {
        throw new Error(`UI errors: ${consoleErrors.join("; ")}`);
      }
      if (phase !== "preview") {
        cdp = await context.newCDPSession(page);
        resources.cdp = cdp;
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        const move = await measureLocalNavigation({
          cdp,
          evidence,
          fixture: backend.fixture,
          page,
          phase,
          provenance,
          write,
        });
        // Cases never enter the qualified warm result or the profile interval.
        if (phase === "latency") {
          await page.evaluate(() => window.lab.invalidate("BENCH-2"));
          await page.evaluate(() => window.lab.startProbe());
          const invalidation = await move("BENCH-2", "cold");
          await write("invalidation.json", invalidation);
          const coldBefore = await page.evaluate(() => ({
            calls: window.lab.slot.inspection.rpcCalls.filter(
              (call) => call.method === "getTaskByKey" && call.input?.taskKey === "BENCH-80",
            ),
            qualification: window.lab.qualification.ledger.inspect("BENCH-80"),
          }));
          if (coldBefore.qualification.current || coldBefore.calls.length) {
            throw new Error("Cold destination was already requested");
          }
          await page.evaluate(() =>
            document.addEventListener(
              "click",
              () => {
                window.lab.clickStart = performance.now();
              },
              { capture: true, once: true },
            ),
          );
          await page.locator('[data-task-key="BENCH-80"] [data-nav-item]').click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-80",
          );
          await page.evaluate(() =>
            (() => {
              const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
              try {
                requestAnimationFrame(() => requestAnimationFrame(resolvePromise));
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            })(),
          );
          const coldAfter = await page.evaluate((before) => {
            const qualification = window.lab.qualification.ledger.qualify(before.qualification);
            return {
              before,
              classification: "cold",
              identity: window.lab.read(),
              latencyMs: performance.now() - window.lab.clickStart,
              qualification,
              timingMethod:
                "Captured click to matching full content plus two rAF, driver polling included",
            };
          }, coldBefore);
          if (!coldAfter.identity.rendered || coldAfter.identity.detailKey !== "BENCH-80") {
            throw new Error("Cold identity changed");
          }
          await write("cold-selection.json", coldAfter);
          backend.control({ failRead: "BENCH-99" });
          await page.locator('[data-task-key="BENCH-99"] [data-nav-item]').click();
          await page.getByRole("button", { exact: true, name: "Retry" }).first().waitFor();
          await write("failed-read.json", {
            selected: await page.locator('[data-selected="true"]').getAttribute("data-task-key"),
            text: await page.locator(".lab-ticket").innerText(),
          });
          backend.control({ failRead: null });
          const coldRetryBefore = await page.evaluate(() =>
            window.lab.qualification.ledger.inspect("BENCH-99"),
          );
          await page.evaluate(() =>
            document.addEventListener(
              "click",
              () => {
                window.lab.clickStart = performance.now();
              },
              { capture: true, once: true },
            ),
          );
          await page.getByRole("button", { exact: true, name: "Retry" }).first().click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-99",
          );
          await page.evaluate(() =>
            (() => {
              const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
              try {
                requestAnimationFrame(() => requestAnimationFrame(resolvePromise));
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            })(),
          );
          await write(
            "cold-retry.json",
            await page.evaluate((before) => {
              const qualification = window.lab.qualification.ledger.qualify(before);
              return {
                classification: "cold-retry",
                identity: window.lab.read(),
                latencyMs: performance.now() - window.lab.clickStart,
                qualification,
                timingMethod:
                  "Captured Retry click to matching full content plus two rAF, driver polling included",
              };
            }, coldRetryBefore),
          );
          await page.locator('[data-task-key="BENCH-3"] [data-nav-item]').click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-3",
          );
          // Native title editing creates a real pending write and save barrier.
          const input = page.getByRole("textbox", { name: "Task title" });
          await input.click();
          backend.control({ saveDelay: 350 });
          await input.fill(`${backend.fixture.tasks[2].title} pending`);
          const saveStart = Date.now();
          await page.locator('[data-task-key="BENCH-4"] [data-nav-item]').click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-4",
          );
          const elapsedMs = Date.now() - saveStart;
          await write("save-wait.json", {
            calls: backend.calls.filter((call) => call.method === "updateTask"),
            classification: "save-pending",
            elapsedMs,
          });
          backend.control({ failSave: true, saveDelay: 0 });
          await page
            .getByRole("textbox", { name: "Task title" })
            .fill(`${backend.fixture.tasks[3].title} failed draft`);
          await page.locator('[data-task-key="BENCH-5"] [data-nav-item]').click();
          await page.getByRole("button", { exact: true, name: "Retry save" }).waitFor();
          const rowKey = await page.locator('[data-selected="true"]').getAttribute("data-task-key");
          const failedSave = {
            classification: "failed",
            draft: await page.getByRole("textbox", { name: "Task title" }).inputValue(),
            rowKey,
          };
          if (failedSave.rowKey !== "BENCH-4" || !failedSave.draft.endsWith("failed draft")) {
            throw new Error("Failed save lost origin/draft");
          }
          await write("failed-save.json", failedSave);
          backend.control({ failSave: false });
          await page.getByRole("button", { exact: true, name: "Retry save" }).click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-5",
          );
          const heavyStart = Date.now();
          await page.locator('[data-task-key="BENCH-100"] [data-nav-item]').click();
          await page.waitForFunction(
            () => window.lab.read().rendered && window.lab.read().detailKey === "BENCH-100",
          );
          const heavyDescription = await page.evaluate(() => window.lab.read());
          const descriptionMs = Date.now() - heavyStart;
          await write("long-description.json", {
            classification: "long-description",
            description: heavyDescription,
            descriptionMs,
          });
        }
      }
      if (blocked.length) {
        throw new Error("Unexpected external network attempt");
      }
      if (consoleErrors.length) {
        throw new Error(`UI errors: ${consoleErrors.join("; ")}`);
      }
    },
    output,
    phase,
  });
} catch (error) {
  process.exitCode = 1;
  console.error(error.stack);
}
console.log(output);
