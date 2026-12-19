import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "bun:test";
import { browserFixtureOrigin } from "./browser-fixture-runner.mjs";

const { join } = nodePath;

test("config accepts only the runner's actual bare origin", () => {
  const original = process.env.BB_BROWSER_BASE_URL;
  try {
    delete process.env.BB_BROWSER_BASE_URL;
    assert.throws(() => browserFixtureOrigin(), /Use bun run test:browser/u);
    for (const input of [
      "http://localhost:1234",
      "http://127.0.0.1:1234/",
      "http://127.0.0.1:1234/path",
      "http://user@127.0.0.1:1234",
      "https://127.0.0.1:1234",
      "http://127.0.0.1:1234?x",
      "http://127.0.0.1:1234#x",
      "http://127.0.0.1:0",
      "http://127.0.0.1:01234",
      "http://127.0.0.1:80",
    ]) {
      process.env.BB_BROWSER_BASE_URL = input;
      assert.throws(() => browserFixtureOrigin(), /Expected an actual bare loopback HTTP origin/u);
    }
    process.env.BB_BROWSER_BASE_URL = "http://127.0.0.1:43210";
    assert.equal(browserFixtureOrigin(), "http://127.0.0.1:43210");
    process.env.BB_BROWSER_BASE_URL = "http://127.0.0.1";
    assert.equal(browserFixtureOrigin(), "http://127.0.0.1");
  } finally {
    if (original === undefined) {
      delete process.env.BB_BROWSER_BASE_URL;
    } else {
      process.env.BB_BROWSER_BASE_URL = original;
    }
  }
});
const runner = fileURLToPath(new URL("browser-fixture-runner.mjs", import.meta.url));
const scenario = async function scenario(mode, args, viaPackage, runtime) {
  const root = await mkdtemp(join(tmpdir(), "browser-runner-contract-"));
  await mkdir(join(root, "node_modules/@playwright/test"), { recursive: true });
  await mkdir(join(root, "temporary"));
  await writeFile(join(root, "temporary/historical.png"), "keep");
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      scripts: { "test:browser": `${process.execPath} ${runner} preview.mjs 3000` },
      type: "module",
    }),
  );
  await writeFile(
    join(root, "node_modules/@playwright/test/package.json"),
    '{"exports":{"./cli":"./cli.js"}}',
  );
  await writeFile(
    join(root, "node_modules/@playwright/test/cli.js"),
    `
import {writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
await writeFile('handoff.json', JSON.stringify({runtime:process.versions.bun?'bun':'node',args:process.argv.slice(2),origin:process.env.BB_BROWSER_BASE_URL,parent:process.env.BB_FIXTURE_RUN_DIR}));
const response=await fetch(process.env.BB_BROWSER_BASE_URL);
await writeFile('body.txt',await response.text());
if(process.env.MODE==='descendant') {
 const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
 await writeFile('descendant.txt',String(child.pid));
 await new Promise(resolve=>setTimeout(resolve,200));
}
if(['cancel-tests','preview-death','duplicate-late'].includes(process.env.MODE))setInterval(()=>{},1000);
else process.exit(process.env.MODE==='test-failure'?7:0);
`,
  );
  await writeFile(
    join(root, "preview.mjs"),
    `
import {createServer} from 'node:http';
import {writeFile} from 'node:fs/promises';
import {reportPreviewReady} from ${JSON.stringify(new URL("browser-fixture-runner.mjs", import.meta.url).href)};
await writeFile('parent.txt',process.env.BB_FIXTURE_RUN_DIR);
await writeFile('preview-runtime.txt',process.versions.bun?'bun':'node');
const mode=process.env.MODE;
if(mode==='startup-failure')throw new Error('controlled startup failure');
if(['cancel-startup','timeout'].includes(mode)){console.log('STARTING');setInterval(()=>{},1000);}
else {
const server=createServer((req,res)=>res.end('owned checkout marker'));
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
const origin='http://127.0.0.1:'+server.address().port;
if(mode==='malformed')console.log('BB_FIXTURE_READY {"version":1,"origin":"http://localhost:1234"}');
else if(mode==='split') {const record='BB_FIXTURE_READY '+JSON.stringify({version:1,origin})+'\\n';process.stdout.write(record.slice(0,15));setTimeout(()=>process.stdout.write(record.slice(15)),20);}
else reportPreviewReady(origin);
if(mode==='duplicate-late')setTimeout(()=>reportPreviewReady(origin),300);
if(mode==='preview-death')setTimeout(()=>process.exit(9),300);
process.on('SIGTERM',()=>{server.closeAllConnections();server.close()});
process.on('SIGINT',()=>{server.closeAllConnections();server.close()});
}
`,
  );
  const env = {
    ...process.env,
    BB_BROWSER_BASE_URL: "http://127.0.0.1:1",
    BB_FIXTURE_RUN_DIR: "/not-owned",
    MODE: mode,
    TEMP: join(root, "temporary"),
    TMP: join(root, "temporary"),
    TMPDIR: join(root, "temporary"),
  };
  if (runtime === undefined) {
    delete env.BB_PLAYWRIGHT_RUNTIME;
  } else {
    env.BB_PLAYWRIGHT_RUNTIME = runtime;
  }
  const child = spawn(
    process.execPath,
    viaPackage
      ? ["run", "test:browser", ...args]
      : [runner, "preview.mjs", mode === "timeout" ? "100" : "3000", ...args],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  let output = "";
  child.stdout.on("data", (data) => (output += data.toString()));
  child.stderr.on("data", (data) => (output += data.toString()));
  return {
    child,
    async clean() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
      await rm(root, { force: true, recursive: true });
    },
    exited,
    output: () => output,
    root,
    async waitFor(file) {
      {
        const runStep = async () => {
          try {
            return { kind: "return", value: await readFile(join(root, file), "utf-8") };
          } catch {
            // The fixture may not have published readiness yet.
          }
          if (child.exitCode !== null) {
            throw new Error(output);
          }
          await delay(10);
        };
        for await (const stepResult of (async function* waitFor() {
          for (let n = 0; n < 300; n += 1) {
            yield runStep();
          }
        })()) {
          if (stepResult?.kind === "return") {
            return stepResult.value;
          }
        }
      }
      throw new Error(`Timed out waiting for ${file}: ${output}`);
    },
  };
};

