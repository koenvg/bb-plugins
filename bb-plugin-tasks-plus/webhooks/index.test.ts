import { fail as missingValue } from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebhooks } from "./index";

const task = {
  createdAt: "2026-06-01T00:00:00.000Z",
  key: "TEST-1",
  projectId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  title: "Created",
};
const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Array.fromAsync(closes.splice(0), (close) => close());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const service = async function service(settings?: Record<string, string>) {
  const { bb, harness } = createFakePluginHost({ settings });
  closes.push(() => harness.dispose());
  const define = vi.spyOn(bb.settings, "define");
  const webhooks = await createWebhooks(bb);
  bb.onDispose(webhooks.dispose);
  return {
    bb,
    harness,
    settings: (define.mock.results[0] ?? missingValue("Expected a non-null value")).value,
    webhooks,
  };
};

const stalledFetch = function stalledFetch() {
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url, options: RequestInit) => {
      signals.push(options.signal ?? missingValue("Expected a non-null value"));
      {
        const { promise, reject } = Promise.withResolvers<Response>();
        try {
          (options.signal ?? missingValue("Expected a non-null value")).addEventListener(
            "abort",
            () => reject(new Error("private url and authorization")),
            { once: true },
          );
        } catch (setupError) {
          reject(setupError);
        }
        return promise;
      }
    }),
  );
  return signals;
};

