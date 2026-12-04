import { randomUUID } from "node:crypto";
import { z } from "zod";
import { boundedValue } from "../../subagents-contract.js";
import type { Capture } from "../../subagents-contract.js";

export interface CaptureTarget {
  id: string;
  kind: "subagent" | "workflow" | "step" | "host-step";
  asyncId: string;
  childId?: string;
  sessionId: string;
  sessionFile: string;
  generation: number;
  terminal?: boolean;
}
const replySchema = z.object({
  asyncId: z.string().optional(),
  childId: z.string().optional(),
  error: z.object({ code: z.string().max(80), message: z.string().max(1000) }).optional(),
  finalOutput: z.string().max(8000).optional(),
  kind: z.literal("pi-subagents.inspect-reply"),
  messages: z
    .array(
      z.object({
        isError: z.boolean().optional(),
        kind: z.enum(["text", "toolCall", "toolResult"]),
        name: z.string().min(1).max(160).optional(),
        role: z.string().max(80),
        text: z.string().max(1000),
      }),
    )
    .max(200)
    .optional(),
  requestId: z.string(),
  task: z.string().max(2000).optional(),
  truncated: z
    .object({
      finalOutput: z.boolean(),
      messages: z.number().int().nonnegative(),
      task: z.boolean(),
    })
    .optional(),
  version: z.literal(1),
});
export const normalizeCapture = function normalizeCapture(
  raw: unknown,
  target: CaptureTarget,
  requestId: string,
  now: number,
): Capture {
  if (!boundedValue(raw, 64 * 1024)) {
    return {
      capturedAt: now,
      reason: "Inspection exceeds its size or depth limit",
      status: "unavailable",
    };
  }
  const parsed = replySchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.requestId !== requestId ||
    parsed.data.asyncId !== target.asyncId ||
    parsed.data.childId !== target.childId
  ) {
    return { capturedAt: now, reason: "Malformed or unmatched inspection reply", status: "stale" };
  }
  const r = parsed.data;
  if (r.error) {
    return {
      capturedAt: now,
      reason: r.error.message.slice(0, 500),
      status: r.error.code === "stale" ? "stale" : "unavailable",
    };
  }
  const omitted = Math.max(0, (r.messages?.length ?? 0) - 20);
  return {
    capturedAt: now,
    finalOutput: r.finalOutput,
    messages: r.messages?.slice(-20),
    status: "captured",
    task: r.task,
    truncated: {
      finalOutput: r.truncated?.finalOutput ?? false,
      messages: (r.truncated?.messages ?? 0) + omitted,
      task: r.truncated?.task ?? false,
    },
  };
};
const failureStatus = function failureStatus(
  message: string,
): "timeout" | "unsupported" | "unavailable" {
  if (/timed out|in time/iu.test(message)) {
    return "timeout";
  }
  const lowerMessage = message.toLowerCase();
  if (lowerMessage.includes("unsupported") || lowerMessage.includes("capability")) {
    return "unsupported";
  }
  return "unavailable";
};