for (const [mode, runtime] of [
  ["success"],
  ["split"],
  ["test-failure"],
  ["startup-failure"],
  ["timeout"],
  ["malformed"],
  ["duplicate-late"],
  ["preview-death"],
  ["descendant"],
  ["success", "bun"],
  ["success", "node"],
  ["test-failure", "node"],
  ["malformed", "node"],
  ["preview-death", "node"],
  ["descendant", "node"],
]) {
  test(`runner owns URL and cleanup on ${mode} with ${runtime ?? "default"} runtime`, async () => {
    const args = [
      "suite.spec.ts",
      "--grep",
      "quoted two words",
      "--grep",
      "second quoted value",
      "another.spec.ts",
      "--grep-invert",
      "skip",
      "--reporter",
      "list",
      "--output",
      "retained evidence",
      "--list",
    ];
    const run = await scenario(mode, args, false, runtime);
    try {
      const [code] = await run.exited;
      assert.equal(
        code,
        (() => {
          if (mode === "test-failure") {
            return 7;
          }
          if (["success", "split", "descendant"].includes(mode)) {
            return 0;
          }
          return 1;
        })(),
        run.output(),
      );
      const diagnostics = {
        "duplicate-late": "Duplicate preview readiness",
        malformed: "Expected an actual bare loopback HTTP origin",
        "preview-death": "Preview exited unexpectedly (9)",
        "startup-failure": "controlled startup failure",
        timeout: "Preview startup timed out",
      };
      if (diagnostics[mode]) {
        assert.ok(run.output().includes(diagnostics[mode]), run.output());
      }
      assert.deepEqual(await readdir(join(run.root, "temporary")), ["historical.png"]);
      assert.equal(await readFile(join(run.root, "temporary/historical.png"), "utf-8"), "keep");
      if (["success", "split", "test-failure", "descendant"].includes(mode)) {
        const handoff = JSON.parse(await readFile(join(run.root, "handoff.json"), "utf-8"));
        assert.deepEqual(handoff.args, ["test", ...args]);
        assert.equal(handoff.runtime, runtime ?? "bun");
        assert.equal(await readFile(join(run.root, "preview-runtime.txt"), "utf-8"), "bun");
        assert.match(handoff.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
        assert.equal(await readFile(join(run.root, "body.txt"), "utf-8"), "owned checkout marker");
        await assert.rejects(fetch(handoff.origin));
      }
      if (mode === "descendant") {
        const pid = Number(await readFile(join(run.root, "descendant.txt"), "utf-8"));
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
    } finally {
      await run.clean();
    }
  }, 15_000);
}
for (const [mode, signal, code, runtime] of [
  ["cancel-startup", "SIGTERM", 143],
  ["cancel-tests", "SIGINT", 130],
  ["cancel-startup", "SIGTERM", 143, "node"],
  ["cancel-tests", "SIGINT", 130, "node"],
]) {
  test(`runner cleans ${mode} with ${runtime ?? "default"} runtime`, async () => {
    const run = await scenario(mode, [], false, runtime);
    try {
      await run.waitFor(mode === "cancel-startup" ? "parent.txt" : "handoff.json");
      run.child.kill(signal);
      run.child.kill(signal);
      const result = await run.exited;
      assert.equal(result[0], code, run.output());
      assert.equal(run.output().includes("Infrastructure failure"), false, run.output());
      assert.deepEqual(await readdir(join(run.root, "temporary")), ["historical.png"]);
      if (mode === "cancel-tests") {
        const handoff = JSON.parse(await readFile(join(run.root, "handoff.json"), "utf-8"));
        assert.equal(handoff.runtime, runtime ?? "bun");
        await assert.rejects(fetch(handoff.origin));
      }
    } finally {
      await run.clean();
    }
  }, 15_000);
}

test("invalid worker runtime fails before launching the preview", async () => {
  await Array.fromAsync(["deno", "", "/usr/bin/node"], async (runtime) => {
    const run = await scenario("success", [], false, runtime);
    try {
      const result = await run.exited;
      assert.equal(result[0], 1, run.output());
      assert.match(run.output(), /BB_PLAYWRIGHT_RUNTIME must be bun or node/u);
      assert.deepEqual(await readdir(join(run.root, "temporary")), ["historical.png"]);
      await assert.rejects(readFile(join(run.root, "parent.txt")), { code: "ENOENT" });
      await assert.rejects(readFile(join(run.root, "handoff.json")), { code: "ENOENT" });
    } finally {
      await run.clean();
    }
  });
});

test.each([undefined, "node"])(
  "package command forwards delimiter, positional filters and quoted values with %s runtime",
  async (runtime) => {
    const args = [
      "--",
      "suite.spec.ts",
      "--grep",
      "two words",
      "--output",
      "retained evidence",
      "--reporter",
      "list",
      "--list",
    ];
    const run = await scenario("success", args, true, runtime);
    try {
      const result = await run.exited;
      assert.equal(result[0], 0, run.output());
      const handoff = JSON.parse(await readFile(join(run.root, "handoff.json"), "utf-8"));
      assert.deepEqual(handoff.args, ["test", ...args.slice(1)]);
      assert.equal(handoff.runtime, runtime ?? "bun");
      assert.equal(await readFile(join(run.root, "preview-runtime.txt"), "utf-8"), "bun");
      assert.equal(await readFile(join(run.root, "body.txt"), "utf-8"), "owned checkout marker");
      assert.deepEqual(await readdir(join(run.root, "temporary")), ["historical.png"]);
    } finally {
      await run.clean();
    }
  },
);
