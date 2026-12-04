import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { chromium, expect } from "@playwright/test";
import { readWorkspaceVideo } from "../../core/workspace-video";

const { join, resolve } = nodePath;
const require = createRequire(import.meta.url);
const evidence = resolve(
  process.env.VIDEO_BROWSER_EVIDENCE ??
    join(process.env.BB_THREAD_STORAGE ?? tmpdir(), `video-browser-${Date.now()}`),
);
await mkdir(evidence, { mode: 0o700 });
const root = await mkdtemp(join(tmpdir(), "bb-video-browser-"));
let browser;
let server;
let failure;
const reads = [];
const report = { cases: [], cleanup: false, evidence, kind: "local-component-fixture", reads };
try {
  for (const [name, color, videoCodec, audioCodec] of [
    ["before.mp4", "red", "libx264", "aac"],
    ["after.webm", "blue", "libvpx-vp9", "libopus"],
    ["vp8.webm", "blue", "libvpx", "libopus"],
  ]) {
    execFileSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color}:s=320x180:r=12`,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo",
        "-t",
        "2",
        "-c:v",
        videoCodec,
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        audioCodec,
        join(root, name),
      ],
      { timeout: 30_000 },
    );
  }
  const built = await Bun.build({
    entrypoints: [new URL("fixture.tsx", import.meta.url).pathname],
    plugins: [
      {
        name: "fixture-react",
        setup(build) {
          build.onResolve({ filter: /^(?:react|react-dom)(?:\/.*)?$/u }, ({ path }) => ({
            path: require.resolve(path),
          }));
        },
      },
    ],
    target: "browser",
  });
  assert.ok(built.success, built.logs.map(String).join("\n"));
  const bundle = await built.outputs[0].text();
  server = Bun.serve({
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/fixture.js") {
        return new Response(bundle, { headers: { "content-type": "text/javascript" } });
      }
      if (url.pathname === "/content") {
        const side = url.searchParams.get("side");
        assert.ok(side === "before" || side === "after");
        reads.push(side);
        let path;
        if (side === "before") {
          path = "before.mp4";
        } else if (url.searchParams.get("codec") === "vp8") {
          path = "vp8.webm";
        } else {
          path = "after.webm";
        }
        return Response.json(
          await readWorkspaceVideo(
            { path, revision: { kind: "working-tree" }, root },
            request.signal,
          ),
        );
      }
      if (url.pathname !== "/") {
        return new Response("Not found", { status: 404 });
      }
      return new Response(
        '<!doctype html><html><head><style>body{margin:0;background:#fafafa;color:#171717;font:13px system-ui}figure{margin:0;min-width:0}figcaption{display:flex;flex-direction:column;gap:4px;padding:8px}button{min-height:36px;cursor:pointer}video{display:block;max-width:100%}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const origin = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch();
  report.browser = browser.version();
  report.codecs = await (async () => {
    const page = await browser.newPage();
    try {
      return await page.evaluate(() =>
        Object.fromEntries(
          [
            'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
            'video/webm; codecs="vp8, opus"',
            'video/webm; codecs="vp9, opus"',
            'video/mp4; codecs="hvc1"',
          ].map((mime) => [mime, document.createElement("video").canPlayType(mime)]),
        ),
      );
    } finally {
      await page.close();
    }
  })();
  const checkViewport = async (width) => {
    const checkCodec = async (codec) => {
      const context = await browser.newContext({ viewport: { height: 900, width } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("**/*", async (route) => {
        assert.ok(route.request().url().startsWith(origin), "No external fixture requests");
        await route.continue();
      });
      try {
        const start = reads.length;
        await page.goto(`${origin}/?codec=${codec}`);
        await expect(page.getByRole("button", { name: "Load before video" })).toBeVisible();
        assert.equal(reads.length, start, "No eager video reads");
        await page.getByRole("button", { name: "Load before video" }).click();
        await page.getByRole("button", { name: "Load after video" }).click();
        const videos = page.locator("video");
        await expect(videos).toHaveCount(2);
        const samplePlayback = async (index) => {
          const video = videos.nth(index);
          assert.ok(
            await video.evaluate(
              (node) => node.controls && !node.autoplay && node.paused && node.preload === "none",
            ),
            "Native controls without autoplay",
          );
          await video.focus();
          await video.press("Space");
          await expect.poll(() => video.evaluate((node) => node.currentTime)).toBeGreaterThan(0);
          const color = await video.evaluate((node) => {
            const canvas = document.createElement("canvas");
            canvas.width = 1;
            canvas.height = 1;
            const drawing = canvas.getContext("2d");
            drawing.drawImage(node, 0, 0, 1, 1);
            return [...drawing.getImageData(0, 0, 1, 1).data];
          });
          await video.press("Space");
          return color;
        };
        const colors = [await samplePlayback(0), await samplePlayback(1)];
        assert.ok(colors[0][0] > 200 && colors[0][2] < 30, "Before revision decodes red");
        assert.ok(colors[1][2] > 200 && colors[1][0] < 30, "After revision decodes blue");
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          "No horizontal overflow",
        );
        const boxes = await videos.evaluateAll((nodes) =>
          nodes.map((node) => ({
            width: node.getBoundingClientRect().width,
            x: node.getBoundingClientRect().x,
          })),
        );
        if (width === 960) {
          assert.ok(boxes[1].x > boxes[0].x, "Wide preview sides share a row");
        }
        if (width === 320) {
          assert.equal(boxes[0].x, boxes[1].x, "Narrow preview sides stack");
        }
        await page.screenshot({ fullPage: true, path: join(evidence, `${width}-${codec}.png`) });
        await page.getByRole("button", { name: "Unload before video" }).click();
        await expect(videos).toHaveCount(1);
        assert.deepEqual(errors, []);
        report.cases.push({ boxes, codec, colors, passed: true, width });
      } finally {
        await context.close();
      }
    };
    await checkCodec("vp9");
    await checkCodec("vp8");
  };
  await checkViewport(960);
  await checkViewport(320);
} catch (error) {
  failure = error;
  report.error = String(error);
} finally {
  await browser?.close();
  await server?.stop(true);
  await rm(root, { force: true, recursive: true });
  report.cleanup = true;
  await Bun.write(join(evidence, "report.json"), JSON.stringify(report, null, 2));
}
if (failure) {
  throw failure;
}
console.log(
  `Passed ${report.cases.length} local video playback cases. ${join(evidence, "report.json")}`,
);
