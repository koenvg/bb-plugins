import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "bun:test";

const { basename, join } = nodePath;

const repository = fileURLToPath(new URL("../", import.meta.url));
const previews = [
  {
    entry: "tests/preview-server.ts",
    key: "BROWSER_ANNOTATE_PREVIEW_PORT",
    marker: "Browser Annotate Modal Fixture",
    name: "browser-annotate",
    path: "/",
  },
  {
    entry: "scripts/preview-server.mjs",
    key: "CODEX_QUOTA_PREVIEW_PORT",
    marker: "calendar.js",
    name: "codex-quota",
    path: "/calendar.html",
  },
  {
    entry: "tests/preview-server.ts",
    key: "COMPOSE_CHAT_PREVIEW_PORT",
    marker: "/dist/app.js",
    name: "compose-chat",
    path: "/tests/preview.html",
  },
  {
    entry: "tests/preview-server.ts",
    key: "MARKDOWN_READER_PREVIEW_PORT",
    marker: "/tests/preview.tsx",
    name: "markdown-reader",
    path: "/",
  },
  {
    entry: "tests/preview-server.ts",
    key: "BB_FIXTURE_PORT",
    marker: "./preview.tsx",
    name: "tasks-plus",
    path: "/tests/preview.html",
  },
  {
    entry: "tests/preview-server.mjs",
    key: "PI_SUBAGENTS_PREVIEW_PORT",
    marker: "/app.js",
    name: "pi-subagents-provider",
    path: "/",
  },
];
const start = function start(preview, parent, port, flags, preload, runtime, extraEnv) {
  const args = flags ?? [];
  const env = { ...process.env, TEMP: parent, TMP: parent, TMPDIR: parent };
  delete env.BB_FIXTURE_RUN_DIR;
  delete env.BB_FIXTURE_PORT;
  Reflect.deleteProperty(env, preview.key);
  if (port !== undefined) {
    env[preview.key] = port;
  }
  if (preload) {
    env.DEBUG = "vite:deps";
  }
  if (runtime) {
    env.BB_PLAYWRIGHT_RUNTIME = runtime;
  }
  if (extraEnv) {
    Object.assign(env, extraEnv);
  }
  const child = spawn(
    process.execPath,
    [...(preload ? ["--preload", preload] : []), preview.entry, ...args],
    {
      cwd: join(repository, `bb-plugin-${preview.name}`),
      env,
      stdio: [preload ? "pipe" : "ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  let output = "";
  const { promise: readiness, resolve: ready } = Promise.withResolvers();
  child.stdout.on("data", (data) => {
    output += data.toString();
    const match = output.match(/Synthetic preview ready at (?<origin>http:\/\/127\.0\.0\.1:\d+)/u);
    if (match) {
      ready(match[1]);
    }
  });
  child.stderr.on("data", (data) => (output += data.toString()));
  return {
    child,
    exited,
    output: () => output,
    ready() {
      return Promise.try(() =>
        Promise.race([
          readiness,
          exited.then(() => {
            throw new Error(output);
          }),
          delay(15_000).then(() => {
            throw new Error(`Readiness timed out: ${output}`);
          }),
        ]),
      );
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        let timedOut = false;
        const watchdog = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, 5000);
        try {
          await exited;
          assert.equal(timedOut, false, output);
        } finally {
          clearTimeout(watchdog);
        }
      }
    },
  };
};
for (const preview of previews) {
  test(`${preview.name} real ephemeral bind, strict refusal and owned cleanup`, async () => {
    const parent = await mkdtemp(join(tmpdir(), "preview-contract-"));
    const owners = [];
    let moduleDirectory;
    await writeFile(join(parent, "historical.png"), "keep");
    const dist = join(repository, `bb-plugin-${preview.name}`, "dist");
    const before = await readdir(dist).catch((error) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });
    try {
      if (preview.name === "markdown-reader") {
        moduleDirectory = await mkdtemp(
          join(repository, "bb-plugin-markdown-reader/tests/browser-hmr-contract-"),
        );
        await writeFile(
          join(moduleDirectory, "live.ts"),
          'export const marker = "before"; if (import.meta.hot) import.meta.hot.accept();',
        );
      }
      const first = start(preview, parent);
      owners.push(first);
      const origin = await first.ready();
      const second = start(
        preview,
        parent,
        undefined,
        preview.name === "markdown-reader" ? ["--port=0", "--strictPort"] : [],
      );
      owners.push(second);
      const secondOrigin = await second.ready();
      assert.notEqual(secondOrigin, origin);
      const response = await fetch(origin + preview.path);
      assert.equal(response.status, 200);
      const result = await response.text();
      assert.ok(result.includes(preview.marker));
      if (preview.name === "compose-chat") {
        assert.equal(response.headers.get("cache-control"), "no-store");
        const result2 = await fetch(origin + preview.path, { method: "HEAD" });
        assert.equal(result2.status, 200);
        const result3 = await fetch(origin + preview.path, { method: "HEAD" });
        assert.equal(await result3.text(), "");
        const result4 = await fetch(origin + preview.path, { method: "POST" });
        assert.equal(result4.status, 404);
      }
      if (preview.name === "codex-quota") {
        assert.ok(response.headers.get("content-security-policy").includes("connect-src 'none'"));
        const result5 = await fetch(`${origin}/speed-fixture.mjs`);
        assert.equal(result5.status, 404);
      }
      if (preview.name === "markdown-reader") {
        const result6 = await fetch(`${origin}/tests/preview.tsx`);
        assert.equal(result6.status, 200);
        const modulePath = `/tests/${moduleDirectory.split("/").at(-1)}/live.ts`;
        const moduleFile = join(moduleDirectory, "live.ts");
        const initialModule = await fetch(origin + modulePath);
        assert.equal(initialModule.status, 200);
        const result7 = await initialModule.text();
        assert.ok(result7.includes('marker = "before"'));
        const ws = new WebSocket(`${origin.replace("http:", "ws:")}/`, "vite-hmr");
        const message = (type) =>
          (() => {
            const { promise, resolve, reject } = Promise.withResolvers();
            const listeners = new AbortController();
            const timerRef = { current: undefined };
            const finish = () => {
              clearTimeout(timerRef.current);
              listeners.abort();
            };
            timerRef.current = setTimeout(() => {
              finish();
              reject(new Error(`Missing HMR ${type} on owned listener`));
            }, 5000);
            ws.addEventListener(
              "message",
              (event) => {
                const value = JSON.parse(event.data);
                if (value.type === type) {
                  finish();
                  resolve(value);
                }
              },
              { signal: listeners.signal },
            );
            ws.addEventListener(
              "error",
              (error) => {
                finish();
                reject(error);
              },
              { signal: listeners.signal },
            );
            return promise;
          })();
        try {
          await message("connected");
          const update = message("update");
          await writeFile(
            moduleFile,
            'export const marker = "after"; if (import.meta.hot) import.meta.hot.accept();',
          );
          const receipt = await update;
          assert.equal(receipt.type, "update");
          assert.equal(receipt.updates[0].path, modulePath);
          assert.equal(receipt.updates[0].acceptedPath, modulePath);
          const updatedModule = await fetch(
            `${origin + modulePath}?t=${receipt.updates[0].timestamp}`,
          );
          assert.equal(updatedModule.status, 200);
          const result8 = await updatedModule.text();
          assert.ok(result8.includes('marker = "after"'));
        } finally {
          ws.close();
        }
      }
      const result9 = await fetch(`${origin}/../package.json`);
      assert.equal(
        result9.status,
        ["markdown-reader", "tasks-plus"].includes(preview.name) ? 200 : 404,
      );
      const conflict =
        preview.name === "markdown-reader"
          ? start(preview, parent, "0", ["--port", new URL(origin).port, "--strictPort"])
          : start(preview, parent, new URL(origin).port);
      owners.push(conflict);
      const result10 = await conflict.exited;
      assert.notEqual(result10[0], 0);
      assert.match(conflict.output(), /EADDRINUSE/u);
      const result11 = await fetch(origin + preview.path);
      assert.equal(result11.status, 200);
      const invalid = start(preview, parent, "");
      owners.push(invalid);
      const result12 = await invalid.exited;
      assert.notEqual(result12[0], 0);
      assert.match(invalid.output(), /Invalid .*port|Invalid .*PORT/u);
      await first.stop();
      await assert.rejects(fetch(origin + preview.path));
      const result13 = await fetch(secondOrigin + preview.path);
      assert.equal(result13.status, 200);
      await Promise.all(owners.map((owner) => owner.stop()));
      if (preview.name === "tasks-plus") {
        assert.doesNotMatch(first.output(), /WebSocket server error/u);
        assert.doesNotMatch(second.output(), /WebSocket server error/u);
      }
      assert.deepEqual(await readdir(parent), ["historical.png"]);
      assert.equal(await readFile(join(parent, "historical.png"), "utf-8"), "keep");
      assert.deepEqual(
        await readdir(dist).catch((error) => {
          if (error.code === "ENOENT") {
            return null;
          }
          throw error;
        }),
        before,
      );
      await assert.rejects(fetch(origin + preview.path));
    } finally {
      await Promise.all(owners.map((owner) => owner.stop()));
      await rm(parent, { force: true, recursive: true });
      if (moduleDirectory) {
        await rm(moduleDirectory, { force: true, recursive: true });
      }
    }
  }, 45_000);
  if (!["browser-annotate", "compose-chat"].includes(preview.name)) {
    test(`${preview.name} direct cancellation adopts its fresh startup directory`, async () => {
      const parent = await mkdtemp(join(tmpdir(), "preview-startup-contract-"));
      const owner = start(preview, parent);
      try {
        {
          const runStep = async () => {
            const result = await readdir(parent);
            if (result.length) {
              return { kind: "break" };
            }
            if (owner.child.exitCode !== null) {
              throw new Error(owner.output());
            }
            await delay(1);
          };
          for await (const stepResult of (async function* pollDirectory() {
            for (let n = 0; n < 1000; n += 1) {
              yield runStep();
            }
          })()) {
            if (stepResult?.kind === "break") {
              break;
            }
          }
        }
        owner.child.kill("SIGTERM");
        const result2 = await owner.exited;
        assert.equal(result2[0], 0, owner.output());
        assert.equal(owner.output().includes("Synthetic preview ready"), false);
        assert.deepEqual(await readdir(parent), []);
      } finally {
        await owner.stop();
        await rm(parent, { force: true, recursive: true });
      }
    }, 20_000);
  }
}

