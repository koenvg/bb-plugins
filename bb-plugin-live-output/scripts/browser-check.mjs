import { chromium } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

const { join, resolve } = nodePath;

const evidence =
  process.env.LIVE_OUTPUT_EVIDENCE || (await mkdtemp(join(tmpdir(), "live-output-browser-")));
await mkdir(join(evidence, "fixture"), { recursive: true });
const build = await Bun.build({
  entrypoints: [resolve("scripts/browser/fixture.test.tsx")],
  naming: "browser-fixture.[ext]",
  outdir: join(evidence, "fixture"),
  sourcemap: "external",
  target: "browser",
});
if (!build.success) {
  throw new AggregateError(build.logs, "Synthetic fixture bundle failed");
}
const html = await readFile("scripts/browser-fixture.html", "utf-8");
const server = Bun.serve({
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/" || path === "/fixture.html") {
      return new Response(html, { headers: { "Content-Type": "text/html" } });
    }
    if (path === "/browser-fixture.js" || path === "/browser-fixture.js.map") {
      return new Response(Bun.file(join(evidence, "fixture", path.slice(1))));
    }
    return new Response("Not found", { status: 404 });
  },
  hostname: "127.0.0.1",
  port: 0,
});
try {
  const command = [
    "bun",
    "x",
    "--no-install",
    "playwright",
    "test",
    "--config",
    "scripts/playwright.config.mjs",
    ...process.argv.slice(2),
  ];
  await writeFile(
    join(evidence, "browser-command.json"),
    JSON.stringify(
      {
        baseURL: server.url.href,
        command,
        downloads: false,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath(),
        syntheticOnly: true,
      },
      null,
      2,
    ),
  );
  const child = Bun.spawn(command, {
    env: { ...process.env, LIVE_OUTPUT_BASE_URL: server.url.href, LIVE_OUTPUT_EVIDENCE: evidence },
    stderr: "inherit",
    stdout: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  await server.stop(true);
}
