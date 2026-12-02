import { boundedValue } from "../../subagents-contract.js";
import type { CaptureTarget } from "./capture.js";

export const INSPECTION_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";
const contextMatches = function contextMatches(raw: unknown, target: CaptureTarget) {
  if (!boundedValue(raw, 16 * 1024)) {
    return false;
  }
  const c = raw as {
    sessionId?: unknown;
    sessionFile?: unknown;
    guard?: unknown;
    command?: unknown;
  };
  return (
    c?.sessionId === target.sessionId &&
    c.sessionFile === target.sessionFile &&
    c.guard === true &&
    c.command === true
  );
};

export const createInspectionChannel = function createInspectionChannel(options: {
  context: () => Promise<unknown>;
  command: (message: string) => Promise<unknown>;
  current: () => boolean;
  epoch?: () => unknown;
}) {
  let closed = false;
  let active = false;
  let pending:
    | { requestId: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
    | undefined;
  return {
    dispose() {
      closed = true;
      pending?.reject(new Error("Inspection session disposed"));
      pending = undefined;
    },
    async inspect(target: CaptureTarget, requestId: string): Promise<unknown> {
      const epoch = options.epoch?.();
      const current = () => options.current() && options.epoch?.() === epoch;
      if (closed || active || !current()) {
        throw new Error("Inspection session unavailable");
      }
      active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (
          !/^[A-Za-z0-9_-]{1,64}$/u.test(requestId) ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/u.test(target.asyncId) ||
          (target.childId !== undefined &&
            !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/u.test(target.childId))
        ) {
          throw new Error("Invalid inspection identity");
        }
        if (!contextMatches(await options.context(), target)) {
          throw new Error("Inspection command capability unavailable or foreign session");
        }
        if (closed || !current()) {
          throw new Error("Inspection session replaced");
        }
        const reply = (() => {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          try {
            pending = { reject, requestId, resolve };
            timer = setTimeout(() => reject(new Error("Inspection widget timed out")), 2500);
            timer.unref?.();
          } catch (setupError) {
            reject(setupError);
          }
          return promise;
        })();
        void reply.catch(() => undefined);
        const response = await options.command(
          `/subagents-inspect-rpc ${requestId} ${target.asyncId}${target.childId ? ` ${target.childId}` : ""} --lines 20`,
        );
        if ((response as { disposition?: unknown })?.disposition !== "handled") {
          throw new Error("Inspection command was not confirmed handled");
        }
        const value = await reply;
        if (closed || !current() || !contextMatches(await options.context(), target)) {
          throw new Error("Inspection session replaced during capture");
        }
        if (closed || !current()) {
          throw new Error("Inspection session replaced during capture");
        }
        return value;
      } finally {
        clearTimeout(timer);
        pending = undefined;
        active = false;
      }
    },
    widget(request: Record<string, unknown>): boolean {
      if (request.method !== "setWidget" || request.widgetKey !== "subagent-inspect") {
        return false;
      }
      if (!pending || closed) {
        return true;
      }
      const lines = request.widgetLines;
      if (
        !Array.isArray(lines) ||
        lines.length !== 1 ||
        typeof lines[0] !== "string" ||
        !lines[0].startsWith(INSPECTION_PREFIX) ||
        Buffer.byteLength(lines[0], "utf-8") > 64 * 1024 + INSPECTION_PREFIX.length
      ) {
        return true;
      }
      try {
        const value = JSON.parse(lines[0].slice(INSPECTION_PREFIX.length));
        if (value?.requestId === pending.requestId) {
          pending.resolve(value);
        }
      } catch {
        /* Invalid data cannot supply capture evidence. */
      }
      return true;
    },
  };
};
