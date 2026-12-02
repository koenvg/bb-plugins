import type {
  DeltaBackgroundTaskShape,
  ThreadDelta,
} from "@get-bb/plugin-sdk-runtime/provider-bridge";
import { isDeepStrictEqual } from "node:util";
import { parseStatusReceipt, SNAPSHOT_PREFIX, boundedJson } from "./protocol.js";
import type { RunNode } from "./protocol.js";
import { reconcileRunTrees } from "./run-reconciliation.js";
import type { RetainedRun } from "./run-reconciliation.js";
import { createCaptureQueue } from "./capture.js";
import type { CaptureTarget } from "./capture.js";
import type { createViewStore } from "./view-store.js";
import type { Capture } from "../../subagents-contract.js";
import { describeObservedActivity } from "../../observed-activity.js";

export interface ObservationOptions {
  sessionFile: string;
  generation: number;
  reconcile: () => Promise<unknown>;
  emit: (deltas: readonly ThreadDelta[]) => void;
  canAttachNativeItem?: () => boolean;
  view?: ReturnType<typeof createViewStore>;
  inspect?: (target: CaptureTarget, requestId: string) => Promise<unknown>;
  resolveModel?: (target: CaptureTarget, signal: AbortSignal) => Promise<Capture["resolvedModel"]>;
  current?: (target: CaptureTarget) => boolean;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}
export type DisposalReason = "exit" | "release" | "replacement";
interface NativeRun extends RetainedRun {
  settled: boolean;
  opened: boolean;
  shape: DeltaBackgroundTaskShape;
}
const MAX_RUNS = 64;
const READ_INTERVAL_MS = 5000;
const schedule = function schedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};
const outcome = function outcome(
  node: RunNode,
): Required<Pick<DeltaBackgroundTaskShape, "status" | "taskStatus">> {
  if (node.state === "complete") {
    return { status: "completed", taskStatus: "completed" };
  }
  if (node.state === "failed" || node.state === "rejected") {
    return { status: "failed", taskStatus: "failed" };
  }
  return { status: "interrupted", taskStatus: node.state === "paused" ? "paused" : "stopped" };
};

const readForegroundResult = function readForegroundResult(result: unknown) {
  const details = (
    result as {
      details?: {
        asyncId?: unknown;
        background?: unknown;
        mode?: unknown;
        runId?: unknown;
        results?: unknown;
      };
    }
  )?.details;
  if (
    !details ||
    details.mode === "management" ||
    details.background === true ||
    details.asyncId !== undefined ||
    typeof details.runId !== "string" ||
    !/^[A-Za-z0-9_.:/-]{1,160}$/u.test(details.runId) ||
    !Array.isArray(details.results) ||
    details.results.length > 64
  ) {
    return;
  }
  const rows: { runId: string; index: number; agent: string }[] = [];
  const indices = new Set<number>();
  for (const row of details.results) {
    if (
      !row ||
      typeof row !== "object" ||
      !Number.isSafeInteger(row.index) ||
      row.index < 0 ||
      typeof row.agent !== "string" ||
      row.agent.length > 160 ||
      indices.has(row.index)
    ) {
      return;
    }
    indices.add(row.index);
    rows.push({ agent: row.agent, index: row.index, runId: details.runId });
  }
  return { details, rows, runId: details.runId };
};

