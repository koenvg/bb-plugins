import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeSdk, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { OutputCollector } from "./collector";
import { snapshotSchema } from "./contract";

const epoch = 100_000;
const row = makeThreadResponse({ createdAt: 90_000, id: "thr_a", updatedAt: 90_000 });
const collectors: OutputCollector[] = [];

afterEach(() => {
  for (const collector of collectors.splice(0)) {
    collector.dispose();
  }
  vi.useRealTimers();
});

const setup = function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  const fake = createFakeSdk({
    overrides: {
      threads: {
        events: { list: () => Promise.try(() => []) },
        get: () => Promise.try(() => row),
        list: () => Promise.try(() => []),
      },
    },
    pluginId: "live-output",
  });
  const collector = new OutputCollector(() => fake.sdk.threads);
  collectors.push(collector);
  return { collector, fake, start: () => collector.run(new AbortController().signal) };
};

const step = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);

describe("safe read failure diagnostics", () => {
  it.each([
    [new DOMException("private timeout body", "TimeoutError"), "timeout"],
    [new DOMException("private abort body", "AbortError"), "aborted"],
    [
      Object.assign(new Error("Bearer secret"), { cause: "transcript", code: "private" }),
      "read-error",
    ],
    ["private rejection", "read-error"],
    [null, "read-error"],
  ])(
    "classifies a rejected event read without retaining its contents, case %#",
    async (failure, category) => {
      const s = setup();
      s.fake.harness.stub("threads.events.list", () =>
        Promise.try(() => {
          throw failure;
        }),
      );
      s.collector.observe(row, 1);
      s.start();
      await step(0);
      const snapshot = s.collector.snapshot();
      expect(snapshot.failures).toBe(1);
      expect(snapshot.recentFailures).toEqual([
        { at: epoch, category, operation: "threads.events.list" },
      ]);
      expect(snapshotSchema.parse(snapshot).recentFailures).toEqual(snapshot.recentFailures);
      expect(snapshot.totalBytes).toBe(0);
      expect(snapshot.backlog).toBe(1);
    },
  );

  it("retains discovery context after recovery without changing the three-second retry", async () => {
    const s = setup();
    s.fake.harness.stub("threads.list", () =>
      Promise.try(() => {
        throw new Error("private URL token");
      }),
    );
    s.start();
    await step(0);
    expect(s.collector.snapshot()).toMatchObject({
      coverage: "degraded",
      failures: 1,
      recentFailures: [{ at: epoch, category: "read-error", operation: "threads.list" }],
    });
    s.fake.harness.stub("threads.list", () => Promise.try(() => []));
    await step(2000);
    expect(s.fake.harness.callsTo("threads.list")).toHaveLength(1);
    await step(2000);
    expect(s.collector.snapshot()).toMatchObject({
      coverage: "live",
      failures: 1,
      recentFailures: [{ at: epoch, category: "read-error", operation: "threads.list" }],
    });
  });

  it("distinguishes a missing thread identity failure from event reads", async () => {
    const s = setup();
    s.fake.harness.stub("threads.get", () =>
      Promise.try(() => {
        throw new Error("private identity");
      }),
    );
    s.collector.observe(row);
    s.start();
    await step(32_000);
    expect(s.collector.snapshot().recentFailures).toEqual([
      { at: epoch + 32_000, category: "read-error", operation: "threads.get" },
    ]);
    expect(s.collector.snapshot().failures).toBe(1);
  });

  it("classifies rejected response validation without retaining the invalid delta", async () => {
    const s = setup();
    s.fake.harness.stub("threads.events.list", () =>
      Promise.try(() => [
        {
          createdAt: epoch,
          data: { delta: "private transcript and secret" },
          seq: -1,
          threadId: row.id,
          type: "item/agentMessage/delta",
        },
      ]),
    );
    s.collector.observe(row, 1);
    s.start();
    await step(0);
    expect(s.collector.snapshot()).toMatchObject({
      deltas: 0,
      failures: 1,
      recentFailures: [
        { at: epoch, category: "invalid-response", operation: "threads.events.list" },
      ],
      totalBytes: 0,
    });
  });

  it("classifies oversized discovery and mismatched identity responses", async () => {
    const discovery = setup();
    discovery.fake.harness.stub("threads.list", () =>
      Promise.try(() => Array.from({ length: 501 }, () => ({ ...row }))),
    );
    discovery.start();
    await step(0);
    expect(discovery.collector.snapshot().recentFailures).toEqual([
      { at: epoch, category: "invalid-response", operation: "threads.list" },
    ]);
    discovery.collector.dispose();

    const identity = setup();
    identity.fake.harness.stub("threads.get", () =>
      Promise.try(() => ({
        ...row,
        id: "private unexpected id",
      })),
    );
    identity.collector.observe(row);
    identity.start();
    await step(32_000);
    expect(identity.collector.snapshot().recentFailures).toEqual([
      { at: epoch + 32_000, category: "invalid-response", operation: "threads.get" },
    ]);
  });

  it("rejects unbounded or freeform diagnostic fields at the RPC schema", () => {
    const s = setup();
    const snapshot = s.collector.snapshot();
    const failure = { at: epoch, category: "read-error", operation: "threads.list" };
    expect(snapshot.recentFailures).toEqual([]);
    for (const recentFailures of [
      Array.from({ length: 21 }, () => ({ ...failure })),
      [{ ...failure, message: "secret" }],
      [{ ...failure, category: "secret" }],
      [{ ...failure, operation: "secret" }],
      [{ ...failure, at: -1 }],
    ]) {
      expect(snapshotSchema.safeParse({ ...snapshot, recentFailures }).success).toBe(false);
    }
  });

  it("bounds history to twenty records while keeping lifetime counts and isolated snapshots", async () => {
    const s = setup();
    s.fake.harness.stub("threads.events.list", () =>
      Promise.try(() => {
        throw new Error("private body");
      }),
    );
    s.collector.observe(row, 1);
    s.start();
    await step(60_000);
    const snapshot = s.collector.snapshot();
    expect(snapshot.failures).toBe(21);
    expect(snapshot.recentFailures).toEqual(
      Array.from({ length: 20 }, (_, i) => ({
        at: epoch + (i + 1) * 3000,
        category: "read-error",
        operation: "threads.events.list",
      })),
    );
    snapshot.recentFailures[0].at = 1;
    snapshot.recentFailures.length = 0;
    expect(s.collector.snapshot().recentFailures[0].at).toBe(epoch + 3000);
    expect(s.collector.snapshot().recentFailures).toHaveLength(20);
  });

  it("does not record an in-flight rejection after deletion or disposal", async () => {
    await Array.fromAsync(["delete", "dispose"] as const, async (action) => {
      const s = setup();
      let reject!: (error: Error) => void;
      s.fake.harness.stub("threads.events.list", () => {
        const { promise, reject: fail } = Promise.withResolvers<never>();
        reject = fail;
        return promise;
      });
      s.collector.observe(row, 1);
      const done = s.start();
      await step(0);
      if (action === "delete") {
        s.collector.remove(row.id);
      } else {
        s.collector.dispose();
      }
      reject(new Error("late private failure"));
      await step(0);
      if (action === "delete") {
        expect(s.collector.snapshot().failures).toBe(0);
        expect(s.collector.snapshot().recentFailures).toEqual([]);
        s.collector.dispose();
      } else {
        expect(() => s.collector.snapshot()).toThrow("Collector disposed");
      }
      await done;
    });
  });
});
