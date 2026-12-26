import { PiRpcTimeoutError } from "./rpc-child-timeout.js";

export interface SettlementReport {
  runId: number;
  leafId: string | null;
  event: Record<string, unknown>;
}

interface StartReport {
  runId: number;
  previousSettlement: SettlementReport | null;
}

const parseSettlementReport = function parseSettlementReport(
  value: unknown,
): SettlementReport | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("runId" in value) ||
    typeof value.runId !== "number" ||
    !Number.isSafeInteger(value.runId) ||
    value.runId < 1 ||
    !("leafId" in value) ||
    (value.leafId !== null && typeof value.leafId !== "string") ||
    !("event" in value) ||
    !value.event ||
    typeof value.event !== "object" ||
    Array.isArray(value.event) ||
    "error" in value
  ) {
    return null;
  }
  return {
    event: { ...value.event },
    leafId: value.leafId,
    runId: value.runId,
  };
};

const CHANNEL_REQUEST_TIMEOUT_MS = 30_000;
const AGENT_REPORT_TIMEOUT_MS = 5000;

interface ChannelReply {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const createDeferred = function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  void promise.catch(() => null);
  return { promise, reject, resolve: () => resolve(undefined) };
};

const createReportWaiter = <Report>() => {
  let pending: ((report: Report | null) => void) | null = null;
  return {
    deliver(report: Report | null): boolean {
      if (!pending) {
        return false;
      }
      pending(report);
      return true;
    },
    wait(): Promise<Report | null> {
      const { promise, resolve, reject } = Promise.withResolvers<Report | null>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settle = (report: Report | null) => {
          if (pending === settle) {
            pending = null;
          }
          clearTimeout(timer);
          resolve(report);
        };
        timer = setTimeout(() => settle(null), AGENT_REPORT_TIMEOUT_MS);
        timer.unref?.();
        pending = settle;
      } catch (setupError) {
        clearTimeout(timer);
        reject(setupError);
      }
      return promise;
    },
  };
};

/** One extension channel per child generation. Disposal settles all owned waits. */
export class PiSessionChannel {
  private readonly replies = new Map<string, ChannelReply>();
  private nextRequestId = 0;
  private readonly leafReports: (string | null)[] = [];
  private readonly leafWaiter = createReportWaiter<string>();
  private readonly ready = createDeferred();
  private disposedError: Error | null = null;
  private speedControl = false;
  supportsSettlement = false;
  private readonly agentSettledLeafReports: (SettlementReport | null)[] = [];
  private readonly agentSettledLeafWaiter = createReportWaiter<SettlementReport>();
  private readonly agentStartReports: (StartReport | null)[] = [];
  private readonly agentStartWaiter = createReportWaiter<StartReport>();

  get supportsSpeed(): boolean {
    return this.speedControl;
  }

  private readonly send: (message: Record<string, unknown>) => void;
  constructor(send: (message: Record<string, unknown>) => void) {
    this.send = send;
  }

  handle(message: Record<string, unknown>): void {
    if (this.disposedError) {
      return;
    }
    if (message.kind === "agent-start") {
      if (!this.supportsSettlement) {
        return;
      }
      const previousSettlement = parseSettlementReport(message.previousSettlement);
      const report =
        typeof message.runId === "number" &&
        Number.isSafeInteger(message.runId) &&
        message.runId > 0 &&
        (message.previousSettlement === null ||
          (previousSettlement && previousSettlement.runId < message.runId))
          ? { previousSettlement, runId: message.runId }
          : null;
      if (!this.agentStartWaiter.deliver(report)) {
        this.agentStartReports.push(report);
      }
      return;
    }
    if (message.kind === "agent-settled-leaf") {
      const report = parseSettlementReport(message);
      if (!this.agentSettledLeafWaiter.deliver(report)) {
        this.agentSettledLeafReports.push(report);
      }
      return;
    }
    if (message.kind === "ready") {
      this.speedControl = message.speedControl === true;
      this.supportsSettlement = message.agentSettled === true;
      this.ready.resolve();
    } else if (message.kind === "agent-end-leaf") {
      const leafId = typeof message.leafId === "string" ? message.leafId : null;
      if (!this.leafWaiter.deliver(leafId)) {
        this.leafReports.push(leafId);
      }
    } else if (message.kind === "reply") {
      const id = String(message.id);
      const reply = this.replies.get(id);
      if (!reply) {
        return;
      }
      this.replies.delete(id);
      if (typeof message.error === "string") {
        reply.reject(new Error(message.error));
      } else {
        reply.resolve(message.result);
      }
    }
  }

  awaitReady(timeoutMs: number): Promise<void> {
    if (this.disposedError) {
      return Promise.reject(this.disposedError);
    }
    {
      const { promise: promise_, resolve, reject } = Promise.withResolvers<undefined>();
      try {
        const timer = setTimeout(() => {
          reject(new PiRpcTimeoutError("pi extension did not report ready in time"));
        }, timeoutMs);
        timer.unref?.();
        void (async () => {
          try {
            await this.ready.promise;
          } catch (error) {
            clearTimeout(timer);
            reject(error);
            return;
          }
          clearTimeout(timer);
          resolve(undefined);
        })();
      } catch (setupError) {
        reject(setupError);
      }
      return promise_;
    }
  }

  request(
    request: Record<string, unknown>,
    timeoutMs = CHANNEL_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.disposedError) {
      return Promise.reject(this.disposedError);
    }
    this.nextRequestId += 1;
    const id = `cr-${this.nextRequestId}`;
    {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      try {
        const timer = setTimeout(() => {
          this.replies.delete(id);
          reject(new PiRpcTimeoutError(`pi extension did not answer ${String(request.method)}`));
        }, timeoutMs);
        timer.unref?.();
        const reply: ChannelReply = {
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
          resolve: (result) => {
            clearTimeout(timer);
            resolve(result);
          },
        };
        this.replies.set(id, reply);
        try {
          this.send({ id, kind: "request", ...request });
        } catch (error) {
          this.replies.delete(id);
          reply.reject(error instanceof Error ? error : new Error(String(error)));
        }
      } catch (setupError) {
        reject(setupError);
      }
      return promise;
    }
  }

  // Event delivery is serialized by PiRpcSession, so there is at most one leaf waiter.
  takeAgentEndLeaf(): Promise<string | null> {
    const queued = this.leafReports.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (this.disposedError) {
      return Promise.resolve(null);
    }
    return this.leafWaiter.wait();
  }

  takeAgentStart(): Promise<StartReport | null> {
    if (this.disposedError) {
      return Promise.resolve(null);
    }
    const queued = this.agentStartReports.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return this.agentStartWaiter.wait();
  }

  takeAgentSettledLeaf(): Promise<SettlementReport | null> {
    if (this.disposedError) {
      return Promise.resolve(null);
    }
    const queued = this.agentSettledLeafReports.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return this.agentSettledLeafWaiter.wait();
  }

  dispose(error: Error): void {
    if (this.disposedError) {
      return;
    }
    this.disposedError = error;
    this.ready.reject(error);
    for (const reply of this.replies.values()) {
      reply.reject(error);
    }
    this.replies.clear();
    this.leafWaiter.deliver(null);
    this.agentStartWaiter.deliver(null);
    this.agentSettledLeafWaiter.deliver(null);
  }
}