describe("webhook owner public boundary", () => {
  it("preserves the exact JSON for both creation and test deliveries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-02T00:00:00.000Z"));
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    const { webhooks } = await service();
    const endpoint = await webhooks.create({ kind: "global" }, '{"url":"https://example.test"}');

    webhooks.taskCreated(task, "TEST");
    await webhooks.test(endpoint.id);

    expect(send.mock.calls.map(([, request]) => request?.body)).toEqual([
      '{"event":"task.created","key":"TEST-1","project":"TEST","title":"Created","createdAt":"2026-06-01T00:00:00.000Z"}',
      '{"event":"task.created","key":"WEBHOOK-0","project":"WEBHOOK","title":"Webhook test sample","createdAt":"2026-06-02T00:00:00.000Z","test":true}',
    ]);
  });

  it("never awaits settings or a stalled request in publish, bounds concurrency and pending count, and aborts without draining", async () => {
    vi.useFakeTimers();
    const signals = stalledFetch();
    const { webhooks, harness, settings } = await service();
    const endpoint = await webhooks.create(
      { kind: "global" },
      JSON.stringify({ url: "https://example.test/private" }),
    );
    const reads = vi
      .spyOn(settings, "get")
      .mockRejectedValue(new Error("no settings reads during publish"));
    for (let i = 0; i < 129; i += 1) {
      webhooks.taskCreated(task, "TEST");
    }
    expect(signals.length).toBe(4);
    expect(reads.mock.calls.length).toBe(0);
    expect(harness.logEntries.map((r) => r.message)).toEqual([
      `Webhook ${endpoint.id} attempts=0 code=queue_full`,
    ]);
    const outcome = webhooks.test(endpoint.id);
    await expect(outcome).resolves.toEqual({
      endpoint,
      outcome: { attempts: 0, code: "queue_full" },
    });
    webhooks.dispose();
    expect(signals.map((s) => s.aborted)).toEqual([true, true, true, true]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signals.length).toBe(4);
    await expect(webhooks.test(endpoint.id)).resolves.toEqual({
      endpoint,
      outcome: { attempts: 0, code: "disposed" },
    });
  });

  it("times out stalled requests with bounded retry attempts", async () => {
    vi.useFakeTimers();
    const signals = stalledFetch();
    const { webhooks, harness } = await service();
    const endpoint = await webhooks.create(
      { kind: "global" },
      JSON.stringify({ authorization: "Bearer hidden", url: "https://example.test/private" }),
    );
    const outcome = webhooks.test(endpoint.id);
    await vi.advanceTimersByTimeAsync(6400);
    await expect(outcome).resolves.toEqual({ endpoint, outcome: { attempts: 3, code: "timeout" } });
    expect(signals.map((s) => s.aborted)).toEqual([true, true, true]);
    expect(harness.logEntries.map((r) => r.message)).toEqual([
      `Webhook ${endpoint.id} attempts=3 code=timeout`,
    ]);
  });

  it("bounds queue bytes and total residence even while all workers stall", async () => {
    vi.useFakeTimers();
    const signals = stalledFetch();
    const { webhooks, harness } = await service();
    const endpoint = await webhooks.create(
      { kind: "global" },
      JSON.stringify({ url: "https://example.test/private" }),
    );
    for (let i = 0; i < 128; i += 1) {
      webhooks.taskCreated({ ...task, title: "x".repeat(16_000) }, "TEST");
    }
    expect(signals.length).toBe(4);
    expect(
      harness.logEntries.some(
        (r) => r.message === `Webhook ${endpoint.id} attempts=0 code=queue_full`,
      ),
    ).toBe(true);
    const pending = webhooks.test(endpoint.id);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(pending).resolves.toEqual({ endpoint, outcome: { attempts: 1, code: "expired" } });
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(
      harness.logEntries.some(
        (r) => r.message === `Webhook ${endpoint.id} attempts=1 code=expired`,
      ),
    ).toBe(true);
  });

  it("settles queued and active tests immediately on disposal and rejects later mutations safely", async () => {
    vi.useFakeTimers();
    const signals = stalledFetch();
    const { webhooks } = await service();
    const endpoint = await webhooks.create(
      { kind: "global" },
      JSON.stringify({ url: "https://example.test/private" }),
    );
    const pending = Array.from({ length: 6 }, () => webhooks.test(endpoint.id));
    webhooks.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(await Promise.all(pending)).toEqual(
      Array.from({ length: 6 }, (_, i) => ({
        endpoint,
        outcome: { attempts: i < 4 ? 1 : 0, code: "disposed" },
      })),
    );
    expect(signals.map((s) => s.aborted)).toEqual([true, true, true, true]);
    await expect(webhooks.create({ kind: "global" }, "private")).rejects.toThrow(
      "Webhook service disposed",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects endpoint count overflow and unsafe persisted documents", async () => {
    const { webhooks } = await service();
    await Array.fromAsync(
      Array.from({ length: 32 }, (_, index) => index),
      async () => {
        await webhooks.create({ kind: "global" }, '{"url":"https://example.test"}');
      },
    );
    await expect(
      webhooks.create({ kind: "global" }, '{"url":"https://example.test"}'),
    ).rejects.toThrow("Webhook configuration limit exceeded");
    await expect(webhooks.list()).resolves.toHaveLength(32);
  });

  it.each([
    { endpoints: [], version: 2 },
    {
      endpoints: [{ id: "private", scope: { kind: "global" }, url: "https://example.test" }],
      version: 1,
    },
    {
      endpoints: [
        {
          id: `wh_${"a".repeat(32)}`,
          scope: { kind: "tracker", projectId: "private" },
          url: "https://example.test",
        },
      ],
      version: 1,
    },
    {
      endpoints: [
        {
          id: `wh_${"a".repeat(32)}`,
          scope: { kind: "global" },
          url: "https://private@example.test",
        },
      ],
      version: 1,
    },
    {
      endpoints: Array.from({ length: 2 }, () => ({
        id: `wh_${"a".repeat(32)}`,
        scope: { kind: "global" },
        url: "https://example.test",
      })),
      version: 1,
    },
  ])("fails closed on invalid stored shape", async (document) => {
    const { webhooks, harness } = await service({ taskWebhooks: JSON.stringify(document) });
    await expect(webhooks.list()).rejects.toThrow("Invalid stored webhook configuration");
    webhooks.taskCreated(task, "TEST");
    expect(harness.logEntries.map((r) => r.message)).toEqual([
      "Invalid stored webhook configuration",
    ]);
  });

  it("keeps snapshots and mutation recovery safe when settings storage fails", async () => {
    const { webhooks, settings } = await service();
    const first = await webhooks.create({ kind: "global" }, '{"url":"https://example.test"}');
    const write = vi
      .spyOn(settings, "experimental_set")
      .mockRejectedValueOnce(new Error("private settings error"));
    await expect(webhooks.delete(first.id)).rejects.toThrow("Webhook configuration unavailable");
    vi.stubGlobal("fetch", () => Promise.try(() => new Response(null, { status: 204 })));
    await expect(webhooks.test(first.id)).resolves.toEqual({
      endpoint: first,
      outcome: { attempts: 1, code: "delivered", status: 204 },
    });
    write.mockRestore();
    expect(await webhooks.delete(first.id)).toEqual(first);
    await expect(webhooks.list()).resolves.toEqual([]);
  });

  it("rejects the aggregate secret-document size limit before persistence", async () => {
    const { webhooks } = await service();
    const json = JSON.stringify({
      authorization: "x".repeat(4000),
      url: "https://example.test/" + "x".repeat(1800),
    });
    await Array.fromAsync(
      Array.from({ length: 11 }, (_, index) => index),
      async () => {
        await webhooks.create({ kind: "global" }, json);
      },
    );
    await expect(webhooks.create({ kind: "global" }, json)).rejects.toThrow(
      "Webhook configuration limit exceeded",
    );
    await expect(webhooks.list()).resolves.toHaveLength(11);
  });
});
