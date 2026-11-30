import { expect, it, vi } from "vitest";
import { createInspectionChannel, INSPECTION_PREFIX } from "./inspection-channel.js";

const target = {
  asyncId: "owned-run",
  generation: 1,
  id: "row",
  kind: "subagent" as const,
  sessionFile: "/owned/session",
  sessionId: "pi",
};
const context = { command: true, guard: true, sessionFile: "/owned/session", sessionId: "pi" };
it("checks capability and session before command dispatch without a prompt fallback", async () => {
  const command = vi.fn(() => Promise.resolve({ disposition: "handled" }));
  const q = createInspectionChannel({
    command,
    context: () => Promise.try(() => ({ ...context, command: false })),
    current: () => true,
  });
  await expect(q.inspect(target, "req")).rejects.toThrow("capability");
  expect(command).not.toHaveBeenCalled();
});
it("requires handled acknowledgement and a correlated widget in the same session", async () => {
  const q = createInspectionChannel({
    command: () =>
      Promise.try(() => {
        q.widget({
          method: "setWidget",
          widgetKey: "subagent-inspect",
          widgetLines: [
            INSPECTION_PREFIX + JSON.stringify({ asyncId: "owned-run", requestId: "req" }),
          ],
        });
        q.widget({ method: "setWidget", widgetKey: "subagent-inspect" });
        return { disposition: "handled" };
      }),
    context: () => Promise.try(() => context),
    current: () => true,
  });
  await expect(q.inspect(target, "req")).resolves.toMatchObject({ requestId: "req" });
  expect(q.widget({ method: "confirm" })).toBe(false);
  q.dispose();
  await expect(q.inspect(target, "req2")).rejects.toThrow("unavailable");
});
it("ignores foreign request IDs, rejects started prompts and invalidates replacement replies", async () => {
  let current = context;
  const q = createInspectionChannel({
    command: () =>
      Promise.try(() => {
        q.widget({
          method: "setWidget",
          widgetKey: "subagent-inspect",
          widgetLines: [INSPECTION_PREFIX + JSON.stringify({ requestId: "foreign" })],
        });
        q.widget({
          method: "setWidget",
          widgetKey: "subagent-inspect",
          widgetLines: [
            INSPECTION_PREFIX + JSON.stringify({ asyncId: "owned-run", requestId: "req" }),
          ],
        });
        current = { ...context, sessionId: "replacement" };
        return { disposition: "handled" };
      }),
    context: () => Promise.try(() => current),
    current: () => true,
  });
  await expect(q.inspect(target, "req")).rejects.toThrow("replaced");
  const wrong = createInspectionChannel({
    command: () => Promise.resolve({ disposition: "started" }),
    context: () => Promise.try(() => context),
    current: () => true,
  });
  await expect(wrong.inspect(target, "r")).rejects.toThrow("not confirmed handled");
  wrong.dispose();
});
it("bounds timeout and concurrent preflights, and cancels an awaiting widget on disposal", async () => {
  vi.useFakeTimers();
  try {
    const q = createInspectionChannel({
      command: () => Promise.resolve({ disposition: "handled" }),
      context: () => Promise.try(() => context),
      current: () => true,
    });
    const first = q.inspect(target, "r");
    const rejected = expect(first).rejects.toThrow("timed out");
    await expect(q.inspect(target, "other")).rejects.toThrow("unavailable");
    await vi.advanceTimersByTimeAsync(2501);
    await rejected;
    q.dispose();
    const next = createInspectionChannel({
      command: () => Promise.resolve({ disposition: "handled" }),
      context: () => Promise.try(() => context),
      current: () => true,
    });
    const p = next.inspect(target, "x");
    const canceled = expect(p).rejects.toThrow("disposed");
    await Promise.resolve();
    await Promise.resolve();
    next.dispose();
    await canceled;
  } finally {
    vi.useRealTimers();
  }
});

it("does not dispatch a private command after a child epoch changes during context lookup", async () => {
  let epoch = {};
  const command = vi.fn();
  const channel = createInspectionChannel({
    command,
    context: () =>
      Promise.try(() => {
        epoch = {};
        return context;
      }),
    current: () => true,
    epoch: () => epoch,
  });
  await expect(channel.inspect(target, "req")).rejects.toThrow("replaced");
  expect(command).not.toHaveBeenCalled();
  channel.dispose();
});
