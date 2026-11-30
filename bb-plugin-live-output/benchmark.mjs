// Deterministic scheduling simulation, not a CPU or production-latency benchmark.
// bun build benchmark.mjs --target node --outfile /tmp/live-output-benchmark.mjs
// node --expose-gc /tmp/live-output-benchmark.mjs <idle|active>
import { setImmediate as flush } from "node:timers/promises";
import { OutputCollector } from "./collector.ts";

const [mode = "active"] = process.argv.slice(2);
if (!["idle", "active"].includes(mode) || !global.gc) {
  throw new Error("Supply idle|active, using --expose-gc");
}
const originals = {
  clear: globalThis.clearInterval,
  interval: globalThis.setInterval,
  now: Date.now,
  timeout: AbortSignal.timeout,
};
let now = 100_000;
let tick;
Date.now = () => now;
globalThis.setInterval = (fn) => {
  tick = fn;
  return 1;
};
globalThis.clearInterval = () => {
  tick = undefined;
};
AbortSignal.timeout = () => new AbortController().signal;
const metadata = (id) => ({
  archivedAt: null,
  createdAt: 90_000,
  deletedAt: null,
  id,
  parentThreadId: null,
  providerId: "fixture",
  status: "idle",
  title: id,
  titleFallback: null,
  updatedAt: 90_000,
  visibility: "visible",
});
const idle = Array.from({ length: 850 }, (_, i) => metadata(`idle_${i}`));
const streams =
  mode === "active" ? Array.from({ length: 10 }, (_, i) => metadata(`live_${i}`)) : [];
const rows = [...idle, ...streams];
const events = new Map(rows.map((row) => [row.id, []]));
const progress = new Map();
const returned = new Set();
const counters = { discovery: 0, errors: 0, events: 0, hints: 0, identity: 0, idleEvents: 0 };
const verified = new Set();
let measuring = false;
const api = {
  events: {
    list: ({ threadId, afterSeq, beforeSeq, order, limit }) =>
      Promise.try(() => {
        counters.events += 1;
        if (threadId.startsWith("idle_")) {
          counters.idleEvents += 1;
          if (measuring) {
            verified.add(threadId);
          }
        }
        const source = events.get(threadId);
        if (!source) {
          counters.errors += 1;
          throw new Error("Unknown fixture events");
        }
        const page = source.filter(
          (event) =>
            (afterSeq === undefined || event.seq > Number(afterSeq)) &&
            (beforeSeq === undefined || event.seq < Number(beforeSeq)),
        );
        if (order === "desc") {
          page.reverse();
        }
        const result = page.slice(0, Number(limit));
        for (const event of result) {
          returned.add(`${threadId}:${event.seq}`);
          progress.set(threadId, Math.max(progress.get(threadId) ?? 0, event.seq));
        }
        return result;
      }),
  },
  get: ({ threadId }) =>
    Promise.try(() => {
      counters.identity += 1;
      const row = rows.find((entry) => entry.id === threadId);
      if (!row) {
        counters.errors += 1;
        throw new Error("Unknown fixture identity");
      }
      return row;
    }),
  list: ({ archived, offset, limit }) =>
    Promise.try(() => {
      counters.discovery += 1;
      return archived ? [] : rows.slice(offset, offset + limit);
    }),
};
const advance = async () => {
  now += 1000;
  tick?.();
  await flush();
};
global.gc();
const heapBefore = process.memoryUsage().heapUsed;
const collector = new OutputCollector(() => api);
const control = new AbortController();
try {
  void collector.run(control.signal);
  await flush();
  await Array.fromAsync(Array.from({ length: 4 }), async () => {
    await advance();
  });
  for (const row of rows) {
    collector.observe(row, 1);
    counters.hints += 1;
  }
  await Array.fromAsync(Array.from({ length: 90 }), async () => {
    await advance();
  });
  const before = { ...counters };
  measuring = true;
  let maxSequenceLag = 0;
  let maxTimestampLagMs = 0;
  let emittedBytes = 0;
  let peakBacklog = 0;
  let missedHintCountedAt = null;
  const measuredSeconds = 1200;
  const started = now;
  const seconds = Array.from({ length: measuredSeconds }, (_, index) => index + 1);
  await Array.fromAsync(seconds, async (second) => {
    for (const row of streams) {
      // UTF-8 is six bytes; counts and freshness do not use smoothed rates.
      events.get(row.id).push({
        createdAt: now + 100,
        data: { delta: "é🙂" },
        seq: second,
        threadId: row.id,
        type: "item/agentMessage/delta",
      });
      emittedBytes += 6;
      collector.observe(row, second);
      counters.hints += 1;
    }
    if (second === 1) {
      // One previously observed idle thread emits without a notification.
      events.get("idle_849").push({
        createdAt: now + 100,
        data: { delta: "abcd" },
        seq: 1,
        threadId: "idle_849",
        type: "item/agentMessage/delta",
      });
      emittedBytes += 4;
    }
    await advance();
    const snapshot = collector.snapshot();
    if (snapshot.failures || counters.errors) {
      throw new Error("Simulation SDK failure");
    }
    peakBacklog = Math.max(peakBacklog, snapshot.backlog);
    if (returned.has("idle_849:1") && missedHintCountedAt === null) {
      missedHintCountedAt = now - started;
    }
    for (const row of streams) {
      const latest = progress.get(row.id) ?? 0;
      maxSequenceLag = Math.max(maxSequenceLag, second - latest);
      const accountedAt = events.get(row.id)[latest - 1]?.createdAt ?? started;
      maxTimestampLagMs = Math.max(maxTimestampLagMs, now - accountedAt);
    }
  });
  const final = collector.snapshot();
  const uniqueBytes = [...returned].reduce(
    (sum, key) => sum + (key.startsWith("live_") ? 6 : 4),
    0,
  );
  if (final.totalBytes !== uniqueBytes || final.deltas !== returned.size) {
    throw new Error("Collector accounting differs from unique returned events");
  }
  const reads = Object.fromEntries(
    Object.entries(counters).map(([key, value]) => [key, value - before[key]]),
  );
  const idleMembersVerified = verified.size;
  // Clear load-generator history and indexes before measuring collector retention.
  events.clear();
  returned.clear();
  progress.clear();
  verified.clear();
  global.gc();
  const heapRetainedMiB = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
  console.log(
    JSON.stringify({
      countedBytes: final.totalBytes,
      countedDeltas: final.deltas,
      emittedBytes,
      failures: final.failures,
      finalBacklog: final.backlog,
      heapRetainedMiB,
      idleMembersVerified,
      maxSequenceLag,
      maxTimestampLagMs,
      measuredSeconds,
      missedHintCountedAfterMs: missedHintCountedAt,
      mode,
      peakBacklog,
      reads,
      samples: final.samples.length,
      threads: rows.length,
      uncountedBytes: emittedBytes - final.totalBytes,
    }),
  );
} finally {
  control.abort();
  collector.dispose();
  Date.now = originals.now;
  globalThis.setInterval = originals.interval;
  globalThis.clearInterval = originals.clear;
  AbortSignal.timeout = originals.timeout;
}