export const createCaptureQueue = function createCaptureQueue(options: {
  inspect: (target: CaptureTarget, requestId: string) => Promise<unknown>;
  resolveModel?: (target: CaptureTarget, signal: AbortSignal) => Promise<Capture["resolvedModel"]>;
  current?: (target: CaptureTarget) => boolean;
  accept: (id: string, capture: Capture, target: CaptureTarget) => void;
  now?: () => number;
  rateMs?: number;
  timeoutMs?: number;
}) {
  const now = options.now ?? Date.now;
  const queue = new Map<string, CaptureTarget>();
  let nextReadAt = 0;
  let disposed = false;
  let inFlight: Promise<void> | undefined;
  const waiting = new Set<() => void>();
  const pause = function pause(delay: number): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const finish = () => {
        clearTimeout(timer);
        waiting.delete(finish);
        resolve(undefined);
      };
      timer = setTimeout(finish, delay);
      timer.unref?.();
      waiting.add(finish);
    } catch (setupError) {
      clearTimeout(timer);
      reject(setupError);
    }
    return promise;
  };
  let activeAbort: AbortController | undefined;
  const current = (target: CaptureTarget) => !disposed && options.current?.(target) !== false;

  const modelWithinBudget = async function modelWithinBudget(
    target: CaptureTarget,
    controller: AbortController,
    budget: number,
  ): Promise<Capture["resolvedModel"]> {
    const deadline = performance.now() + budget;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const lookup = options.resolveModel?.(target, controller.signal);
      const expired = Promise.withResolvers<undefined>();
      timer = setTimeout(() => {
        controller.abort();
        expired.resolve(undefined);
      }, budget);
      timer.unref?.();
      const model = await Promise.race([lookup, expired.promise]);
      if (model && current(target) && !controller.signal.aborted && performance.now() <= deadline) {
        return model;
      }
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
    return undefined;
  };

  const start = function start() {
    const work = Promise.withResolvers<undefined>();
    inFlight = work.promise;
    const advance = async () => {
      try {
        if (disposed || queue.size === 0) {
          inFlight = undefined;
          work.resolve(undefined);
          return;
        }
        const remaining = nextReadAt - now();
        if (remaining > 0) {
          await pause(remaining);
        }
        if (disposed) {
          inFlight = undefined;
          work.resolve(undefined);
          return;
        }
        nextReadAt = now() + (options.rateMs ?? 750);
        const target = [...queue.values()].find((t) => t.terminal) ?? queue.values().next().value;
        if (!target) {
          inFlight = undefined;
          work.resolve(undefined);
          return;
        }
        queue.delete(target.id);
        if (current(target)) {
          const startedAt = performance.now();
          const controller = new AbortController();
          activeAbort = controller;
          const requestId = randomUUID();
          let timeout: ReturnType<typeof setTimeout> | undefined;
          let capture: Capture;
          try {
            const raw = await Promise.race([
              options.inspect(target, requestId),
              (() => {
                const { promise, reject } = Promise.withResolvers<never>();
                try {
                  timeout = setTimeout(
                    () => reject(new Error("Inspection timed out")),
                    options.timeoutMs ?? 5000,
                  );
                  timeout.unref?.();
                } catch (setupError) {
                  reject(setupError);
                }
                return promise;
              })(),
            ]);
            capture = normalizeCapture(raw, target, requestId, now());
            if (capture.status === "captured" && options.resolveModel && current(target)) {
              const budget = Math.min(
                250,
                (options.timeoutMs ?? 5000) - (performance.now() - startedAt),
              );
              if (budget > 0) {
                const model = await modelWithinBudget(target, controller, budget);
                if (model) {
                  capture = { ...capture, resolvedModel: model };
                }
              }
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : "Inspection unavailable";
            capture = {
              capturedAt: now(),
              reason: message.slice(0, 500),
              status: failureStatus(message),
            };
          } finally {
            clearTimeout(timeout);
            controller.abort();
            activeAbort = undefined;
          }
          if (current(target)) {
            options.accept(target.id, capture, target);
          }
        }
        void advance();
      } catch (error) {
        inFlight = undefined;
        work.reject(error);
      }
    };
    void advance();
  };
  return {
    dispose() {
      disposed = true;
      activeAbort?.abort();
      queue.clear();
      for (const finish of waiting) {
        finish();
      }
    },
    async drain() {
      await inFlight;
    },
    enqueue(target: CaptureTarget) {
      if (!current(target)) {
        return;
      }
      if (queue.size >= 8 && !queue.has(target.id)) {
        if (!target.terminal) {
          options.accept(
            target.id,
            {
              capturedAt: now(),
              reason: "Inspection queue limit reached",
              status: "not-captured",
            },
            target,
          );
          return;
        }
        const optional = [...queue.values()].find((t) => !t.terminal);
        if (!optional) {
          options.accept(
            target.id,
            {
              capturedAt: now(),
              reason: "Inspection queue limit reached",
              status: "not-captured",
            },
            target,
          );
          return;
        }
        queue.delete(optional.id);
        options.accept(
          optional.id,
          {
            capturedAt: now(),
            reason: "Terminal inspection took priority",
            status: "not-captured",
          },
          optional,
        );
      }
      queue.set(target.id, target);
      if (!inFlight) {
        start();
      }
    },
  };
};