for (const [runtime, mode] of [
  ["bun", "failure"],
  ["bun", "cancellation"],
  ["node", "failure"],
  ["node", "cancellation"],
]) {
  test(`tasks-plus runner ${mode} (${runtime}) removes only its listener and cache`, async () => {
    const parent = await mkdtemp(join(tmpdir(), "tasks-runner-contract-"));
    const preview = previews.find((runningPreview) => runningPreview.name === "tasks-plus");
    const peer = start(preview, parent);
    let owner;
    try {
      const heldConfig = join(parent, "held-playwright.config.mjs");
      await writeFile(
        heldConfig,
        'console.log("TASKS_PLAYWRIGHT_HELD"); await new Promise(() => setInterval(() => {}, 1000)); export default {};',
      );
      const peerOrigin = await peer.ready();
      const before = await readdir(parent);
      owner = start(
        { ...preview, entry: "../scripts/browser-fixture-runner.mjs" },
        parent,
        undefined,
        [
          preview.entry,
          "30000",
          ...(mode === "failure"
            ? ["--unknown-fixture-option"]
            : ["--list", "--config", heldConfig]),
        ],
        undefined,
        runtime,
      );
      const origin = await owner.ready();
      assert.notEqual(origin, peerOrigin);
      if (mode === "cancellation") {
        const deadline = Date.now() + 10_000;
        for await (const _ of (async function* waitForHold() {
          while (!owner.output().includes("TASKS_PLAYWRIGHT_HELD") && Date.now() < deadline) {
            yield delay(20);
          }
        })()) {
          continue;
        }
        assert.ok(owner.output().includes("TASKS_PLAYWRIGHT_HELD"), owner.output());
        owner.child.kill("SIGTERM");
      }
      const result = await owner.exited;
      assert.equal(result[0], mode === "cancellation" ? 143 : 1, owner.output());
      await assert.rejects(fetch(origin + preview.path));
      const result2 = await fetch(peerOrigin + preview.path);
      assert.equal(result2.status, 200);
      assert.deepEqual(await readdir(parent), before);
    } finally {
      await owner?.stop();
      await peer.stop();
      await rm(parent, { force: true, recursive: true });
    }
  }, 30_000);
}

