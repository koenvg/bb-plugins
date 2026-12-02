import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import path2 from "node:path";
import { runLocalHarness } from "./local-lifecycle.mjs";

const { resolve, join } = path2;
const here = import.meta.dirname;
const require = createRequire(join(here, "../../package.json"));
const { chromium } = require("@playwright/test");
const output = resolve(process.argv[2]);
const profile = process.argv[3] === "profile";
if (!process.argv[2]) {
  throw new Error("Usage: node home-measure.mjs NEW_OUTPUT_DIR [profile]");
}
await runLocalHarness({
  execute: async ({ resources, capture }) => {
    const server = spawn(
      process.execPath,
      [join(here, "home-server.mjs"), join(output, "server")],
      {
        cwd: resolve(here, "../../.."),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    resources.serverProcess = server;
    let log = "";
    server.stdout.on("data", (data) => {
      log += data;
    });
    server.stderr.on("data", (data) => {
      log += data;
    });
    let browser;
    let page;
    let cdp;
    try {
      const origin = await (() => {
        const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
        try {
          const timer = setTimeout(
            () => reject(new Error(`No owned origin handoff: ${log}`)),
            30_000,
          );
          server.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`Server exit ${code} ${log}`));
          });
          server.stdout.on("data", () => {
            const match = log.match(/BB_FIXTURE_READY (?<readyPayload>.+)/u);
            if (match) {
              clearTimeout(timer);
              resolvePromise(JSON.parse(match[1]).origin);
            }
          });
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      })();
      browser = await chromium.launch({
        executablePath:
          process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
          "/Users/koen/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        headless: true,
      });
      resources.browser = browser;
      const context = await browser.newContext({
        serviceWorkers: "block",
        timezoneId: "UTC",
        viewport: { height: 900, width: 1920 },
      });
      const blocked = [];
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin !== origin) {
          blocked.push(route.request().url());
          return route.abort();
        }
        return route.continue();
      });
      page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      await page.waitForSelector('[data-task-key="BENCH-11"]');
      if (!(await page.locator(".task-list-columns").isVisible())) {
        throw new Error("Wide HOME LIST columns required");
      }
      await fs.writeFile(
        join(output, "browser.json"),
        JSON.stringify(
          {
            executable: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || "cached full Chromium 1248",
            origin,
            profile,
            version: browser.version(),
          },
          null,
          2,
        ),
      );
      cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await page.evaluate(() => {
        window.bench = { active: null, calls: [], errors: [], frames: [], pending: 0, samples: [] };
        const b = window.bench;
        window.addEventListener("error", (e) => b.errors.push(String(e.message)));
        window.addEventListener("unhandledrejection", (e) => b.errors.push(String(e.reason)));
        const original = window.fetch;
        window.fetch = async (...args) => {
          const method = String(args[0]).split("/").at(-1);
          const call = { end: null, method, ok: false, start: performance.now() };
          b.calls.push(call);
          b.pending += 1;
          try {
            const response = await original(...args);
            const copy = await response.clone().json();
            call.ok = response.ok && copy.ok !== false;
            return response;
          } finally {
            call.end = performance.now();
            b.pending -= 1;
          }
        };
        let last;
        const frame = () => {
          const now = performance.now();
          const gap = last === undefined ? 0 : now - last;
          b.frames.push(gap);
          last = now;
          const s = b.active;
          if (s?.start) {
            s.gaps.push(gap);
            const row = document.querySelector(`[data-task-key="${s.key}"]`);
            const matches =
              s.kind === "switch"
                ? row?.dataset.selected === "true"
                : row?.closest("section")?.querySelector("[data-status-group-header]")?.dataset
                    .statusGroupHeader === s.status;
            if (matches && !s.visual) {
              s.visual = performance.now();
            }
            const calls = b.calls.slice(s.callStart);
            const completed =
              s.kind === "switch"
                ? document
                    .querySelector(".lab-ticket")
                    ?.textContent.includes(
                      window.lab.fixture.tasks.find((t) => t.key === s.key).title,
                    )
                : calls.some((c) => c.method === "updateTask" && c.end && c.ok) &&
                  calls.some((c) => c.method === "listTasks" && c.end && c.ok);
            if (matches && completed && b.pending === 0) {
              if (!s.complete) {
                s.complete = performance.now();
              }
              s.settledFrames += 1;
              if (s.settledFrames >= 3) {
                s.end = performance.now();
                s.calls = calls;
                s.worstGap = Math.max(...s.gaps);
                s.visualMs = s.visual - s.start;
                s.completionMs = s.complete - s.start;
                s.rows = document.querySelectorAll("[data-task-key]").length;
                b.samples.push(s);
                b.active = null;
              }
            } else {
              s.settledFrames = 0;
            }
            if (performance.now() - s.start > 10_000) {
              s.error = "timeout";
              b.samples.push(s);
              b.active = null;
            }
          }
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        b.arm = (spec) => {
          if (b.active) {
            throw new Error("Previous interaction unfinished");
          }
          b.active = {
            ...spec,
            callStart: b.calls.length,
            gaps: [],
            settledFrames: 0,
            start: null,
          };
          document.addEventListener(
            spec.kind === "switch" ? "keydown" : "click",
            () => {
              b.active.start = performance.now();
            },
            { capture: true, once: true },
          );
        };
      });
      await page.click('[data-task-key="BENCH-21"] [data-nav-item]');
      await page.waitForFunction(() => window.lab.read().rendered);
      const idle = await page.evaluate(() =>
        (() => {
          const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
          try {
            const start = window.bench.frames.length;
            setTimeout(() => resolvePromise(window.bench.frames.slice(start)), 2500);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })(),
      );
      await fs.writeFile(`${output}/idle.json`, JSON.stringify(idle));
      if (
        idle.length < 100 ||
        [...idle].toSorted((a, b) => a - b)[Math.floor(idle.length * 0.95)] > 20
      ) {
        throw new Error(
          `Invalid idle cadence. ${idle.length} frames in 2500ms. See ${output}/idle.json`,
        );
      }
      if (profile) {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.start");
        await cdp.send("Tracing.start", {
          categories: "devtools.timeline,blink.user_timing,v8",
          transferMode: "ReturnAsStream",
        });
      }
      await Array.fromAsync(
        (function* () {
          for (let run = 0; run < (profile ? 1 : 5); run += 1) {
            yield run;
          }
        })(),
        async (run) => {
          await Array.fromAsync(
            (function* () {
              for (let i = 0; i < (profile ? 12 : 32); i += 1) {
                yield i;
              }
            })(),
            async (i) => {
              const key = i % 2 === 0 ? "BENCH-26" : "BENCH-21";
              await page.focus(
                `[data-task-key="${i % 2 === 0 ? "BENCH-21" : "BENCH-26"}"] [data-nav-item]`,
              );
              await page.evaluate((spec) => window.bench.arm(spec), {
                key,
                kind: "switch",
                run,
                warmup: i < 8,
              });
              await page.keyboard.press(i % 2 === 0 ? "ArrowDown" : "ArrowUp");
              await page.waitForFunction(() => !window.bench.active);
              if (await page.evaluate(() => Boolean(window.bench.samples.at(-1)?.error))) {
                throw new Error("Interaction timeout");
              }
              if (
                !(await page.evaluate((candidateKey) => {
                  const state = window.lab.read();
                  return state.rendered && state.detailKey === candidateKey;
                }, key))
              ) {
                throw new Error("Full selected ticket mismatch");
              }
            },
          );
          await Array.fromAsync(
            (function* () {
              for (let i = 0; i < (profile ? 12 : 32); i += 1) {
                yield i;
              }
            })(),
            async (i) => {
              await page.click('[data-task-key="BENCH-11"] button[aria-label^="Change status"]');
              const status = i % 2 === 0 ? "todo" : "backlog";
              await page.evaluate((spec) => window.bench.arm(spec), {
                key: "BENCH-11",
                kind: "status",
                run,
                status,
                warmup: i < 8,
              });
              await page
                .getByRole("menuitem", {
                  exact: true,
                  name: status === "todo" ? "Todo" : "Backlog",
                })
                .click();
              await page.waitForFunction(() => !window.bench.active);
              if (await page.evaluate(() => Boolean(window.bench.samples.at(-1)?.error))) {
                throw new Error("Interaction timeout");
              }
            },
          );
          const raw = await page.evaluate(() => ({
            browser: navigator.userAgent,
            errors: window.bench.errors,
            failedCalls: window.bench.calls.filter((c) => !c.ok),
            production: window.lab.production,
            samples: window.bench.samples,
            viewport: [innerWidth, innerHeight],
            visibility: document.visibilityState,
          }));
          await fs.writeFile(`${output}/control-${run + 1}.json`, JSON.stringify(raw, null, 2));
          console.log({
            errors: raw.errors,
            measured: raw.samples.filter((s) => !s.warmup).length,
            run,
            timeouts: raw.samples.filter((s) => s.error).length,
          });
        },
      );
      console.log(
        await page.evaluate(() => {
          const selectedRow = document.querySelector('[data-selected="true"]');
          return {
            rows: document.querySelectorAll("[data-task-key]").length,
            selected: selectedRow ? (selectedRow.dataset.taskKey ?? null) : undefined,
          };
        }),
      );
      if (profile) {
        const result = await cdp.send("Profiler.stop");
        await fs.writeFile(join(output, "cpu-profile.json"), JSON.stringify(result.profile));
        const done = (() => {
          const { promise, resolve: resolvePromise, reject } = Promise.withResolvers();
          try {
            cdp.once("Tracing.tracingComplete", resolvePromise);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
        await cdp.send("Tracing.end");
        const { stream } = await done;
        let trace = "";
        {
          const runStep = async () => {
            const chunk = await cdp.send("IO.read", { handle: stream });
            trace += chunk.data;
            if (chunk.eof) {
              return { kind: "break" };
            }
          };
          for await (const stepResult of (async function* () {
            while (true) {
              yield runStep();
            }
          })()) {
            if (stepResult?.kind === "break") {
              break;
            }
          }
        }
        await cdp.send("IO.close", { handle: stream });
        await fs.writeFile(join(output, "timeline.json"), trace);
      }
      await page.screenshot({ path: join(output, "fixture.png") });
      await fs.writeFile(join(output, "errors.json"), JSON.stringify({ blocked, errors }));
      if (errors.length || blocked.length) {
        throw new Error("Browser errors/network");
      }
    } finally {
      await capture(
        "partial.json",
        () =>
          page.evaluate(() => ({
            active: window.bench?.active,
            errors: window.bench?.errors,
            samples: window.bench?.samples,
          })),
        Boolean(page),
      );
      await capture("server.log", () => log);
    }
  },
  output,
  phase: "home",
});
console.log(output);
