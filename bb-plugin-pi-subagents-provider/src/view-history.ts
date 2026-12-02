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
    for (const original of state.rows) {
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
  // Replay captures in live-store order; row identity and ordering remain newest first.
  for (const state of [...states].toReversed()) {
    for (const original of state.rows) {
      const row = rows.get(original.id);
      if (!row) {
        throw new Error(`Missing archived row ${original.id}`);
      }
      row.capture = retainCapture(original.capture, row.capture);
    }
  }
  retainPriorAttribution(rows.values(), previous);
  return parseViewState(
    fitViewState({ ...latest, omitted: latest.omitted, rows: [...rows.values()] }),
  );
};
