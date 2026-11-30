import assert from "node:assert/strict";
import test from "node:test";
import { spawn, execFile as execute } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { join } = path;

const execFile = promisify(execute);
const closed = (child) =>
  (() => {
    const { promise, resolve, reject } = Promise.withResolvers();
    try {
      child.once("error", reject);
      child.once("close", resolve);
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();

test(
  "standalone guard uses only owned public stop routes with a fake BB CLI",
  { timeout: 10_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "bbp77-guard-fake-"));
    const bin = join(root, "bin");
    await mkdir(bin);
    const log = join(root, "calls.jsonl");
    const started = Date.now();
    const thread = {
      archivedAt: null,
      createdAt: started,
      deletedAt: null,
      environmentId: "env_owned",
      id: "thr_owned",
      parentThreadId: "thr_owner",
      providerId: "pi-subagents",
      status: "idle",
    };
    const stub = `#!/usr/bin/env node
    const fs = require('node:fs'); const args = process.argv.slice(2);
    fs.appendFileSync(process.env.FAKE_BB_LOG, JSON.stringify(args)+'\\n');
    if (args[0] !== 'thread' || !args.includes('thr_owned')) process.exit(2);
    if (args[1] === 'show') console.log(JSON.stringify({thread:${JSON.stringify(thread)}}));
    else if (args[1] === 'queue' && args[2] === 'list') console.log('[]');
    else if (args[1] === 'stop') console.log('{}');
    else process.exit(2);`;
    await writeFile(join(bin, "bb"), stub, { mode: 0o700 });
    const plan = {
      approvalReference: "AAAAAAAAAAAAAAAAAAAAAAAAAA",
      caseKind: "native",
      limitMs: 100_000,
      ownerThreadId: "thr_owner",
      phaseDeadlineMs: started + 200_000,
      phaseStartedAtMs: started,
      startedAtMs: started,
      stopReserveMs: 30_000,
      threadId: "thr_owned",
    };
    const planFile = join(root, "fake-plan.json");
    await writeFile(planFile, JSON.stringify(plan));
    // This is an owned Node fixture, not Pi or a native subagent.
    const dummy = spawn(process.execPath, ["-e", "setTimeout(()=>{},300)"], { stdio: "ignore" });
    const dummyClosed = closed(dummy);
    const cleanup = {};
    t.after(async () => {
      if (dummy.exitCode === null && dummy.signalCode === null) {
        dummy.kill("SIGTERM");
      }
      await dummyClosed;
      const { guard, guardClosed } = cleanup;
      if (guard && guard.exitCode === null && guard.signalCode === null) {
        guard.kill("SIGTERM");
      }
      if (guardClosed) {
        await guardClosed;
      }
      await rm(root, { force: true, recursive: true });
    });
    const result2 = await execFile("ps", ["-p", String(dummy.pid), "-o", "lstart="]);
    const start = result2.stdout.trim();
    await dummyClosed;
    const guard = spawn(
      process.execPath,
      [fileURLToPath(new URL("deadline-guard.mjs", import.meta.url)), "--run", planFile],
      {
        env: { ...process.env, FAKE_BB_LOG: log, PATH: `${bin}:${process.env.PATH}` },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const guardClosed = closed(guard);
    cleanup.guard = guard;
    cleanup.guardClosed = guardClosed;
    let output = "";
    let errors = "";
    let sent = false;
    guard.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    guard.stdout.on("data", (chunk) => {
      output += chunk;
      if (!sent && output.includes('"type":"armed"')) {
        sent = true;
        const scope = {
          environmentId: "env_owned",
          generation: 1,
          itemId: "fake-item",
          runId: "fake-run",
          sessionId: "fake-session",
        };
        for (const packet of [
          { scope, threadId: "thr_owned", type: "bind" },
          { pids: [{ pid: dummy.pid, start }], threadId: "thr_owned", type: "pids" },
          {
            completionNoticeObserved: true,
            ...scope,
            nativeSettlement: "completed",
            parentResponse: "completed",
            parentResponseHasOwnedResult: true,
            threadId: "thr_owned",
            type: "complete",
          },
        ]) {
          guard.stdin.write(`${JSON.stringify(packet)}\n`);
        }
      }
    });
    assert.equal(await guardClosed, 0, errors);
    const result = JSON.parse(output.trim().split("\n").at(-1));
    assert.equal(result.passed, true);
    assert.equal(result.knownPidCount, 1);
    assert.ok(result.actionElapsedMs < plan.limitMs);
    const file = await readFile(log, "utf-8");
    const calls = file
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls.filter((args) => args[1] === "stop").length, 1);
    assert.ok(calls.every((args) => args.includes("thr_owned")));
    assert.ok(
      calls.every(
        (args) => !args.includes("tell") && !args.includes("send") && !args.includes("spawn"),
      ),
    );
  },
);
