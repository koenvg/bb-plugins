import { describeObservedActivity } from "../../observed-activity.js";
import { retainCapture } from "../../capture-history.js";
import { fitViewState } from "../../view-budget.js";
import { isDeepStrictEqual } from "node:util";
import { VIEW_KIND, rowSchema } from "../../subagents-contract.js";
import type { Capture, ViewRow, ViewState } from "../../subagents-contract.js";
import type { CaptureTarget } from "./capture.js";
import type { RunNode } from "./protocol.js";
import { foregroundRows } from "./foreground.js";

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
const terminal = (state: string) => !["running", "queued", "unknown", "detached"].includes(state);
const ownerKey = (owner: ViewOwner) =>
  JSON.stringify([owner.sessionId, owner.sessionFile, owner.generation]);
const comparable = function comparable(state: ViewState) {
  const persisted = JSON.stringify({
    ...state,
    rows: state.rows.map((row) => ({ ...row, observedAt: 0 })),
    updatedAt: 0,
  });
  return JSON.parse(persisted);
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
  let lastPublished: ViewState | undefined;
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
    const state = fitViewState({ ...snapshot(), rows: [...rows.values()].toReversed() });
    state.rows.reverse();
    rows.clear();
    for (const row of state.rows) {
      rows.set(row.id, row);
    }
    ({ omitted } = state);
    return state;
  };
  const flush = function flush() {
    cancelTimer();
    if (retired) {
      return;
    }
    const state = fitted();
    if (lastPublished && isDeepStrictEqual(comparable(lastPublished), comparable(state))) {
      return;
    }
    publish(structuredClone(state));
    lastPublished = structuredClone(state);
  };
  const emit = function emit(urgent = false) {
    if (retired) {
      return;
    }
    const state = fitted();
    if (lastPublished && isDeepStrictEqual(comparable(lastPublished), comparable(state))) {
      return;
    }
    const previous = new Map(lastPublished?.rows.map((row) => [row.id, row]));
    const flushImmediately =
      urgent ||
      !lastPublished ||
      availability !== lastPublished.availability ||
      reason !== lastPublished.reason ||
      state.rows.some(
        (row) =>
          terminal(row.state) &&
          !isDeepStrictEqual(previous.get(row.id) && { ...previous.get(row.id), observedAt: 0 }, {
            ...row,
            observedAt: 0,
          }),
      );
    if (flushImmediately) {
      return flush();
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
        flush();
      } catch {
        // A failed flush leaves the last persisted view intact.
      }
    }, 250);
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
      options: ViewObservationOptions = {},
    ): CaptureTarget[] {
      if (!acceptOwner(owner)) {
        return [];
      }
      availability = options.availability ?? "available";
      reason = options.reason ?? "";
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
        const recapture = shouldRecapture(node, target, parent === undefined, options);
        const retain = function retain(unchanged: boolean) {
          if (put(row, { retainParent: parent?.retain, unchanged }) && target && !recapture) {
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
      for (const event of options.foreground ?? []) {
        putForeground(owner, event.details, event.final);
      }
      emit(options.foreground?.some((event) => event.final));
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
