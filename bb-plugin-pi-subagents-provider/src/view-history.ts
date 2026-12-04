import { retainCapture } from "./capture-history.js";
import { fitViewState } from "./view-budget.js";
import { parseViewState } from "./subagents-contract.js";
import type { ViewState, ViewRow } from "./subagents-contract.js";

const retainPriorAttribution = function retainPriorAttribution(
  rows: Iterable<ViewRow>,
  previous: ViewState | undefined,
) {
  if (!previous) {
    return;
  }
  const previousRows = new Map(previous.rows.map((row) => [row.id, row]));
  for (const row of rows) {
    const prior = previousRows.get(row.id);
    if (
      row.capture?.task !== undefined ||
      prior?.capture?.task === undefined ||
      prior.sessionId !== row.sessionId ||
      prior.runId !== row.runId
    ) {
      continue;
    }
    const retained = row.capture;
    const previousLimits = prior.capture.truncated;
    const currentLimits = retained?.truncated;
    row.capture = {
      ...(retained ?? { capturedAt: prior.capture.capturedAt, status: "not-captured" }),
      task: prior.capture.task,
      ...(currentLimits || previousLimits
        ? {
            truncated: {
              finalOutput: currentLimits?.finalOutput ?? false,
              messages: currentLimits?.messages ?? 0,
              task: previousLimits?.task ?? false,
            },
          }
        : {}),
    };
  }
};

/** Newest first. Previous attribution is local to one mounted thread reader. */
export const restoreViewHistory = function restoreViewHistory(
  values: readonly unknown[],
  previous?: ViewState,
): ViewState | undefined {
  const states = values
    .slice(0, 64)
    .map(parseViewState)
    .filter((s): s is ViewState => !!s);
  const [latest] = states;
  if (!latest) {
    return;
  }
  const rows = new Map<string, ViewRow>();
  for (const state of states) {
    for (const original of state.rows.toReversed()) {
      const previousRow = rows.get(original.id);
      if (!previousRow) {
        const olderLive =
          state !== latest && ["running", "queued", "detached"].includes(original.state);
        rows.set(
          original.id,
          structuredClone({
            ...original,
            capture: undefined,
            ...(olderLive ? { incomplete: true, state: "unknown" as const } : {}),
          }),
        );
      }
    }
  }
  const latestIds = new Set(latest.rows.map((row) => row.id));
  let anchor = latest;
  for (const state of states) {
    if (
      state.rows.length > anchor.rows.length ||
      (state.rows.length === anchor.rows.length && state.rows.some((row) => !latestIds.has(row.id)))
    ) {
      anchor = state;
    }
  }
  const chronologicalOrder = new Map<string, number>();
  for (const original of anchor.rows) {
    if (!chronologicalOrder.has(original.id)) {
      chronologicalOrder.set(original.id, chronologicalOrder.size);
    }
  }
  for (const state of [...states].toReversed()) {
    for (const original of state.rows) {
      if (!chronologicalOrder.has(original.id)) {
        chronologicalOrder.set(original.id, chronologicalOrder.size);
      }
      const row = rows.get(original.id);
      if (!row) {
        throw new Error(`Missing archived row ${original.id}`);
      }
      row.capture = retainCapture(original.capture, row.capture);
    }
  }
  retainPriorAttribution(rows.values(), previous);
  const fitted = fitViewState({ ...latest, omitted: latest.omitted, rows: [...rows.values()] });
  fitted.rows.sort(
    (left, right) =>
      (chronologicalOrder.get(left.id) ?? 0) - (chronologicalOrder.get(right.id) ?? 0),
  );
  return parseViewState(fitted);
};