for (const [previewName, crawlEnded] of [
  ["markdown-reader", false],
  ["markdown-reader", true],
  ["tasks-plus", false],
  ["tasks-plus", true],
]) {
  test(`${previewName} drains writers (crawl ended ${crawlEnded})`, async () => {
    const parent = await mkdtemp(join(tmpdir(), "preview-optimizer-contract-"));
    const preview = previews.find((runningPreview) => runningPreview.name === previewName);
    const preload = fileURLToPath(
      new URL("fixtures/markdown-optimizer-preload.mjs", import.meta.url),
    );
    const dist = join(repository, `bb-plugin-${previewName}/dist`);
    const readDist = () =>
      readdir(dist).catch((readError) => {
        if (readError.code === "ENOENT") {
          return null;
        }
        throw readError;
      });
    const before = await readDist();
    const owner = start(preview, parent, "0", [], preload);
    const other = start(preview, parent, "0");
    const events = [];
    const waiters = new Map();
    const released = new Set();
    const command = (gate) => {
      if (released.has(gate)) {
        return;
      }
      released.add(gate);
      owner.child.stdin.write(`${gate}\n`);
    };
    const record = (event) => {
      events.push(event);
      waiters.get(event)?.();
      // Draining releases the real writer before removal. The fallback exposes the unfixed leak.
      if (event === "processing-read" || event === "cache-removed") {
        command("writer");
      }
    };
    let stderr = "";
    owner.child.stderr.on("data", (data) => {
      stderr += data.toString();
      let newline;
      while ((newline = stderr.indexOf("\n")) !== -1) {
        const line = stderr.slice(0, newline);
        stderr = stderr.slice(newline + 1);
        if (line.startsWith("OPTIMIZER ")) {
          record(JSON.parse(line.slice(10)).event);
        }
        if (line.includes("static imports crawl ended")) {
          record("crawl-ended");
        }
      }
    });
    const wait = (event) =>
      Promise.race([
        events.includes(event)
          ? Promise.resolve()
          : (() => {
              const { promise, resolve, reject } = Promise.withResolvers();
              try {
                waiters.set(event, resolve);
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            })(),
        owner.exited.then(() => {
          throw new Error(`Exited before ${event}: ${owner.output()}`);
        }),
      ]);
    const watchdog = setTimeout(() => owner.child.kill("SIGKILL"), 15_000);
    try {
      await writeFile(join(parent, "historical.png"), "keep");
      const origin = await owner.ready();
      const otherOrigin = await other.ready();
      const [, otherCache] = other.output().match(/Synthetic preview ready at .* \((?<url>.+)\)/u);
      await wait("scan-held");
      if (crawlEnded) {
        await wait("crawl-held");
        command("crawl");
        await wait("crawl-ended");
      }
      if (previewName === "tasks-plus") {
        const html = await fetch(`${origin}/tests/preview.html`);
        assert.equal(html.status, 200);
        await html.text();
      }
      owner.child.kill("SIGTERM");
      await wait("shutdown-scan-read");
      command("scan");
      if (!crawlEnded) {
        command("crawl");
      }
      await wait("writer-held");
      const status = await owner.exited;
      console.log(`Optimizer boundary trace (crawl ended ${crawlEnded}): ${events.join(", ")}`);
      assert.deepEqual(status, [0, null], owner.output());
      assert.throws(() => process.kill(owner.child.pid, 0), { code: "ESRCH" });
      await assert.rejects(fetch(`${origin}/`));
      assert.equal(await readFile(join(parent, "historical.png"), "utf-8"), "keep");
      assert.equal(process.kill(other.child.pid, 0), true);
      const response = await fetch(`${otherOrigin}/package.json`);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.name, `bb-plugin-${previewName}`);
      const result2 = await readdir(parent);
      assert.deepEqual(result2.toSorted(), ["historical.png", basename(otherCache)].toSorted());
      assert.deepEqual(await readDist(), before);
      assert.ok(events.includes("writer-finished"), owner.output());
      assert.ok(
        events.indexOf("writer-finished") < events.indexOf("cache-removing"),
        owner.output(),
      );
      await other.stop();
      assert.deepEqual(await other.exited, [0, null], other.output());
      assert.throws(() => process.kill(other.child.pid, 0), { code: "ESRCH" });
      await assert.rejects(fetch(`${otherOrigin}/package.json`));
      assert.deepEqual(await readdir(parent), ["historical.png"]);
    } finally {
      clearTimeout(watchdog);
      if (owner.child.exitCode === null && owner.child.signalCode === null) {
        owner.child.kill("SIGKILL");
      }
      await owner.exited;
      await other.stop();
      await rm(parent, { force: true, recursive: true });
    }
  }, 20_000);
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`markdown-reader immediate HTML shutdown with pending warmup (${signal})`, async () => {
    const parent = await mkdtemp(join(tmpdir(), "preview-html-shutdown-"));
    const preview = previews.find((runningPreview) => runningPreview.name === "markdown-reader");
    const preload = fileURLToPath(
      new URL("fixtures/markdown-html-shutdown-preload.mjs", import.meta.url),
    );
    const dist = join(repository, "bb-plugin-markdown-reader/dist");
    const readDist = () =>
      readdir(dist).catch((readError) => {
        if (readError.code === "ENOENT") {
          return null;
        }
        throw readError;
      });
    const before = await readDist();
    const owner = start(preview, parent, "0", [], preload);
    const other = start(preview, parent, "0");
    const events = [];
    const waiters = new Map();
    let buffer = "";
    let released = false;
    owner.child.stderr.on("data", (data) => {
      buffer += data.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("HTML_SHUTDOWN ")) {
          continue;
        }
        const event = line.slice(14);
        events.push(event);
        waiters.get(event)?.();
        // The old close path must release the real build too, so a timeout proves a Vite stall.
        if (!released && (event === "shutdown-processing-read" || event === "optimizer-close")) {
          released = true;
          owner.child.stdin.write("writer\n");
        }
      }
    });
    const wait = (event) =>
      Promise.race([
        events.includes(event)
          ? Promise.resolve()
          : (() => {
              const { promise, resolve, reject } = Promise.withResolvers();
              try {
                waiters.set(event, resolve);
              } catch (setupError) {
                reject(setupError);
              }
              return promise;
            })(),
        owner.exited.then(() => {
          throw new Error(`Exited before ${event}: ${owner.output()}`);
        }),
      ]);
    const watchdog = setTimeout(() => {
      for (const child of [owner.child, other.child]) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    }, 15_000);
    try {
      await writeFile(join(parent, "historical.png"), "keep");
      const origin = await owner.ready();
      const otherOrigin = await other.ready();
      const [, otherCache] = other.output().match(/Synthetic preview ready at .* \((?<url>.+)\)/u);
      const response = await fetch(`${origin}/`);
      assert.equal(response.status, 200);
      const result = await response.text();
      assert.ok(result.includes("/tests/preview.tsx"));
      await wait("writer-held");
      await wait("optimized-load-pending");
      owner.child.kill(signal);
      const status = await owner.exited;
      console.log(
        `HTML shutdown trace (${signal}): ${events.join(", ")}; exit ${JSON.stringify(status)}`,
      );
      assert.deepEqual(status, [0, null], owner.output());
      assert.ok(events.includes("writer-released"), owner.output());
      assert.ok(events.includes("writer-settled"), owner.output());
      assert.throws(() => process.kill(owner.child.pid, 0), { code: "ESRCH" });
      await assert.rejects(fetch(`${origin}/`));
      assert.equal(await readFile(join(parent, "historical.png"), "utf-8"), "keep");
      const result2 = await readdir(parent);
      assert.deepEqual(result2.toSorted(), ["historical.png", basename(otherCache)].toSorted());
      assert.equal(process.kill(other.child.pid, 0), true);
      const otherResponse = await fetch(`${otherOrigin}/`);
      assert.equal(otherResponse.status, 200);
      const result3 = await otherResponse.text();
      assert.ok(result3.includes("/tests/preview.tsx"));
      other.child.kill(signal);
      assert.deepEqual(await other.exited, [0, null], other.output());
      assert.throws(() => process.kill(other.child.pid, 0), { code: "ESRCH" });
      await assert.rejects(fetch(`${otherOrigin}/`));
      assert.deepEqual(await readdir(parent), ["historical.png"]);
      assert.deepEqual(await readDist(), before);
    } finally {
      clearTimeout(watchdog);
      for (const child of [owner.child, other.child]) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      await Promise.all([owner.exited, other.exited]);
      await rm(parent, { force: true, recursive: true });
    }
  }, 20_000);
}

