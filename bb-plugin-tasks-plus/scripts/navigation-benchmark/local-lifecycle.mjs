// Navigation lab evidence and exact handle ownership. No retry or resource discovery.
import { mkdir, writeFile, rename } from "node:fs/promises";
import path2 from "node:path";
import { randomUUID } from "node:crypto";
import { summarize } from "./report.mjs";

const { join, resolve } = path2;

const errorText = (error) => error?.stack ?? String(error);

export const stopLocalTrace = async function stopLocalTrace(cdp, evidence) {
  evidence.tracingRunning = false;
  let timer;
  let complete;
  const ended = (() => {
    const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
    try {
      complete = resolvePromise;
      cdp.once("Tracing.tracingComplete", complete);
      timer = setTimeout(
        () => reject(new Error("Trace completion unavailable after 10 seconds")),
        10_000,
      );
    } catch (setupError) {
      reject(setupError);
    }
    return promise;
  })();
  // Observe the timeout even if the command itself rejects.
  ended.catch(() => null);
  try {
    await cdp.send("Tracing.end");
    await ended;
  } finally {
    clearTimeout(timer);
    cdp.off("Tracing.tracingComplete", complete);
  }
};

const closeLocalResources = async function closeLocalResources(resources, ledger, errors) {
  const { page, cdp, context, browser, browserServer, server, backend } = resources;
  const closures = [
    ["ui", page && !page.isClosed(), () => page.evaluate(() => window.lab?.dispose())],
    ["cdp", cdp, () => cdp.detach()],
    ["context", context, () => context.close()],
    ["browser", browser, () => browser.close()],
    ["browserServer", browserServer, () => browserServer.close()],
    [
      "serverProcess",
      resources.serverProcess,
      async () => {
        const child = resources.serverProcess;
        if (child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        await (() => {
          const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
          try {
            child.once("exit", resolvePromise);
            child.once("error", reject);
            child.kill("SIGTERM");
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
      },
    ],
    [
      "endpoint",
      server,
      async () => {
        server.closeAllConnections?.();
        await (() => {
          const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
          try {
            server.close((error) => (error ? reject(error) : resolvePromise()));
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
      },
    ],
    ["database", backend, () => backend.dispose()],
  ];
  {
    const stepItems = closures;
    const runStep = async ([name, acquired, close]) => {
      if (!acquired) {
        ledger.cleanup[name] = { status: "not-acquired-or-already-closed" };
        return;
      }
      try {
        await close();
        ledger.cleanup[name] = { status: "closed" };
      } catch (error) {
        ledger.cleanup[name] = { error: errorText(error), status: "failed" };
        errors.push(error);
      }
    };
    for await (const _ of (async function* closeSteps() {
      for (const stepInput of stepItems) {
        yield runStep(stepInput);
      }
    })()) {
      continue;
    }
  }
  ledger.cleanup.contextClosed = ledger.cleanup.context.status === "closed";
  ledger.cleanup.browserClosed =
    ledger.cleanup.browser.status === "closed" && ledger.cleanup.browserServer.status === "closed";
  ledger.cleanup.endpointClosed = ledger.cleanup.endpoint.status === "closed";
  ledger.cleanup.databaseClosed = ledger.cleanup.database.status === "closed";
};

const retainFailureProfile = async function retainFailureProfile(cdp, evidence, phase, capture) {
  // Stop each active profile once. Retain the collected timeline even if stopping fails.
  await capture(
    "partial-cpu-profile.json",
    async () => {
      if (evidence.cpuProfile) {
        return evidence.cpuProfile;
      }
      evidence.profilerRunning = false;
      const result = await cdp.send("Profiler.stop");
      return result.profile;
    },
    Boolean(evidence.cpuProfile || (cdp && evidence.profilerRunning)),
    "Profiler was not running or already stopped; see successful profile artifact if saved",
  );
  if (cdp && evidence.tracingRunning) {
    await capture("partial-trace-stop.json", async () => {
      await stopLocalTrace(cdp, evidence);
      return { status: "stopped" };
    });
  }
  await capture(
    "partial-timeline.json",
    () => ({ traceEvents: evidence.traceEvents }),
    phase === "profile",
  );
};

export const runLocalHarness = async function runLocalHarness({
  output: outputPath,
  phase,
  execute,
}) {
  const output = resolve(outputPath);
  // Never merge or overwrite a run.
  await mkdir(output, { mode: 0o700 });
  const ledger = {
    browser: null,
    captures: {},
    cleanup: {},
    database: null,
    output,
    owner: "tasks-navigation-local-harness",
    phase,
    processPid: process.pid,
    run: randomUUID(),
    server: null,
    status: "running",
  };
  const resources = {};
  const evidence = {
    activeMovement: null,
    blocked: [],
    consoleErrors: [],
    movements: [],
    profilerRunning: false,
    provenance: null,
    requests: [],
    stage: "setup",
    traceEvents: [],
    tracingRunning: false,
    warmup: [],
  };
  const errors = [];
  const saveLedger = async () => {
    // A failed write cannot truncate the last ownership record or commit completion.
    const pending = join(output, `.ownership-ledger-${randomUUID()}.json`);
    await writeFile(pending, `${JSON.stringify(ledger, null, 2)}\n`, { flag: "wx" });
    await rename(pending, join(output, "ownership-ledger.json"));
    // On failure retain the exact pending file. Do not retry or delete evidence.
  };
  const write = async (name, value) => {
    try {
      await writeFile(
        join(output, name),
        typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
        { flag: "wx" },
      );
      ledger.captures[name] = { status: "saved" };
    } catch (error) {
      ledger.captures[name] = { error: errorText(error), status: "failed" };
      throw error;
    }
  };
  // Each capture is independent, including failed writes. Missing browser state is explicit.
  const capture = async (
    name,
    read,
    available = true,
    reason = "Not acquired or no longer available",
  ) => {
    if (!available) {
      ledger.captures[name] = { reason, status: "unavailable" };
      return;
    }
    try {
      const value = await read();
      if (value === undefined) {
        ledger.captures[name] = { reason: "Lab evidence not initialized", status: "unavailable" };
        return;
      }
      await write(name, value);
    } catch (error) {
      ledger.captures[name] = { error: errorText(error), status: "failed" };
      errors.push(error);
    }
  };
  let original;
  try {
    await saveLedger();
    await execute({ capture, evidence, ledger, output, resources, saveLedger, write });
  } catch (error) {
    original = error;
    ledger.originalFailure = errorText(error);
    const { page, cdp } = resources;
    const livePage = Boolean(page && !page.isClosed());
    await capture("partial-movements.json", () => ({
      activeMovement: evidence.activeMovement,
      movements: evidence.movements,
      stage: evidence.stage,
      warmup: evidence.warmup,
    }));
    await capture(
      "partial-raw.json",
      () =>
        page.evaluate(() => {
          const probe = window.lab?.probe;
          if (!probe) {
            return;
          }
          // Flush queued observations and finish an interrupted sample before export.
          probe.dispose();
          return probe.export();
        }),
      livePage,
    );
    await capture(
      "partial-qualification.json",
      () => page.evaluate(() => window.lab?.qualification.ledger.export()),
      livePage,
    );
    if (livePage) {
      try {
        await page.screenshot({ path: join(output, "failed-ui.png") });
        ledger.captures["failed-ui.png"] = { status: "saved" };
      } catch (captureError) {
        ledger.captures["failed-ui.png"] = { error: errorText(captureError), status: "failed" };
        errors.push(captureError);
      }
    } else {
      ledger.captures["failed-ui.png"] = { reason: "No live page", status: "unavailable" };
    }
    await capture(
      "failed-dom.json",
      () =>
        page.evaluate(() => ({
          descriptionText: document.querySelector(".bb-tasks-editor[data-variant=doc] .tiptap")
            ?.textContent,
          detailHtml: document.querySelector("[data-detail-key]")?.outerHTML,
          fixtureTask: window.lab?.fixture.tasks[0],
          navigation: window.lab?.slot?.inspection.navigateCalls,
          order: [...document.querySelectorAll("[data-task-key]")].map(
            (row) => row.dataset.taskKey ?? null,
          ),
          qualification: window.lab?.qualification.ledger.export(),
          state: window.lab?.read?.(),
        })),
      livePage,
    );
    await retainFailureProfile(cdp, evidence, phase, capture);
  } finally {
    await capture("browser-evidence.json", () => ({
      blocked: evidence.blocked,
      consoleErrors: evidence.consoleErrors,
      requests: evidence.requests,
    }));
    await capture("rpc-calls.json", () => resources.backend.calls, Boolean(resources.backend));
    await closeLocalResources(resources, ledger, errors);
    // result.json prepares evidence; only the final ownership ledger commits it.
    // Keep the warm summary in that same commit, never in a standalone ranking file.
    if (!original && !errors.length) {
      try {
        if (phase === "latency" && evidence.raw) {
          ledger.summary = summarize(evidence.raw);
        }
        await write("result.json", {
          completionArtifact: "ownership-ledger.json",
          phase,
          provenance: evidence.provenance,
          run: ledger.run,
          status: "prepared",
        });
      } catch (error) {
        ledger.terminalError = errorText(error);
        errors.push(error);
      }
    }
    ledger.status = original || errors.length ? "failed" : "completed";
    const publishFailure = async (name) => {
      ledger.status = "failed";
      delete ledger.summary;
      await capture(name, () => ({
        dirtyState: ledger.dirtyState,
        error: ledger.originalFailure ?? errorText(errors[0]),
        ledger: structuredClone(ledger),
        outcomes: { captures: { ...ledger.captures }, cleanup: ledger.cleanup },
        provenance: evidence.provenance,
        sourceCommit: ledger.sourceCommit,
        status: "BLOCKED",
      }));
    };
    const alreadyFailed = ledger.status === "failed";
    if (alreadyFailed) {
      await publishFailure("failure.json");
    }
    try {
      // Includes the actual result/failure publication outcome.
      await saveLedger();
    } catch (error) {
      errors.push(error);
      ledger.persistence = { error: errorText(error), status: "failed" };
      // An earlier failure artifact is immutable. Add late persistence evidence separately.
      await publishFailure(alreadyFailed ? "terminal-failure.json" : "failure.json");
    }
  }
  if (original) {
    throw original;
  }
  if (errors.length) {
    throw new AggregateError(errors, "Local harness cleanup or evidence failed");
  }
  return ledger;
};
