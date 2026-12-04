import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createFixture, fixtureDigest, writeFixture, cleanupFixture } from "./fixture.mjs";
import { createProbe } from "./probe.mjs";
import { summarize } from "./report.mjs";

const { join } = path;

const owner = "bbp60-local-test";
test("100 owned tasks, ten 2 KiB descriptions, without activity fixtures", () => {
  const f = createFixture(owner);
  assert.deepEqual(f, createFixture(owner));
  assert.equal(
    fixtureDigest(f),
    "e3c94f94e1d5e6b84bc2bf14c11d2a02abffabe7e3541c9cb4f8fb173a72e143",
  );
  assert.equal(f.tasks.length, 100);
  assert.equal(new Set(f.tasks.map((t) => t.key)).size, 100);
  assert.equal(f.warmKeys.length, 10);
  for (const key of f.warmKeys) {
    const t = f.tasks.find((candidateTask) => candidateTask.key === key);
    assert.ok(Buffer.byteLength(t.description) >= 2000);
    assert.ok(Buffer.byteLength(t.description) < 2300);
    assert.match(t.description, /\n- /u);
    assert.ok(t.labelIds.length && t.dueDate);
  }
  assert.ok(!Object.hasOwn(f, "activity"));
  assert.throws(() => createFixture("../real-tasks"));
});
test("cleanup refuses a foreign owner, changed contents, and extra files", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbp60-test-"));
  const dir = join(root, "owned");
  try {
    await writeFixture(dir, owner);
    await assert.rejects(cleanupFixture(dir, "another-owner"));
    await writeFile(join(dir, "unowned.txt"), "leave this alone");
    await assert.rejects(cleanupFixture(dir, owner));
    await rm(join(dir, "unowned.txt"));
    const original = await readFile(join(dir, "fixture.json"));
    await writeFile(join(dir, "fixture.json"), "{}");
    await assert.rejects(cleanupFixture(dir, owner));
    await writeFile(join(dir, "fixture.json"), original);
    await cleanupFixture(dir, owner);
    await assert.rejects(readFile(join(dir, "fixture.json")));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
const harness = function harness(mode, PerformanceObserver) {
  const resolvedMode = mode ?? "latency";
  let time = 0;
  let state = {
    detailKey: "A",
    heading: "A title",
    marker: "A description",
    rendered: true,
    rowKey: "A",
    visible: true,
  };
  const frames = [];
  const marks = [];
  let listener;
  const win = {
    PerformanceObserver,
    addEventListener: (_, onEvent) => {
      listener = onEvent;
    },
    innerHeight: 900,
    innerWidth: 1440,
    performance: { mark: (name) => marks.push(name), now: () => time },
    removeEventListener() {},
    requestAnimationFrame: (onFrame) => {
      frames.push(onFrame);
      return frames.length;
    },
  };
  const probe = createProbe({ mode: resolvedMode, read: () => state, timeoutMs: 500, window: win });
  return {
    frame: (dt = 16) => {
      time += dt;
      frames.shift()?.();
    },
    key: () =>
      listener({
        altKey: false,
        ctrlKey: false,
        isComposing: false,
        key: "ArrowDown",
        metaKey: false,
        repeat: false,
        shiftKey: false,
        target: {},
      }),
    marks,
    probe,
    state: (s) => {
      state = s;
    },
  };
};
const arm = (h, classification = "warm") =>
  h.probe.arm(
    Object.fromEntries([
      ["fromKey", "A"],
      ["key", "B"],
      ["title", "B title"],
      ["marker", "B description"],
      ["classification", classification],
    ]),
  );
const ready = {
  detailKey: "B",
  heading: "B title",
  marker: "B description",
  rendered: true,
  rowKey: "B",
  visible: true,
};
test("profile marks the presented movement without changing the page's Date formatter", () => {
  const original = Date.prototype.toLocaleDateString;
  const h = harness("profile");
  try {
    assert.equal(Date.prototype.toLocaleDateString, original);
    arm(h);
    h.key();
    h.state(ready);
    h.frame();
    h.frame();
    const result = h.probe.export();
    assert.equal(result.mode, "profile");
    assert.equal(result.samples[0].status, "presented");
    assert.equal(result.dateWork, null);
    assert.deepEqual(h.marks, ["bbp60-0-start", "bbp60-0-end"]);
  } finally {
    h.probe.dispose();
  }
  assert.equal(Date.prototype.toLocaleDateString, original);
});
test("ends only after a matching rendered description and a presentation opportunity", () => {
  const h = harness();
  arm(h);
  h.key();
  h.frame();
  h.state({ ...ready, rendered: false });
  h.frame();
  assert.equal(h.probe.samples.length, 0);
  h.state(ready);
  h.frame();
  assert.equal(h.probe.samples.length, 0);
  h.frame();
  assert.equal(h.probe.samples[0].status, "presented");
  assert.equal(h.probe.samples[0].latencyMs, 64);
  assert.ok(h.probe.samples[0].blankMs > 0);
  h.probe.dispose();
});
test("a mismatched row at the final frame fails rather than entering warm statistics", () => {
  const h = harness();
  arm(h);
  h.key();
  h.state(ready);
  h.frame();
  h.state({ ...ready, rowKey: "C" });
  h.frame();
  assert.equal(h.probe.samples[0].status, "failed");
  assert.throws(() => summarize({ mode: "latency", samples: h.probe.samples }));
});
test("timeouts, save waits and cold transitions stay distinct", () => {
  for (const classification of ["cold", "save-pending", "failed"]) {
    const h = harness();
    arm(h, classification);
    h.key();
    h.frame(501);
    assert.equal(h.probe.samples[0].classification, classification);
    assert.equal(h.probe.samples[0].status, "failed");
  }
});
test("profiling and final runs cannot be mixed; failed warm samples block acceptance", () => {
  const sample = {
    blankMs: 0,
    classification: "warm",
    detailKey: "B",
    key: "B",
    latencyMs: 20,
    rowKey: "B",
    status: "presented",
  };
  assert.throws(() =>
    summarize({ mode: "latency", samples: Array.from({ length: 29 }, () => ({ ...sample })) }),
  );
  assert.throws(() =>
    summarize({ mode: "profile", samples: Array.from({ length: 30 }, () => ({ ...sample })) }),
  );
  assert.throws(() =>
    summarize({
      mode: "latency",
      samples: [
        ...Array.from({ length: 30 }, () => ({ ...sample })),
        { ...sample, status: "failed" },
      ],
    }),
  );
  const h = harness(
    "latency",
    class {
      static supportedEntryTypes = ["resource"];
      connected = false;
      records = [{ duration: 2, name: "/task/B", startTime: 4 }];
      observe() {
        this.connected = true;
      }
      disconnect() {
        this.connected = false;
      }
      takeRecords() {
        return this.records;
      }
    },
  );
  arm(h, "cold");
  h.key();
  h.state(ready);
  h.frame();
  h.frame();
  h.probe.dispose();
  const evidence = h.probe.export();
  assert.match(JSON.stringify(evidence), /^\{"mode":"latency","viewport":\[1440,900\],"samples":/u);
  const r = summarize({
    ...evidence,
    samples: [
      ...Array.from({ length: 30 }, (_, i) => ({ ...sample, latencyMs: i + 1 })),
      ...evidence.samples,
    ],
  });
  assert.deepEqual(r.warm, { blankMs: 0, count: 30, medianMs: 15.5, p95Ms: 29, worstMs: 30 });
  assert.equal(
    JSON.stringify(r),
    '{"warm":{"count":30,"medianMs":15.5,"p95Ms":29,"worstMs":30,"blankMs":0},' +
      '"other":{"cold":[{"fromKey":"A","key":"B","title":"B title","marker":"B description","classification":"cold",' +
      '"arrow":"ArrowDown","startTime":0,"lastFrame":16,"readyAt":16,"blankMs":0,"status":"presented",' +
      '"reason":null,"rowKey":"B","detailKey":"B","latencyMs":32,"endTime":32}],"failed":[],"save-pending":[]},' +
      '"longTasks":null,"requests":[{"name":"/task/B","startTime":4,"duration":2}],' +
      '"dateWork":"Not instrumented. Inspect the CPU profile and timeline from a separate profile run.",' +
      '"acceptance":"Timing summary only. Source, enabled plugins, trace and manual safety checks are separate gates."}',
  );
});

test("browser runner refuses missing approval or source evidence before touching a page", async () => {
  const { runNavigation } = await import("./runner.mjs");
  const page = new Proxy(
    {},
    {
      get() {
        throw new Error("Page must remain untouched.");
      },
    },
  );
  await assert.rejects(runNavigation(page, { fixture: createFixture(owner) }), /approval/u);
  await assert.rejects(
    runNavigation(page, { approvalReference: "test-only", fixture: createFixture(owner) }),
    /source/u,
  );
});

test("bounded driver warms ten keys, records 36 paired movements, and removes only its probe", async () => {
  const { runNavigation } = await import("./runner.mjs");
  const fixture = createFixture(owner);
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  let [current] = fixture.tasks;
  let time = 0;
  let listener;
  const frames = [];
  const read = () => ({
    detailKey: current.key,
    heading: current.title,
    marker: current.marker,
    rendered: true,
    rowKey: current.key,
    visible: true,
  });
  const win = {
    addEventListener: (_, fn) => {
      listener = fn;
    },
    innerHeight: 900,
    innerWidth: 1440,
    performance: { now: () => time },
    removeEventListener() {},
    requestAnimationFrame: (fn) => frames.push(fn),
  };
  globalThis.window = win;
  globalThis.document = {};
  const cdpCommands = [];
  let detached = false;
  const page = {
    addScriptTag: () =>
      Promise.try(() => {
        globalThis.bbp60Module = {
          createProbe: (options) => createProbe({ ...options, read }),
          readNativeTicket: read,
        };
      }),
    context: () => ({
      browser: () => ({ version: () => "test-browser" }),
      newCDPSession: () =>
        Promise.try(() => ({
          detach: () =>
            Promise.try(() => {
              detached = true;
            }),
          send: (...args) => Promise.try(() => cdpCommands.push(args)),
        })),
    }),
    evaluate: (fn, arg) => Promise.try(() => fn(arg)),
    keyboard: {
      press: (key) =>
        Promise.try(() => {
          listener({ key, target: {} });
          current = fixture.tasks[fixture.tasks.indexOf(current) + (key === "ArrowDown" ? 1 : -1)];
        }),
    },
    locator: (selector) => ({
      click: () =>
        Promise.try(() => {
          current = fixture.tasks.find((t) => selector.includes(`"${t.key}"`));
        }),
      evaluateAll: (fn) =>
        Promise.try(() => fn(fixture.tasks.map((t) => ({ dataset: { taskKey: t.key } })))),
      focus: async () => {},
    }),
    off() {},
    on() {},
    setViewportSize: async () => {},
    waitForFunction: (fn, arg) =>
      Promise.try(() => {
        for (let i = 0; i < 100; i += 1) {
          if (fn(arg)) {
            return;
          }
          time += 16;
          frames.shift()?.();
        }
        throw new Error("Mock timeout.");
      }),
  };
  try {
    const run = await runNavigation(page, {
      approvalReference: "unit-test-only",
      fixture,
      identities: {
        quota: { bundle: "test", enabled: true, sourceCommit: "test" },
        tasks: { bundle: "test", enabled: true, sourceCommit: "test" },
      },
    });
    assert.equal(run.error, null);
    const root = await mkdtemp(join(tmpdir(), "bbp60-digest-"));
    const dir = join(root, "owned");
    try {
      await writeFixture(dir, owner);
      const bytes = await readFile(join(dir, "fixture.json"));
      const ownership = JSON.parse(await readFile(join(dir, "ownership.json"), "utf-8"));
      assert.equal(run.fixtureSha256, ownership.sha256);
      assert.equal(run.fixtureSha256, createHash("sha256").update(bytes).digest("hex"));
    } finally {
      await rm(root, { force: true, recursive: true });
    }
    assert.equal(run.warmup.samples.length, 18);
    assert.equal(run.samples.length, 36);
    assert.equal(summarize(run).warm.count, 36);
    assert.deepEqual(cdpCommands, [["Emulation.setCPUThrottlingRate", { rate: 1 }]]);
    assert.equal(detached, true);
    assert.equal(globalThis.bbp60Probe, undefined);
    assert.equal(globalThis.bbp60Module, undefined);
  } finally {
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
    delete globalThis.bbp60Probe;
    delete globalThis.bbp60Module;
  }
});

test("native DOM probe does not count offscreen descriptions as presented", async () => {
  const { readNativeTicket } = await import("./probe.mjs");
  const rect = { bottom: 200, height: 100, left: 100, right: 600, top: 100, width: 500 };
  const heading = { closest: () => null, getClientRects: () => [rect], textContent: "B title" };
  let descriptionRect = { ...rect, bottom: 1100, top: 1000 };
  const description = {
    closest: () => null,
    getClientRects: () => [descriptionRect],
    querySelector: (tag) => (tag === "h2" ? { textContent: "B description" } : {}),
  };
  const detail = {
    dataset: { detailKey: "B" },
    getClientRects: () => [rect],
    querySelector: (selector) => (selector.startsWith("h1") ? heading : description),
  };
  const document = {
    defaultView: { innerHeight: 900, innerWidth: 1440 },
    querySelectorAll: (selector) =>
      selector.startsWith("[data-task-key]") ? [{ dataset: { taskKey: "B" } }] : [detail],
  };
  assert.equal(readNativeTicket(document).visible, false);
  descriptionRect = rect;
  assert.equal(readNativeTicket(document).visible, true);
});

test("CDP configuration failure still detaches the created session", async () => {
  const { runNavigation } = await import("./runner.mjs");
  let detached = false;
  const page = {
    context: () => ({
      browser: () => ({ version: () => "test-browser" }),
      newCDPSession: () =>
        Promise.try(() => ({
          detach: () =>
            Promise.try(() => {
              detached = true;
            }),
          send: () =>
            Promise.try(() => {
              throw new Error("Configuration failed.");
            }),
        })),
    }),
    off() {},
    setViewportSize: async () => {},
  };
  const run = await runNavigation(page, {
    approvalReference: "unit-test-only",
    fixture: createFixture(owner),
    identities: {
      quota: { bundle: "test", enabled: true, sourceCommit: "test" },
      tasks: { bundle: "test", enabled: true, sourceCommit: "test" },
    },
  });
  assert.equal(run.error, "Configuration failed.");
  assert.match(
    JSON.stringify(run),
    /^\{"mode":"latency","error":"Configuration failed\.","identities":/u,
  );
  assert.match(JSON.stringify(run), /"machine":\{"platform":"[^"]+","architecture":"[^"]+"\}\}$/u);
  assert.equal(detached, true);
});
test("probe disposal failure cannot skip CDP detachment", async () => {
  const { runNavigation } = await import("./runner.mjs");
  let detached = false;
  const fixture = createFixture(owner);
  const page = {
    addScriptTag: () =>
      Promise.try(() => {
        globalThis.bbp60Module = {
          createProbe: () => ({
            dispose() {
              throw new Error("Disposal failed.");
            },
          }),
        };
      }),
    context: () => ({
      browser: () => ({ version: () => "test-browser" }),
      newCDPSession: () =>
        Promise.try(() => ({
          detach: () =>
            Promise.try(() => {
              detached = true;
            }),
          send: async () => {},
        })),
    }),
    evaluate: (fn, arg) => Promise.try(() => fn(arg)),
    locator: () => ({
      click: () =>
        Promise.try(() => {
          throw new Error("Click failed.");
        }),
      evaluateAll: (fn) =>
        Promise.try(() => fn(fixture.tasks.map((t) => ({ dataset: { taskKey: t.key } })))),
    }),
    off() {},
    setViewportSize: async () => {},
    waitForFunction: async () => {},
  };
  const previousWindow = globalThis.window;
  globalThis.window = {};
  try {
    await assert.rejects(
      runNavigation(page, {
        approvalReference: "unit-test-only",
        fixture,
        identities: {
          quota: { bundle: "test", enabled: true, sourceCommit: "test" },
          tasks: { bundle: "test", enabled: true, sourceCommit: "test" },
        },
      }),
      /Disposal failed/u,
    );
    assert.equal(detached, true);
  } finally {
    globalThis.window = previousWindow;
    delete globalThis.bbp60Probe;
    delete globalThis.bbp60Module;
  }
});