test("tasks-plus drains a pending transform before closing its watcher", async () => {
  const parent = await mkdtemp(join(tmpdir(), "tasks-transform-contract-"));
  const moduleDirectory = await mkdtemp(join(repository, "packages/tasks-watch-contract-"));
  await writeFile(
    join(moduleDirectory, "tsconfig.json"),
    '{"compilerOptions":{"target":"ES2022"}}',
  );
  await writeFile(
    join(moduleDirectory, "entry.ts"),
    'export const marker: string = "owned transform";',
  );
  const loader = join(repository, "bb-plugin-tasks-plus/tests", `${basename(moduleDirectory)}.ts`);
  await writeFile(
    loader,
    `export { marker } from ${JSON.stringify(join(moduleDirectory, "entry.ts"))};`,
  );
  const preview = previews.find((runningPreview) => runningPreview.name === "tasks-plus");
  const preload = fileURLToPath(new URL("fixtures/tasks-transform-preload.mjs", import.meta.url));
  const owner = start(preview, parent, "0", [], preload);
  const watchdog = setTimeout(() => owner.child.kill("SIGKILL"), 15_000);
  let request;
  const wait = async (event) => {
    const marker = JSON.stringify({ event });
    const deadline = Date.now() + 10_000;
    for await (const _ of (async function* waitForEvent() {
      while (!owner.output().includes(marker) && Date.now() < deadline) {
        yield delay(10);
      }
    })()) {
      continue;
    }
    assert.ok(owner.output().includes(marker), owner.output());
  };
  try {
    const origin = await owner.ready();
    await wait("optimizer-ready");
    request = fetch(`${origin}/tests/${basename(loader)}`).catch(() => null);
    await wait("tsconfig-held");
    owner.child.kill("SIGTERM");
    await wait("environment-close-started");
    owner.child.stdin.end("release\n");
    assert.deepEqual(await owner.exited, [0, null], owner.output());
    const events = owner
      .output()
      .split("\n")
      .filter((line) => line.startsWith("TRANSFORM "))
      .map((line) => JSON.parse(line.slice("TRANSFORM ".length)).event);
    console.log(`Transform shutdown trace: ${events.join(", ")}`);
    assert.equal(events.includes("late-watch-add"), false, owner.output());
    const environmentFinished = events.indexOf("environment-close-finished");
    assert.ok(
      environmentFinished !== -1 && environmentFinished < events.indexOf("watcher-close-started"),
      owner.output(),
    );
    assert.deepEqual(await readdir(parent), []);
    await assert.rejects(fetch(origin + preview.path));
  } finally {
    clearTimeout(watchdog);
    if (owner.child.exitCode === null && owner.child.signalCode === null) {
      owner.child.stdin.end("release\n");
    }
    await owner.stop();
    await request;
    await rm(parent, { force: true, recursive: true });
    await rm(loader, { force: true });
    await rm(moduleDirectory, { force: true, recursive: true });
  }
}, 25_000);

