import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { expect, test } from "vitest";
import { requireFixtureValue } from "../src/require-fixture-value.test-support.js";

const { join } = nodePath;

test("owned preview shutdown and occupied-port failure preserve other receipts", async () => {
  const parent = await mkdtemp(join(tmpdir(), "quota-preview-lifecycle-"));
  const historical = join(parent, "historical.png");
  await writeFile(historical, "keep");
  const start = (port: string) =>
    spawn(process.execPath, ["scripts/preview-server.mjs"], {
      env: {
        ...process.env,
        CODEX_QUOTA_PREVIEW_PORT: port,
        TEMP: parent,
        TMP: parent,
        TMPDIR: parent,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  const server = start("0");
  const closed = once(server, "exit");
  try {
    const readyGate = Promise.withResolvers<string>();
    let stdout = "";
    let stderr = "";
    server.stdout.on("data", (data) => {
      stdout += data.toString();
      if (stdout.includes("Synthetic preview ready")) {
        readyGate.resolve(stdout);
      }
    });
    server.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    server.once("error", readyGate.reject);
    server.once("exit", () =>
      readyGate.reject(new Error(`Server exited before readiness: ${stderr}`)),
    );
    const ready = await readyGate.promise;
    const { 0: base } = requireFixtureValue(ready.match(/http:\/\/127\.0\.0\.1:\d+/u));
    const { 1: root } = requireFixtureValue(ready.match(/\((?<root>.+)\)/u));
    const response = await fetch(`${base}/calendar.html`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'none'");
    const response2 = await fetch(`${base}/package.json`);
    expect(response2.status).toBe(404);
    const response3 = await fetch(`${base}/native-usage-fixture.mjs`);
    expect(response3.status).toBe(404);
    const expectedEntries = [
      "activity.html",
      "activity.js",
      "app.css",
      "calendar.html",
      "calendar.js",
      "collector.html",
      "collector.js",
      "footer.html",
      "footer.js",
      "identity.html",
      "identity.js",
      "import.html",
      "import.js",
      "native-usage-fixture.mjs",
      "native-usage.html",
      "native-usage.js",
      "saved.html",
      "saved.js",
    ];
    const entries = await readdir(root);
    expect(entries).toHaveLength(expectedEntries.length);
    expect(entries).toEqual(expect.arrayContaining(expectedEntries));
    const conflict = start(new URL(base).port);
    const conflictClosed = once(conflict, "exit");
    let errors = "";
    conflict.stderr.on("data", (data) => {
      errors += data.toString();
    });
    conflict.stdout.resume();
    const result = await conflictClosed;
    expect(result[0]).not.toBe(0);
    expect(errors).toContain("EADDRINUSE");
    const response4 = await fetch(`${base}/activity.html`);
    expect(response4.status).toBe(200);
    const parentEntries = await readdir(parent);
    expect(parentEntries).toHaveLength(2);
    expect(parentEntries).toEqual(
      expect.arrayContaining([root.split(/[\\/]/u).at(-1), "historical.png"]),
    );
    server.kill("SIGTERM");
    const result2 = await closed;
    expect(result2[0]).toBe(0);
    expect(await readdir(parent)).toEqual(["historical.png"]);
    expect(await readFile(historical, "utf-8")).toBe("keep");
  } finally {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await closed;
    }
    await rm(parent, { force: true, recursive: true });
  }
}, 20_000);
