import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { fixtureRpc, workload, workloadNames } from "./workloads.mjs";

const { values } = parseArgs({
  options: {
    root: { type: "string", multiple: true },
    runs: { type: "string", default: "10" },
    workload: { type: "string", multiple: true },
    out: { type: "string" },
    profile: { type: "string" },
    check: { type: "boolean" },
  },
});
const packageDir = resolve(import.meta.dir, "../..");
const roots = (values.root ?? [packageDir]).map((root) => resolve(root));
const runs = Number(values.runs);
const names = values.workload ?? workloadNames;
const out = resolve(
  values.out ?? join(process.env.BB_THREAD_STORAGE ?? tmpdir(), `perf-${Date.now()}`),
);
assert(Number.isInteger(runs) && runs > 0);
assert(names.every((name) => workloadNames.includes(name)));
assert(
  values.profile === undefined ||
    ["initial", "context", "scroll", "switch", "reveal"].includes(values.profile),
);
assert(new Set(roots).size === roots.length);
await mkdir(out, { recursive: true });

async function bundle(root) {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "fixture.tsx")],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    sourcemap: values.profile ? "inline" : "none",
    plugins: [
      {
        name: "perf-fixture",
        setup(build) {
          build.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({
            path: join(import.meta.dir, "fake-sdk.tsx"),
          }));
          build.onResolve({ filter: /^\.\.\/\.\.\/ui\/changes-tab$/ }, () => ({
            path: Bun.resolveSync("./ui/changes-tab", root),
          }));
          build.onResolve({ filter: /^@\// }, ({ path }) => ({
            path: Bun.resolveSync(`./${path.slice(2)}`, root),
          }));
          build.onResolve({ filter: /^(?![./@])|^@(?!\/)[^/]+\// }, ({ path, importer }) =>
            importer.includes("/node_modules/")
              ? undefined
              : { path: Bun.resolveSync(path, packageDir) },
          );
        },
      },
    ],
  });
  assert(built.success, built.logs.map(String).join("\n"));
  return built.outputs[0].text();
}

