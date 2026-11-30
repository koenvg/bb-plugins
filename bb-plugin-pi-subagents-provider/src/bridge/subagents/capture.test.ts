import { fail as missingValue } from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { createCaptureQueue, normalizeCapture } from "./capture.js";
import type { CaptureTarget } from "./capture.js";

const target = (id = "run") => ({
  asyncId: id,
  generation: 1,
  id,
  kind: "subagent" as const,
  sessionFile: "/owned/session",
  sessionId: "pi",
});
const reply = (t: CaptureTarget, requestId: string) => ({
  asyncId: t.asyncId,
  finalOutput: "answer",
  kind: "pi-subagents.inspect-reply",
  messages: [],
  requestId,
  task: "read files",
  truncated: { finalOutput: false, messages: 0, task: false },
  version: 1,
});
it("serializes, coalesces and correlates bounded capture without owning execution", async () => {
  let release!: () => void;
  const first = (() => {
    const { promise, resolve: r } = Promise.withResolvers<void>();
    release = r;
    return promise;
  })();
  const captures: unknown[] = [];
  const inspect = vi.fn(async (t, id) => {
    if (inspect.mock.calls.length === 1) {
      await first;
    }
    return reply(t, id);
  });
  const q = createCaptureQueue({
    accept: (_id, result) => captures.push(result),
    inspect,
    now: () => 1,
    rateMs: 0,
  });
  q.enqueue(target());
  q.enqueue(target("next"));
  q.enqueue(target("next"));
  expect(inspect).toHaveBeenCalledTimes(1);
  release();
  await q.drain();
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(captures).toHaveLength(2);
  q.dispose();
});
it("drains a terminal capture enqueued as the previous inspection finishes", async () => {
  const queued = Promise.withResolvers<void>();
  const accepted: string[] = [];
  const q = createCaptureQueue({
    accept: (id) => {
      accepted.push(id);
      if (id !== "first") {
        return;
      }
      queueMicrotask(() => {
        queueMicrotask(() => {
          queueMicrotask(() => {
            q.enqueue({ ...target("terminal"), terminal: true });
            queued.resolve();
          });
        });
      });
    },
    inspect: (entry, requestId) => Promise.resolve(reply(entry, requestId)),
    rateMs: 0,
  });
  q.enqueue(target("first"));
  await queued.promise;
  await q.drain();
  expect(accepted).toEqual(["first", "terminal"]);
  q.dispose();
});
it("rejects foreign and malformed captures and invalidates callbacks on disposal", async () => {
  const accepted = vi.fn();
  let release!: (v: unknown) => void;
  const q = createCaptureQueue({
    accept: accepted,
    inspect: () =>
      (() => {
        const { promise, resolve: r } = Promise.withResolvers<unknown>();
        release = r;
        return promise;
      })(),
    rateMs: 0,
  });
  q.enqueue(target());
  q.dispose();
  release(reply(target(), "wrong"));
  await q.drain();
  expect(accepted).not.toHaveBeenCalled();
});
it("times out unavailable captures without accepting a late replacement payload", async () => {
  vi.useFakeTimers();
  try {
    const accepted = vi.fn();
    const q = createCaptureQueue({
      accept: accepted,
      inspect: () => Promise.withResolvers<unknown>().promise,
      rateMs: 0,
      timeoutMs: 20,
    });
    q.enqueue(target());
    await vi.advanceTimersByTimeAsync(21);
    await q.drain();
    expect(
      (accepted.mock.calls[0] ?? missingValue("Expected accepted.mock.calls[0]"))[1].status,
    ).toBe("timeout");
    q.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("retains supported inspection tool metadata without inferring a background model", () => {
  const raw = {
    ...reply(target(), "req"),
    messages: [
      { kind: "toolCall", name: "bash", role: "assistant", text: "<script>unsafe</script>" },
      { isError: true, kind: "toolResult", name: "bash", role: "toolResult", text: "denied" },
    ],
  };
  const capture = normalizeCapture(raw, target(), "req", 10);
  expect(capture.status).toBe("captured");
  expect(capture.messages).toEqual(raw.messages);
  expect(capture.resolvedModel).toBeUndefined();
  expect(normalizeCapture(reply(target(), "req"), target(), "req", 10).status).toBe("captured");
  for (const foreign of [{ requestId: "foreign" }, { asyncId: "other" }, { childId: "other" }]) {
    expect(normalizeCapture({ ...raw, ...foreign }, target(), "req", 10).status).toBe("stale");
  }
  for (const metadata of [{ name: "x".repeat(161) }, { isError: "true" }]) {
    expect(
      normalizeCapture(
        { ...raw, messages: [{ ...raw.messages[0], ...metadata }] },
        target(),
        "req",
        10,
      ).status,
    ).toBe("stale");
  }
  expect(
    normalizeCapture({ ...raw, unknown: "x".repeat(64 * 1024) }, target(), "req", 10).status,
  ).toBe("unavailable");
  const bounded = normalizeCapture(
    {
      ...raw,
      messages: Array.from({ length: 25 }, () => raw.messages[1]),
      truncated: { finalOutput: false, messages: 3, task: false },
    },
    target(),
    "req",
    10,
  );
  expect(bounded.messages).toHaveLength(20);
  expect(
    (bounded.messages ?? missingValue("Expected bounded.messages")).every(
      (m) => m.name === "bash" && m.isError,
    ),
  ).toBe(true);
  expect((bounded.truncated ?? missingValue("Expected bounded.truncated")).messages).toBe(8);
});

it.each(["throw", "timeout", "absent"])(
  "preserves the normalized inspection when optional evidence is %s",
  async (mode) => {
    const accepted: unknown[] = [];
    const q = createCaptureQueue({
      accept: (_id, capture) => accepted.push(capture),
      inspect: (t, id) =>
        Promise.try(() => ({
          ...reply(t, id),
          resolvedModel: { capturedAt: 0, model: "untrusted", provider: "untrusted" },
        })),
      now: () => 10,
      rateMs: 0,
      resolveModel: () =>
        Promise.try(() => {
          if (mode === "throw") {
            throw new Error("Owned optional read failed");
          }
          if (mode === "timeout") {
            return Promise.withResolvers<
              { provider: string; model: string; capturedAt: number } | undefined
            >().promise;
          }
          return undefined;
        }),
      timeoutMs: 30,
    });
    q.enqueue(target());
    await q.drain();
    expect(accepted).toEqual([normalizeCapture(reply(target(), "req"), target(), "req", 10)]);
    q.dispose();
  },
);
it("enriches only after normalization and retains inspection fields and capture time", async () => {
  const accepted: unknown[] = [];
  const model = { capturedAt: 12, model: "child", provider: "actual" };
  const q = createCaptureQueue({
    accept: (_id, capture) => accepted.push(capture),
    inspect: (t, id) => Promise.try(() => reply(t, id)),
    now: () => 10,
    rateMs: 0,
    resolveModel: () => Promise.try(() => model),
  });
  q.enqueue(target());
  await q.drain();
  expect(accepted).toEqual([
    { ...normalizeCapture(reply(target(), "req"), target(), "req", 10), resolvedModel: model },
  ]);
  q.dispose();
  const resolveModel = vi.fn();
  const malformed = createCaptureQueue({
    accept() {},
    inspect: () => Promise.resolve({}),
    rateMs: 0,
    resolveModel,
  });
  malformed.enqueue(target());
  await malformed.drain();
  expect(resolveModel).not.toHaveBeenCalled();
  malformed.dispose();
});
it.each(["dispose", "replace"])(
  "suppresses an entire late enriched capture after %s",
  async (mode) => {
    let release!: () => void;
    const waiting = (() => {
      const { promise, resolve: r } = Promise.withResolvers<void>();
      release = r;
      return promise;
    })();
    let current = true;
    const accepted = vi.fn();
    const q = createCaptureQueue({
      accept: accepted,
      current: () => current,
      inspect: (t, id) => Promise.try(() => reply(t, id)),
      rateMs: 0,
      resolveModel: async () => {
        await waiting;
        return { capturedAt: 1, model: "old", provider: "old" };
      },
    });
    q.enqueue(target());
    await Promise.resolve();
    await Promise.resolve();
    if (mode === "dispose") {
      q.dispose();
    } else {
      current = false;
    }
    release();
    await q.drain();
    expect(accepted).not.toHaveBeenCalled();
    q.dispose();
  },
);
it("keeps optional work inside the remaining outer deadline", async () => {
  vi.useFakeTimers();
  try {
    const accepted = vi.fn();
    let signal: AbortSignal | undefined;
    const q = createCaptureQueue({
      accept: accepted,
      inspect: async (t, id) => {
        await (() => {
          const { promise, resolve: r, reject } = Promise.withResolvers<unknown>();
          try {
            setTimeout(r, 40);
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
        return reply(t, id);
      },
      rateMs: 0,
      resolveModel: (_t, s) =>
        Promise.try(() => {
          signal = s;
          return Promise.withResolvers<
            { provider: string; model: string; capturedAt: number } | undefined
          >().promise;
        }),
      timeoutMs: 50,
    });
    q.enqueue(target());
    await vi.advanceTimersByTimeAsync(51);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(
      (accepted.mock.calls[0] ?? missingValue("Expected accepted.mock.calls[0]"))[1],
    ).toMatchObject({ finalOutput: "answer", status: "captured" });
    expect(signal?.aborted).toBe(true);
    q.dispose();
  } finally {
    vi.useRealTimers();
  }
});
it("skips stale generation targets before inspection", async () => {
  const inspect = vi.fn();
  const accept = vi.fn();
  const q = createCaptureQueue({ accept, current: () => false, inspect });
  q.enqueue(target());
  await q.drain();
  expect(inspect).not.toHaveBeenCalled();
  expect(accept).not.toHaveBeenCalled();
  q.dispose();
});

it("preserves the eight-entry cap, terminal priority, coalescing and 750 ms spacing with enrichment", async () => {
  vi.useFakeTimers();
  try {
    const reads: { id: string; at: number }[] = [];
    const accepted: { id: string; status: string }[] = [];
    const q = createCaptureQueue({
      accept: (id, capture) => accepted.push({ id, status: capture.status }),
      inspect: (t, id) =>
        Promise.try(() => {
          reads.push({ at: Date.now(), id: t.id });
          return reply(t, id);
        }),
      resolveModel: () =>
        Promise.try(() => ({ capturedAt: Date.now(), model: "actual", provider: "actual" })),
    });
    q.enqueue(target("first"));
    for (let i = 0; i < 8; i += 1) {
      q.enqueue(target(String(i)));
    }
    q.enqueue(target("7"));
    q.enqueue(target("dropped"));
    q.enqueue({ ...target("terminal"), terminal: true });
    await vi.advanceTimersByTimeAsync(750 * 10);
    await q.drain();
    expect(reads.map((r) => r.id)).toEqual([
      "first",
      "terminal",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(
      reads
        .slice(1)
        .every((r, i) => r.at - (reads[i] ?? missingValue("Expected reads[i]")).at >= 750),
    ).toBe(true);
    expect(accepted.filter((r) => r.status === "not-captured")).toEqual([
      { id: "dropped", status: "not-captured" },
      { id: "0", status: "not-captured" },
    ]);
    q.dispose();
  } finally {
    vi.useRealTimers();
  }
});