test("tasks-plus serves isolated project settings fixture from BB_FIXTURE_RUN_DIR without Vite reloads", async () => {
  const parent = await mkdtemp(join(tmpdir(), "tasks-project-settings-contract-"));
  const runDir = join(parent, "run");
  const isolatedDir = join(runDir, "project-settings-preview");
  const preview = previews.find((runningPreview) => runningPreview.name === "tasks-plus");
  const publicDir = join(repository, "bb-plugin-tasks-plus/public/project-settings-preview");
  const readPublicDir = async () => {
    try {
      return await readdir(publicDir);
    } catch (error) {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };
  const beforePublic = await readPublicDir();
  await mkdir(runDir, { recursive: true });
  const owner = start(preview, parent, "0", [], undefined, undefined, {
    BB_FIXTURE_RUN_DIR: runDir,
  });
  try {
    const origin = await owner.ready();
    const missing = await fetch(`${origin}/project-settings-preview/table.html`);
    assert.equal(missing.status, 404);
    await mkdir(isolatedDir, { recursive: true });
    await writeFile(join(runDir, "secret.txt"), "do not serve");
    await writeFile(join(isolatedDir, "table.html"), "<!doctype html><title>isolated</title>");
    await writeFile(join(isolatedDir, "preview.js"), "console.log('isolated');");
    const html = await fetch(`${origin}/project-settings-preview/table.html?check=1`);
    assert.equal(html.status, 200);
    assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(html.headers.get("cache-control"), "no-store");
    assert.equal(await html.text(), "<!doctype html><title>isolated</title>");
    const head = await fetch(`${origin}/project-settings-preview/table.html`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const script = await fetch(`${origin}/project-settings-preview/preview.js`);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(await script.text(), "console.log('isolated');");
    const post = await fetch(`${origin}/project-settings-preview/table.html`, { method: "POST" });
    assert.equal(post.status, 404);
    const escape = await fetch(`${origin}/project-settings-preview/..%2fsecret.txt`);
    assert.equal(escape.status, 404);
    await delay(200);
    assert.doesNotMatch(owner.output(), /page reload/u);
    assert.deepEqual(await readPublicDir(), beforePublic);
  } finally {
    await owner.stop();
    await rm(parent, { force: true, recursive: true });
  }
}, 20_000);
