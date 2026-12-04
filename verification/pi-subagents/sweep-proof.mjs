import { createHash } from "node:crypto";
import { assessSweepWitness } from "./sweep-witness.mjs";

const no = (reason) => ({ proved: false, reason });

const pendingNativeItem = function pendingNativeItem(events, scope, releasedAt) {
  const item = events.findLast(
    (e) =>
      [
        "item/started",
        "item/backgroundTask/progress",
        "item/backgroundTask/completed",
        "item/completed",
      ].includes(e.type) &&
      e.data?.item?.id === scope.itemId &&
      e.data.providerThreadId === scope.providerSessionId,
  );
  const view = events.findLast(
    (e) =>
      e.type === "thread/extensionState/updated" &&
      e.data?.kind === "pi-subagents-provider/pi-subagents-view" &&
      e.data.providerThreadId === scope.providerSessionId,
  );
  const roots = view?.data.payload?.rows?.filter(
    (r) =>
      !r.parentId &&
      r.runId === scope.runId &&
      r.sessionId === scope.sessionId &&
      r.generation === scope.generation &&
      r.source === "background" &&
      ["subagent", "workflow"].includes(r.kind) &&
      ["queued", "running"].includes(r.state),
  );
  return Boolean(
    item?.createdAt >= releasedAt &&
    item.data.item.status === "pending" &&
    item.data.item.familyId === "pi-subagents" &&
    item.data.item.taskType === "local_subagent" &&
    view?.data.payload.availability === "available" &&
    roots?.length === 1,
  );
};

const completeCoverage = function completeCoverage(snapshot, events, processes, scope) {
  return !(
    snapshot?.coverageComplete !== true ||
    !Array.isArray(events) ||
    !events.length ||
    events.length > 10_000 ||
    !Array.isArray(processes) ||
    processes.length > 32 ||
    !events.every(
      (e, i) =>
        e.seq === i + 1 && e.threadId === scope.targetThreadId && Number.isFinite(e.createdAt),
    ) ||
    new Set(processes.map((p) => p.pid)).size !== processes.length
  );
};

/** Derive proof from raw public events and correlated process rows. These are
 * trusted coordinator inputs, not authenticated by this data-only function. */
export const proveSweepTarget = function proveSweepTarget(scope, receipt, snapshot) {
  if (
    typeof receipt?.raw !== "string" ||
    Buffer.byteLength(receipt.raw) > 32_768 ||
    createHash("sha256").update(receipt.raw).digest("hex") !== receipt.source?.sha256
  ) {
    return no("Original log bytes missing");
  }
  try {
    if (JSON.stringify(JSON.parse(receipt.raw)) !== JSON.stringify(receipt.log)) {
      return no("Log bytes changed");
    }
  } catch {
    return no("Invalid log bytes");
  }
  const events = snapshot?.events;
  const processes = snapshot?.processes;
  if (!completeCoverage(snapshot, events, processes, scope)) {
    return no("Incomplete public coverage");
  }
  const same = (identity) =>
    processes.some((p) => p.pid === identity.pid && p.start === identity.start);
  const child = processes.find((p) => p.pid === scope.child.pid);
  return assessSweepWitness({
    controlDispatchAtMs: scope.controlDispatchAtMs,
    controlIdleAtMs: scope.controlIdleAtMs,
    controlThreadId: scope.controlThreadId,
    environmentId: scope.environmentId,
    log: receipt.log,
    targetHadForegroundAfterControlDispatch: events.some(
      (e) => e.type === "turn/started" && e.createdAt >= scope.controlDispatchAtMs,
    ),
    targetIdleObservedAtMs: scope.targetIdleObservedAtMs,
    targetObservation: {
      atMs: snapshot.atMs,
      childIdentityUnchanged:
        same(scope.child) &&
        child.ppid === scope.parent.pid &&
        typeof child.args === "string" &&
        child.args.includes(`async-cfg-${scope.runId}.json`),
      parentIdentityUnchanged: same(scope.parent),
      samePendingNativeItem: pendingNativeItem(events, scope, receipt.log.time),
    },
    targetThreadId: scope.targetThreadId,
    targetTurnCoverageComplete: true,
  });
};
