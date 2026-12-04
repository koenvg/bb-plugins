import { describeObservedActivity } from "../../observed-activity.js";
import { retainCapture } from "../../capture-history.js";
import { fitViewState } from "../../view-budget.js";
import { isDeepStrictEqual } from "node:util";
import { VIEW_BYTES, VIEW_KIND, rowSchema } from "../../subagents-contract.js";
import type { Capture, ViewRow, ViewState } from "../../subagents-contract.js";
import type { CaptureTarget } from "./capture.js";
import type { RunNode } from "./protocol.js";
import { foregroundRows } from "./foreground.js";

export const LIVE_PUBLISH_INTERVAL_MS = 4000;
export const LIVE_VIEW_BYTES = 16_384;
export const MAX_LIVE_PERSISTED_BYTES = 1024 * 1024;
export const MAX_LIVE_SINCE_CHECKPOINT = 32;

export interface ViewOwner {
  sessionId: string;
  sessionFile: string;
  generation: number;
}
export interface ViewAssessment {
  availability: ViewState["availability"];
  reason: string;
}
interface ViewObservationOptions extends Partial<ViewAssessment> {
  settledRoots?: ReadonlySet<string>;
  foreground?: readonly { details: unknown; final: boolean }[];
  recaptureRuns?: ReadonlySet<string>;
}
type BackgroundRow = Omit<ViewRow, "observedAt" | "capture">;
type PublishKind = "checkpoint" | "live";

const terminal = (state: string) => !["running", "queued", "unknown", "detached"].includes(state);
const liveState = (state: string) => ["running", "queued", "detached"].includes(state);
const ownerKey = (owner: ViewOwner) =>
  JSON.stringify([owner.sessionId, owner.sessionFile, owner.generation]);
const normalize = function normalize<T>(value: T): T {
  const serialized = JSON.stringify(value);
  return JSON.parse(serialized) as T;
};
const comparableCapture = function comparableCapture(capture: Capture | undefined) {
  if (!capture) {
    return;
  }
  return {
    ...capture,
    attemptedAt: 0,
    capturedAt: 0,
    ...(capture.resolvedModel
      ? { resolvedModel: { ...capture.resolvedModel, capturedAt: 0 } }
      : {}),
  };
};
const comparableRow = function comparableRow(row: ViewRow) {
  return normalize({
    ...row,
    capture: comparableCapture(row.capture),
    ...(liveState(row.state) ? { durationMs: 0 } : {}),
    observedAt: 0,
  });
};
const comparableCaptureContent = function comparableCaptureContent(capture: Capture | undefined) {
  if (!capture) {
    return;
  }
  return normalize({
    finalOutput: capture.finalOutput,
    messages: capture.messages,
    resolvedModel: capture.resolvedModel
      ? { model: capture.resolvedModel.model, provider: capture.resolvedModel.provider }
      : undefined,
    task: capture.task,
    truncated: capture.truncated,
  });
};
const projectLiveCapture = function projectLiveCapture(
  row: ViewRow,
  previous: ReturnType<typeof comparableRow> | undefined,
): { capture: Capture | undefined; stripped: boolean } {
  if (!row.capture) {
    return { capture: undefined, stripped: false };
  }
  if (
    previous?.capture &&
    isDeepStrictEqual(previous.capture, normalize(comparableCapture(row.capture)))
  ) {
    return { capture: undefined, stripped: true };
  }
  if (
    row.capture.status !== "captured" &&
    previous?.capture &&
    isDeepStrictEqual(
      comparableCaptureContent(previous.capture),
      comparableCaptureContent(row.capture),
    )
  ) {
    return {
      capture: {
        ...(row.capture.attemptedAt === undefined ? {} : { attemptedAt: row.capture.attemptedAt }),
        capturedAt: row.capture.capturedAt,
        ...(row.capture.reason === undefined ? {} : { reason: row.capture.reason }),
        status: row.capture.status,
      },
      stripped: true,
    };
  }
  return { capture: row.capture, stripped: false };
};
const comparable = function comparable(state: ViewState) {
  return normalize({
    ...state,
    rows: state.rows.map(comparableRow),
    updatedAt: 0,
  });
};
const captureRequired = function captureRequired(
  previous: ViewRow | undefined,
  next: ViewRow,
): boolean {
  if (!previous || !terminal(previous.state) || !terminal(next.state)) {
    return true;
  }
  if (previous.capture?.status !== "captured") {
    return true;
  }
  return !isDeepStrictEqual(
    { ...previous, capture: undefined, incomplete: false, observedAt: 0 },
    { ...next, capture: undefined, incomplete: false, observedAt: 0 },
  );
};
const shouldRecapture = function shouldRecapture(
  node: RunNode,
  target: CaptureTarget | undefined,
  isRoot: boolean,
  options: ViewObservationOptions,
): boolean {
  if (!target) {
    return false;
  }
  const explicit =
    options.recaptureRuns?.has(target.asyncId) &&
    (node.kind === "subagent" || (node.kind === "step" && node.id === "step:0"));
  return explicit === true || (isRoot && options.settledRoots?.has(node.id) === true);
};
const hasTerminalChange = function hasTerminalChange(
  state: ViewState,
  previousRows: ReadonlyMap<string, ReturnType<typeof comparableRow>>,
): boolean {
  return state.rows.some((row) => {
    if (!terminal(row.state)) {
      return false;
    }
    const current = comparableRow(row);
    const previous = previousRows.get(row.id);
    if (!previous) {
      return true;
    }
    if (isDeepStrictEqual(previous, current)) {
      return false;
    }
    if (
      row.capture?.status === "not-captured" &&
      isDeepStrictEqual({ ...previous, capture: undefined }, { ...current, capture: undefined })
    ) {
      return false;
    }
    return true;
  });
};