export const createSubagentObservation = function createSubagentObservation(
  options: ObservationOptions,
) {
  const now = options.now ?? Date.now;
  const later = options.schedule ?? schedule;
  const runs = new Map<string, NativeRun>();
  const { view } = options;
  let disposed = false;
  const captures =
    view && options.inspect
      ? createCaptureQueue({
          accept: (_id, capture, target) => {
            if (!disposed) {
              view.captureIfCurrent(target, capture);
            }
          },
          current: options.current,
          inspect: options.inspect,
          now,
          resolveModel: options.resolveModel,
        })
      : undefined;
  const pendingForeground = new Map<string, { details: unknown; final: boolean }>();
  const recaptureRuns = new Set<string>();
  let sessionId: string | undefined;
  const owner = () => ({
    generation: options.generation,
    sessionFile: options.sessionFile,
    sessionId: sessionId ?? "unbound",
  });
  let availability: "unavailable" | "available" = "unavailable";
  let reason = "No compatible package status received";
  let pending: Promise<void> | undefined;
  let cancelRead: (() => void) | undefined;
  let hintedDuringRead = false;
  let scheduledHint = false;
  let generatedAt = -1;
  // Foreground details are bounded in-memory facts, not native background work.
  const foreground = new Map<string, { runId: string; index: number; agent: string }>();
  const key = function key(id: string) {
    return { providerItemId: `pi-subagent-${options.generation}-${id}` };
  };
  const hasLiveWork = function hasLiveWork() {
    return [...runs.values()].some((run) => !run.settled);
  };
  const armRead = function armRead(refresh: () => Promise<void>) {
    cancelRead?.();
    cancelRead = undefined;
    scheduledHint = false;
    if (!disposed && (hasLiveWork() || hintedDuringRead)) {
      const delay = hintedDuringRead ? 250 : READ_INTERVAL_MS;
      hintedDuringRead = false;
      cancelRead = later(() => {
        cancelRead = undefined;
        void refresh();
      }, delay);
    }
  };
  const shape = function shape(node: RunNode, active: boolean): DeltaBackgroundTaskShape {
    const elapsed =
      node.startedAt === undefined
        ? "elapsed unavailable"
        : `${Math.max(0, Math.floor(((active ? now() : (node.endedAt ?? node.updatedAt ?? now())) - node.startedAt) / 1000))}s`;
    const activity =
      describeObservedActivity({
        activityState: node.activity?.state,
        currentTool: node.activity?.currentTool,
      }) ?? "activity unavailable";
    let attentionCount = 0;
    const descendants = [...(node.children ?? [])];
    for (const child of descendants) {
      if (
        (child.state === "running" || child.state === "queued") &&
        child.activity?.state === "needs_attention"
      ) {
        attentionCount += 1;
      }
      descendants.push(...(child.children ?? []));
    }
    const descendantActivity = attentionCount
      ? `; Live descendants last observed needing attention: ${attentionCount}`
      : "";
    return {
      description: `${node.label} [${node.id}]`,
      familyId: "pi-subagents",
      skipTranscript: false,
      summary: `${node.state}; ${elapsed}; ${activity}${descendantActivity}; result not captured`,
      taskType: "local_subagent",
      type: "backgroundTask",
      ...(active
        ? {
            status: "pending" as const,
            taskStatus: node.state === "queued" ? ("pending" as const) : ("running" as const),
          }
        : outcome(node)),
    };
  };
  const applyRunFacts = function applyRunFacts(facts: ReturnType<typeof reconcileRunTrees>) {
    for (const fact of facts) {
      const { id, node, active, covered } = fact;
      const previous = runs.get(id);
      if (previous?.settled) {
        continue;
      }
      if (!previous && runs.size >= MAX_RUNS) {
        availability = "unavailable";
        reason = "Run limit reached";
        continue;
      }
      // Never create native activity for terminal history alone.
      if (!previous && !fact.live) {
        continue;
      }
      const next = shape(node, active);
      const alreadyOpened = previous?.opened === true;
      const opened = alreadyOpened || (active && options.canAttachNativeItem?.() === true);
      if (opened && !alreadyOpened) {
        options.emit([{ attach: "currentOrLast", item: next, key: key(id), kind: "item.open" }]);
      } else if (opened && !isDeepStrictEqual(previous?.shape, next)) {
        options.emit([
          active
            ? { flush: true, key: key(id), kind: "item.progress", snapshot: next }
            : { item: next, key: key(id), kind: "item.close", status: outcome(node).status },
        ]);
      }
      runs.set(id, { covered, node, opened, settled: !active, shape: next });
      if (active && !opened) {
        availability = "unavailable";
        reason =
          "Native accounting requires an observed parent turn at an idle boundary in this bridge generation";
      }
    }
  };

  const refresh = async function refresh(): Promise<void> {
    if (disposed) {
      return;
    }
    let viewCommitted = false;
    if (pending) {
      return pending;
    }
    const read = (async () => {
      try {
        const raw = await options.reconcile();
        if (disposed) {
          return;
        }
        const receipt = parseStatusReceipt(raw, options.sessionFile, sessionId);
        if (!receipt) {
          availability = "unavailable";
          reason = "Malformed, foreign, or unsupported package status";
          return;
        }
        const snap = receipt.status.asyncSnapshot;
        if (snap.generatedAt < generatedAt) {
          return;
        }
        ({ sessionId } = receipt);
        ({ generatedAt } = snap);
        availability = "available";
        reason = "";
        const facts = reconcileRunTrees(runs, snap);
        const settledRoots = new Set(
          facts.filter((f) => !f.active && runs.get(f.id)?.settled === false).map((f) => f.id),
        );
        applyRunFacts(facts);
        // Detail/capture cannot prevent lifecycle accounting from receiving this receipt.
        try {
          const targets =
            view?.background(
              owner(),
              facts.map((f) => {
                const run = runs.get(f.id);
                return run?.settled ? run.node : f.node;
              }),
              facts.some((f) => !f.covered) ||
                snap.omitted.runs > 0 ||
                snap.omitted.children > 0 ||
                snap.omitted.byteLimitExceeded,
              {
                availability,
                foreground: [...pendingForeground.values()],
                reason,
                recaptureRuns,
                settledRoots,
              },
            ) ?? [];
          viewCommitted = true;
          for (const target of targets) {
            captures?.enqueue(target);
            recaptureRuns.delete(target.asyncId);
          }
        } catch {
          /* A failed view must not suppress native accounting. */
        }
        pendingForeground.clear();
      } catch {
        if (!disposed) {
          availability = "unavailable";
          reason = "Package status read failed or timed out";
        }
      }
    })();
    pending = read;
    try {
      await read;
    } finally {
      if (pending === read) {
        pending = undefined;
      }
      armRead(refresh);
    }
    if (!disposed && !viewCommitted && availability !== "available") {
      try {
        view?.availability(availability, reason, owner());
      } catch {
        /* Keep observation alive when detail publication fails. */
      }
    }
  };
  const hint = function hint(readyRunId?: string) {
    // Coalesce repeated hints. The bounded read timer is not a foreground keepalive.
    if (disposed) {
      return;
    }
    if (readyRunId && recaptureRuns.size < 64) {
      recaptureRuns.add(readyRunId);
    }
    if (pending) {
      hintedDuringRead = true;
      return;
    }
    if (scheduledHint) {
      return;
    }
    cancelRead?.();
    scheduledHint = true;
    cancelRead = later(() => {
      cancelRead = undefined;
      scheduledHint = false;
      void refresh();
    }, 250);
  };
  return {
    dispose(disposalReason: DisposalReason) {
      if (disposed) {
        return;
      }
      disposed = true;
      captures?.dispose();
      recaptureRuns.clear();
      pendingForeground.clear();
      cancelRead?.();
      cancelRead = undefined;
      for (const [id, run] of runs) {
        if (run.settled || !run.opened) {
          continue;
        }
        const terminal: DeltaBackgroundTaskShape = {
          ...run.shape,
          status: "interrupted",
          summary: `Execution outcome unknown after ${disposalReason}; result not captured`,
          taskStatus: "stopped",
        };
        options.emit([{ item: terminal, key: key(id), kind: "item.close", status: "interrupted" }]);
        run.shape = terminal;
        run.settled = true;
      }
      availability = "unavailable";
      reason = `Session ${disposalReason}; execution outcome unknown`;
      try {
        view?.dispose(owner(), disposalReason);
      } catch {
        /* Detail publication does not own native lifecycle. */
      }
    },
    hint,
    refresh,
    state() {
      return {
        availability,
        foreground: [...foreground.values()],
        inspection: "not-captured" as const,
        reason,
      };
    },
    tool(event: Record<string, unknown>) {
      if (
        disposed ||
        event.toolName !== "subagent" ||
        !["tool_execution_update", "tool_execution_end"].includes(String(event.type))
      ) {
        return;
      }
      const result = event.type === "tool_execution_update" ? event.partialResult : event.result;
      if (!boundedJson(result, 128 * 1024)) {
        view?.availability("unavailable", "Foreground detail exceeds the payload limit", owner());
        return;
      }
      const parsed = readForegroundResult(result);
      if (!parsed) {
        return;
      }
      const { details, rows, runId } = parsed;
      for (const row of rows) {
        if (foreground.size < 64 || foreground.has(`${row.runId}:${row.index}`)) {
          foreground.set(`${row.runId}:${row.index}`, row);
        }
      }
      if (sessionId) {
        view?.foreground(owner(), details, event.type === "tool_execution_end", {
          availability,
          reason,
        });
      } else if (pendingForeground.size < 8 || pendingForeground.has(runId)) {
        pendingForeground.set(runId, {
          details,
          final: event.type === "tool_execution_end",
        });
      }
      hint();
    },
    widget(request: Record<string, unknown>): boolean {
      if (request.method !== "setWidget" || request.widgetKey !== "subagent-async") {
        return false;
      }
      const lines = request.widgetLines;
      if (
        Array.isArray(lines) &&
        lines.length === 1 &&
        typeof lines[0] === "string" &&
        lines[0].startsWith(SNAPSHOT_PREFIX) &&
        Buffer.byteLength(lines[0], "utf-8") <= 33_000
      ) {
        hint();
      }
      return true;
    },
  };
};
export type SubagentObservation = ReturnType<typeof createSubagentObservation>;