function probe() {
  const state = { peakHeapBytes: 0, click: 0, longTasks: [] };
  window.__marks = state;
  new PerformanceObserver((list) =>
    state.longTasks.push(
      ...list.getEntries().map(({ duration, startTime }) => ({ duration, startTime })),
    ),
  ).observe({ type: "longtask", buffered: true });
  document.addEventListener(
    "click",
    () => {
      state.click = performance.now();
    },
    true,
  );
  function measureHeap() {
    state.peakHeapBytes = Math.max(state.peakHeapBytes, performance.memory.usedJSHeapSize);
    requestAnimationFrame(measureHeap);
  }
  requestAnimationFrame(measureHeap);
  window.__lineVisible = ({ path, line, text, row = "change-addition" }) => {
    const area = document.querySelector("[data-diff-scroll-area]");
    const host = area?.querySelector(`section[data-path="${CSS.escape(path)}"] diffs-container`);
    const data = host?.shadowRoot?.querySelectorAll(`[data-line="${line}"]`);
    if (!data) return false;
    const viewport = area.getBoundingClientRect();
    return Array.from(data).some((node) => {
      if (row !== "either" && node.dataset.lineType !== row) return false;
      if (!node.textContent.includes(text)) return false;
      const rect = node.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
  };
}

async function lineTime(page, proof, click = false) {
  return page
    .waitForFunction(
      ({ proof, click }) => {
        if (click && window.__marks.click === 0) return false;
        return (
          window.__lineVisible(proof) && performance.now() - (click ? window.__marks.click : 0)
        );
      },
      { proof, click },
    )
    .then((handle) => handle.jsonValue())
    .catch((error) => {
      throw new Error(
        `Expected visible ${proof.row ?? "addition"} at ${proof.path}:${proof.line}: ${proof.text}`,
        { cause: error },
      );
    });
}

async function clickTime(page, locator, proof) {
  await page.evaluate(() => {
    window.__marks.click = 0;
  });
  const [elapsed] = await Promise.all([lineTime(page, proof, true), locator.click()]);
  return elapsed;
}

async function scroll(page) {
  const area = await page.locator("[data-diff-scroll-area]").boundingBox();
  assert(area);
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  const releaseOutlinePinPx = 1;
  await page.mouse.wheel(0, releaseOutlinePinPx);
  return page.evaluate(async () => {
    const area = document.querySelector("[data-diff-scroll-area]");
    const gaps = [];
    let steps = 0;
    const frame = () => new Promise(requestAnimationFrame);
    const start = performance.now();
    const startTop = area.scrollTop;
    let previous = await frame();
    while (steps < 50 && area.scrollHeight - area.clientHeight - area.scrollTop > 2) {
      area.scrollTop += 450;
      steps += 1;
      const time = await frame();
      gaps.push(time - previous);
      previous = time;
    }
    return { gaps, steps, distance: area.scrollTop - startTop, start, end: performance.now() };
  });
}

const quantile = (numbers, q) =>
  numbers.toSorted((a, b) => a - b)[Math.ceil(numbers.length * q) - 1];
const latencyMs = 40;
const fixtures = Object.fromEntries(
  names.map((name) => {
    const entries = workload(name);
    return [name, { entries, rpc: fixtureRpc(entries) }];
  }),
);
const size = (text) => Buffer.byteLength(text);
const sizes = Object.fromEntries(
  names.map((name) => {
    const entries = Object.values(fixtures[name].entries);
    const sum = (pick) => entries.reduce((n, entry) => n + pick(entry), 0);
    return [
      name,
      {
        files: entries.length,
        sourceLines: sum((entry) => entry.lines),
        patchBytes: sum((entry) => size(entry.patch)),
        contextBytes: sum((entry) => size(entry.old) + size(entry.next)),
      },
    ];
  }),
);
execFileSync("bb", ["plugin", "build", packageDir], { stdio: "inherit" });
const css = await Bun.file(join(packageDir, "dist/app.css")).text();
const bundles = await Promise.all(roots.map(bundle));
if (values.profile) {
  await Promise.all(
    bundles.map((bundle, index) => Bun.write(join(out, `bundle-${index}.js`), bundle)),
  );
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const asset = (body, type) =>
      new Response(body, { headers: { "content-type": type, "cache-control": "max-age=3600" } });
    if (pathname === "/worker.js")
      return asset(
        Bun.file(Bun.resolveSync("@pierre/diffs/worker/worker-portable.js", packageDir)),
        "text/javascript",
      );
    if (pathname === "/app.css") return asset(css, "text/css");
    const match = /^\/(\d+)\/([^/]+)\/(.*)$/.exec(pathname);
    const fixture = match && fixtures[match[2]];
    if (!fixture || !bundles[Number(match[1])]) return new Response("Not found", { status: 404 });
    const [, index, name, resource] = match;
    if (resource === "fixture.js") return asset(bundles[Number(index)], "text/javascript");
    if (resource.startsWith("rpc/") && request.method === "POST") {
      const call = fixture.rpc[resource.slice(4)];
      if (Object.hasOwn(fixture.rpc, resource.slice(4))) {
        const input = await request.json();
        await Bun.sleep(latencyMs);
        return Response.json(call(input));
      }
    }
    if (resource !== "") return new Response("Not found", { status: 404 });
    return new Response(
      `<!doctype html><html class="dark"><head><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;height:100%}body{font:13px system-ui}</style></head><body><div id="root" data-bb-plugin="changes"></div><script type="module" src="/${index}/${name}/fixture.js"></script></body></html>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});

let chromiumVersion;
async function sample(index, name, run) {
  const browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
  chromiumVersion = browser.version();
  const errors = [];
  const samples = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.addInitScript(probe);
    const cdp = await page.context().newCDPSession(page);
    if (values.profile) await cdp.send("Profiler.enable");
    const phase = async (label, action) => {
      if (values.profile !== label) return action();
      await cdp.send("Profiler.start");
      try {
        return await action();
      } finally {
        const { profile } = await cdp.send("Profiler.stop");
        await Bun.write(
          join(out, `${index}-${name}-${run}-${label}-${samples.length}.cpuprofile`),
          JSON.stringify(profile),
        );
      }
    };
    const paths = Object.keys(fixtures[name].entries);
    const first = {
      path: paths[0],
      line: name === "many" ? 1 : 20,
      text: name === "lock" ? "library-20@2.0.0" : "return input +",
    };
    const target = { ...first, path: paths[name === "many" ? 177 : 1] };
    const outline = (path) => page.locator(`button[data-path="${path}"]`);
    const firstDiff = () => page.locator(`section[data-path="${first.path}"] diffs-container`);
    const settle = async () => {
      await page.waitForFunction(() => window.__perf.pending === 0);
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
    };
    for (const temperature of ["cold", "warm"]) {
      const result = await phase("initial", async () => {
        await page.goto(`${server.url}${index}/${name}/`, { waitUntil: "commit" });
        return { firstDiffMs: await lineTime(page, first) };
      });
      if (name !== "many") {
        const above = firstDiff().getByLabel("Expand unchanged lines above", { exact: true });
        const topGap = firstDiff()
          .getByLabel("Expand all unchanged lines", { exact: true })
          .first();
        const aboveOrAll = above.or(topGap).first();
        result.contextReadyMs = await phase("context", () =>
          page
            .waitForFunction((path) => {
              const host = document.querySelector(
                `section[data-path="${CSS.escape(path)}"] diffs-container`,
              );
              return (
                host?.shadowRoot?.querySelector("[data-expand-button][aria-label]") &&
                performance.now()
              );
            }, first.path)
            .then((handle) => handle.jsonValue()),
        );
        result.revealMs = await phase("reveal", () =>
          clickTime(page, aboveOrAll, {
            ...first,
            line: 16,
            row: "either",
            text: name === "lock" ? "library-16@1.0.0" : "value0_16",
          }),
        );
      }
      if (target.path) {
        result.switchMs = await phase("switch", () =>
          clickTime(page, outline(target.path), target),
        );
        if (name === "many") {
          result.switchReadStartMs = await page.evaluate(
            (path) => window.__perf.starts[`getPatches:${path}`] - window.__marks.click,
            target.path,
          );
          assert(result.switchReadStartMs >= 0, "The distant target must be read after selection");
        }
        await settle();
        await clickTime(page, outline(first.path), first);
        result.revisitMs = await clickTime(page, outline(target.path), target);
      }
      const scrolled = await phase("scroll", () => scroll(page));
      await settle();
      const { peakHeapBytes, longTasks } = await page.evaluate(() => window.__marks);
      const { batches, calls } = await page.evaluate(() => window.__perf);
      assert.equal(calls["getChanges:"], 1);
      if (name !== "many") assert.equal(calls[`getTextContext:${first.path}`], 1);
      if (name === "many") assert.equal(calls[`getPatches:${target.path}`], 1);
      const redundantReads = Object.values(calls).reduce((n, count) => n + count - 1, 0);
      const patchReads = Object.keys(calls).filter((key) => key.startsWith("getPatches:")).length;
      const contextReads = Object.keys(calls).filter((key) =>
        key.startsWith("getTextContext:"),
      ).length;
      if (values.check) {
        assert.equal(
          redundantReads,
          0,
          "Revisiting or scrolling must not refetch a patch or context",
        );
        if (name === "many") {
          assert(scrolled.distance > 20_000, "The fast scroll must traverse the changeset");
          assert(patchReads <= 80, "Patch reads must stay near the visited files");
          assert(contextReads <= 24, "Context reads must stay near the viewport");
        }
      }
      samples.push({
        ...result,
        name,
        temperature,
        root: roots[index],
        run,
        patchBatches: batches.getPatches ?? 0,
        patchReads,
        contextReads,
        calls,
        redundantReads,
        scrollSteps: scrolled.steps,
        scrollDistancePx: scrolled.distance,
        scrollP95FrameMs: quantile(scrolled.gaps, 0.95) ?? 0,
        scrollMaxFrameMs: Math.max(0, ...scrolled.gaps),
        scrollLongTasks: longTasks.filter(
          ({ startTime }) => startTime >= scrolled.start && startTime <= scrolled.end,
        ).length,
        peakJsHeapMiB: peakHeapBytes / 1024 ** 2,
      });
    }
    if (values.check && name === "lock") {
      await page.goto(`${server.url}${index}/${name}/`);
      await page.getByRole("button", { name: "Split view", exact: true }).click();
      await firstDiff().locator('[data-diff-type="split"]').waitFor();
      await lineTime(page, first);
      await lineTime(page, { ...first, row: "change-deletion", text: "library-20@1.0.0" });
      const gap = firstDiff().getByLabel("Expand unchanged lines above", { exact: true }).first();
      assert.equal(await firstDiff().locator('[data-line="16"]').count(), 0);
      await gap.focus();
      await page.keyboard.press("Space");
      await lineTime(page, { ...first, line: 16, row: "either", text: "library-16@1.0.0" });
      await scroll(page);
      await lineTime(page, { ...first, line: 3152, text: "library-3152@2.0.0" });
    }
  } catch (error) {
    errors.push(String(error));
  } finally {
    await browser.close();
  }
  return { samples, errors };
}

const samples = [];
const errors = [];
try {
  for (let run = 0; run < runs; run += 1) {
    const order = roots.map((_, index) => index);
    if (run % 2 !== 0) order.reverse();
    for (const name of names) {
      for (const index of order) {
        const result = await sample(index, name, run);
        samples.push(...result.samples);
        errors.push(...result.errors.map((error) => ({ index, name, run, error })));
        console.log(
          JSON.stringify({
            index,
            name,
            run,
            errors: result.errors,
            measured: result.samples.length,
          }),
        );
      }
    }
  }
} finally {
  await server.stop(true);
}
const summary = roots.flatMap((root) =>
  names.flatMap((name) =>
    ["cold", "warm"].map((temperature) => {
      const group = samples.filter(
        (entry) => entry.root === root && entry.name === name && entry.temperature === temperature,
      );
      return {
        root,
        name,
        temperature,
        runs: group.length,
        ...Object.fromEntries(
          Object.keys(group[0] ?? {})
            .filter((key) => key !== "run" && typeof group[0][key] === "number")
            .map((key) => {
              const numbers = group.map((sample) => sample[key]);
              return [
                key,
                {
                  p50: quantile(numbers, 0.5),
                  p95: quantile(numbers, 0.95),
                  min: Math.min(...numbers),
                  max: Math.max(...numbers),
                },
              ];
            }),
        ),
      };
    }),
  ),
);
const builds = roots.map((root, index) => ({
  root,
  sha256: createHash("sha256").update(bundles[index]).digest("hex"),
}));
const output = join(out, "samples.json");
await Bun.write(
  output,
  JSON.stringify({ builds, chromiumVersion, latencyMs, sizes, samples, errors, summary }, null, 2),
);
console.log(`${samples.length} journeys, ${errors.length} errors: ${output}`);
if (errors.length > 0) process.exitCode = 1;