export const createViewStore = function createViewStore(
  publish: (state: ViewState) => void,
  now = Date.now,
) {
  const rows = new Map<string, ViewRow>();
  let lastBackgroundRows = new Map<string, BackgroundRow>();
  const disposedOwners = new Set<string>();
  let activeOwner: string | undefined;
  let retired = false;
  let omitted = 0;
  let persistedComparable: ReturnType<typeof comparable> | undefined;
  let persistedAvailability: ViewState["availability"] | undefined;
  let persistedReason: string | undefined;
  let persistedRows = new Map<string, ReturnType<typeof comparableRow>>();
  let lastCheckpointOmitted = 0;
  let liveSinceCheckpoint = 0;
  let livePersistedBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerToken = 0;
  let availability: ViewState["availability"] = "unavailable";
  let reason = "No supported child observation received";
  const snapshot = (): ViewState => ({
    availability,
    kind: VIEW_KIND,
    omitted,
    reason,
    rows: [...rows.values()],
    updatedAt: now(),
    version: 1,
  });
  const cancelTimer = function cancelTimer() {
    timerToken += 1;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = undefined;
  };
  const fitted = function fitted() {
    const state = fitViewState(
      { ...snapshot(), rows: [...rows.values()].toReversed() },
      VIEW_BYTES,
    );
    state.rows.reverse();
    rows.clear();
    for (const row of state.rows) {
      rows.set(row.id, row);
    }
    ({ omitted } = state);
    return state;
  };
  const recordPersisted = function recordPersisted(full: ViewState) {
    persistedComparable = comparable(full);
    persistedAvailability = full.availability;
    persistedReason = full.reason;
    persistedRows = new Map(full.rows.map((row) => [row.id, comparableRow(row)]));
  };
  const buildLiveSnapshot = function buildLiveSnapshot(full: ViewState): {
    includesAllRows: boolean;
    state: ViewState;
  } {
    const byId = new Map(full.rows.map((row) => [row.id, row]));
    const selected = new Set<string>();
    const includeWithAncestors = function includeWithAncestors(id: string) {
      let currentId: string | undefined = id;
      while (currentId && !selected.has(currentId)) {
        const candidate = byId.get(currentId);
        if (!candidate) {
          break;
        }
        selected.add(currentId);
        currentId = candidate.parentId;
      }
    };
    for (const row of full.rows) {
      const previous = persistedRows.get(row.id);
      if (liveState(row.state) || !previous || !isDeepStrictEqual(previous, comparableRow(row))) {
        includeWithAncestors(row.id);
      }
    }
    let strippedCapture = false;
    const selectedRows = full.rows
      .filter((row) => selected.has(row.id))
      .map((row) => {
        const projected = projectLiveCapture(row, persistedRows.get(row.id));
        if (projected.stripped) {
          strippedCapture = true;
          return { ...row, capture: projected.capture };
        }
        return row;
      });
    const baseOmitted =
      selectedRows.length === full.rows.length && !strippedCapture
        ? full.omitted
        : lastCheckpointOmitted;
    let fittedLive = fitViewState(
      { ...full, omitted: baseOmitted, rows: selectedRows.toReversed() },
      LIVE_VIEW_BYTES,
    );
    if (fittedLive.rows.length < selectedRows.length) {
      fittedLive = fitViewState(
        { ...full, omitted: baseOmitted, rows: selectedRows.toReversed() },
        VIEW_BYTES,
      );
    }
    fittedLive.rows.reverse();
    const includesAllRows =
      !strippedCapture &&
      fittedLive.rows.length === full.rows.length &&
      fittedLive.omitted === full.omitted;
    return { includesAllRows, state: fittedLive };
  };
  const liveDelayMs = function liveDelayMs(): number {
    const ratio = livePersistedBytes / MAX_LIVE_PERSISTED_BYTES;
    if (ratio >= 0.75) {
      return LIVE_PUBLISH_INTERVAL_MS * 15;
    }
    if (ratio >= 0.5) {
      return LIVE_PUBLISH_INTERVAL_MS * 7.5;
    }
    if (ratio >= 0.25) {
      return LIVE_PUBLISH_INTERVAL_MS * 2.5;
    }
    return LIVE_PUBLISH_INTERVAL_MS;
  };
  const flush = function flush(mode: PublishKind = "checkpoint") {
    cancelTimer();
    if (retired) {
      return;
    }
    const full = fitted();
    const nextComparable = comparable(full);
    if (persistedComparable && isDeepStrictEqual(persistedComparable, nextComparable)) {
      return;
    }
    const forceCheckpoint =
      mode === "checkpoint" ||
      !persistedComparable ||
      availability !== persistedAvailability ||
      reason !== persistedReason ||
      hasTerminalChange(full, persistedRows);
    if (forceCheckpoint) {
      publish(structuredClone(full));
      recordPersisted(full);
      lastCheckpointOmitted = full.omitted;
      liveSinceCheckpoint = 0;
      return;
    }
    if (livePersistedBytes >= MAX_LIVE_PERSISTED_BYTES) {
      return;
    }
    const live = buildLiveSnapshot(full);
    const needsPeriodicCheckpoint =
      !live.includesAllRows && liveSinceCheckpoint >= MAX_LIVE_SINCE_CHECKPOINT;
    const candidate = needsPeriodicCheckpoint ? full : live.state;
    const payloadBytes = Buffer.byteLength(JSON.stringify(candidate));
    if (livePersistedBytes + payloadBytes > MAX_LIVE_PERSISTED_BYTES) {
      return;
    }
    publish(structuredClone(candidate));
    livePersistedBytes += payloadBytes;
    if (needsPeriodicCheckpoint || live.includesAllRows) {
      lastCheckpointOmitted = candidate.omitted;
      liveSinceCheckpoint = 0;
    } else {
      liveSinceCheckpoint += 1;
    }
    recordPersisted(full);
  };
  const emit = function emit(urgent = false) {
    if (retired) {
      return;
    }
    const full = fitted();
    const nextComparable = comparable(full);
    if (persistedComparable && isDeepStrictEqual(persistedComparable, nextComparable)) {
      return;
    }
    const flushImmediately =
      urgent ||
      !persistedComparable ||
      availability !== persistedAvailability ||
      reason !== persistedReason ||
      hasTerminalChange(full, persistedRows);
    if (flushImmediately) {
      return flush("checkpoint");
    }
    if (livePersistedBytes >= MAX_LIVE_PERSISTED_BYTES) {
      return;
    }
    if (timer !== undefined) {
      return;
    }
    timerToken += 1;
    const token = timerToken;
    timer = setTimeout(() => {
      if (token !== timerToken || retired) {
        return;
      }
      timer = undefined;
      try {
        flush("live");
      } catch {
        // Ignore live flush failures during scheduled publication.
      }
    }, liveDelayMs());
    timer.unref?.();
  };
  const acceptOwner = function acceptOwner(owner: ViewOwner) {
    const key = ownerKey(owner);
    if (retired || disposedOwners.has(key)) {
      return false;
    }
    if (activeOwner !== key) {
      lastBackgroundRows.clear();
    }
    activeOwner = key;
    return true;
  };
  const put = function put(
    row: ViewRow,
    background?: { unchanged?: boolean; retainParent?: () => void },
  ): boolean {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) {
      omitted += 1;
      availability = "unavailable";
      reason = "Child detail exceeds the supported presentation schema";
      return false;
    }
    const validated = parsed.data;
    const previous = rows.get(row.id);
    if (
      background?.unchanged &&
      (!previous || (row.parentId && !previous.parentId && !rows.has(row.parentId)))
    ) {
      return false;
    }
    if (
      isDeepStrictEqual(previous && { ...previous, observedAt: 0 }, { ...validated, observedAt: 0 })
    ) {
      return false;
    }
    background?.retainParent?.();
    rows.delete(row.id);
    rows.set(row.id, validated);
    return true;
  };
  const putForeground = function putForeground(owner: ViewOwner, details: unknown, final: boolean) {
    const projected = foregroundRows(owner, details, final, now());
    if (!projected.length) {
      availability = "unavailable";
      reason = "Foreground identity or supported detail is unavailable";
      return;
    }
    for (const row of projected) {
      const previous = rows.get(row.id);
      if (previous && terminal(previous.state) && !terminal(row.state)) {
        continue;
      }
      put({ ...row, capture: retainCapture(row.capture, previous?.capture) });
    }
  };
  return {
    availability(value: ViewState["availability"], detail: string, owner?: ViewOwner) {
      if (
        retired ||
        (owner &&
          (disposedOwners.has(ownerKey(owner)) ||
            (activeOwner !== undefined && activeOwner !== ownerKey(owner))))
      ) {
        return;
      }
      if (availability !== value || reason !== detail) {
        availability = value;
        reason = detail.slice(0, 500);
        emit(true);
      }
    },
    background(
      owner: ViewOwner,
      roots: readonly RunNode[],
      incomplete: boolean,
      observationOptions: ViewObservationOptions = {},
    ): CaptureTarget[] {
      if (!acceptOwner(owner)) {
        return [];
      }
      availability = observationOptions.availability ?? "available";
      reason = observationOptions.reason ?? "";
      const targets: CaptureTarget[] = [];
      const observed = new Map<string, BackgroundRow>();
      const visit = function visit(
        node: RunNode,
        path: string[],
        parent: { id: string; retain: () => void } | undefined,
        canonicalOwner: string | undefined,
      ) {
        const canonical = node.kind === "workflow" || node.kind === "subagent";
        const owningRun = canonical ? node.id : canonicalOwner;
        const id = JSON.stringify([owner.sessionId, "background", ...path, node.id]);
        const previous = rows.get(id);
        const projection: BackgroundRow = {
          activity: describeObservedActivity({
            activityState: node.activity?.state,
            currentTool: node.activity?.currentTool,
          }),
          endedAt: node.endedAt,
          generation: owner.generation,
          id,
          incomplete,
          kind: node.kind,
          label: node.label,
          parentId: parent?.id,
          runId: node.id,
          sessionId: owner.sessionId,
          source: "background",
          startedAt: node.startedAt,
          state: node.state,
        };
        const row: ViewRow = {
          ...projection,
          capture: previous?.capture,
          observedAt: now(),
        };
        // A step projection can hide a materialized workflow's canonical ID.
        // Its descendants cannot inherit the enclosing workflow's inspect address.
        if (!owningRun) {
          row.capture = {
            capturedAt: previous?.capture?.capturedAt ?? now(),
            reason: "Canonical inspection owner is unavailable for this projected descendant",
            status: "unavailable",
          };
        }
        observed.set(id, projection);
        const target: CaptureTarget | undefined = owningRun
          ? {
              ...owner,
              asyncId: owningRun,
              childId: canonical ? undefined : node.id,
              id,
              kind: node.kind,
              terminal: terminal(node.state),
            }
          : undefined;
        const recapture = shouldRecapture(node, target, parent === undefined, observationOptions);
        const retain = function retain(unchanged: boolean) {
          if (
            put(row, { retainParent: parent?.retain, unchanged }) &&
            target &&
            !recapture &&
            captureRequired(previous, row)
          ) {
            targets.push(target);
          }
        };
        retain(isDeepStrictEqual(lastBackgroundRows.get(id), projection));
        if (target && recapture) {
          targets.push(target);
        }
        const parentForChildren = {
          id,
          retain() {
            if (!rows.has(id)) {
              retain(false);
            }
          },
        };
        for (const child of node.children ?? []) {
          visit(child, [...path, node.id], parentForChildren, canonical ? owningRun : undefined);
        }
      };
      for (const root of roots) {
        visit(root, [], undefined, root.id);
      }
      lastBackgroundRows = observed;
      for (const event of observationOptions.foreground ?? []) {
        putForeground(owner, event.details, event.final);
      }
      emit(observationOptions.foreground?.some((event) => event.final));
      return targets;
    },
    capture(id: string, capture: Capture) {
      if (retired) {
        return;
      }
      const row = rows.get(id);
      if (!row) {
        return;
      }
      // Failure records availability without deleting an earlier accepted output.
      row.capture = retainCapture(capture, row.capture);
      emit();
    },
    captureIfCurrent(target: CaptureTarget, capture: Capture) {
      if (retired || disposedOwners.has(ownerKey(target))) {
        return;
      }
      const row = rows.get(target.id);
      if (
        !row ||
        row.generation !== target.generation ||
        row.sessionId !== target.sessionId ||
        row.kind !== target.kind ||
        row.runId !== (target.childId ?? target.asyncId) ||
        (target.childId !== undefined && rows.get(row.parentId ?? "")?.runId !== target.asyncId)
      ) {
        return;
      }
      row.capture = retainCapture(capture, row.capture);
      emit();
    },
    dispose(owner: ViewOwner, disposalReason: string) {
      if (retired || disposedOwners.has(ownerKey(owner))) {
        return;
      }
      disposedOwners.add(ownerKey(owner));
      for (const row of rows.values()) {
        if (
          row.generation === owner.generation &&
          row.sessionId === owner.sessionId &&
          !terminal(row.state)
        ) {
          row.state = "unknown";
          row.incomplete = true;
          row.observedAt = now();
        }
      }
      if (activeOwner === undefined || activeOwner === ownerKey(owner)) {
        availability = "unavailable";
        reason = `Session ${disposalReason}; unconfirmed execution outcome is unknown`;
      }
      emit(true);
    },
    foreground(owner: ViewOwner, details: unknown, final: boolean, assessment?: ViewAssessment) {
      if (!acceptOwner(owner)) {
        return;
      }
      ({ availability, reason } = assessment ?? { availability: "available", reason: "" });
      putForeground(owner, details, final);
      emit(final);
    },
    retire() {
      retired = true;
      cancelTimer();
    },
    snapshot,
  };
};
