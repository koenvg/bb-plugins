import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HistoryRequest } from "../history-contract.js";
import { preparationSchema } from "../report-preparation-contract.js";
import type { PreparationRequest } from "../report-preparation-contract.js";

// One visible page owns one sequential loop. Quota, dates and metrics do not drive it.
const DELAY = 250;
const REFRESH = 60_000;
const MAX_BATCHES = 2048;
const MAX_FAILURES = 3;
type State = "pending" | "settled" | "stopped";
export const useReportPreparation = function useReportPreparation(
  selection: HistoryRequest | { hostId: null; generation: number },
  selectionPending: boolean,
  selectionRevision: number,
  prepare?: (input: PreparationRequest) => Promise<unknown>,
) {
  const key = `${selection.hostId}:${selection.generation}:${selectionRevision}:${selectionPending}`;
  const { hostId, generation } = selection;
  const [retry, setRetry] = useState(0);
  const runKey = `${key}:${retry}`;
  const latest = useRef(runKey);
  const api = useRef(prepare);
  useLayoutEffect(() => {
    latest.current = runKey;
    api.current = prepare;
  }, [runKey, prepare]);
  const [result, setResult] = useState<{ key: string; state: State; revision: number } | null>(
    null,
  );
  const enabled = !!prepare && !!hostId && !selectionPending;
  useEffect(() => {
    if (!enabled || !hostId) {
      return;
    }
    let disposed = false;
    let visibilityEpoch = 0;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let phase: State = "pending";
    let refreshAt = 0;
    let batches = 0;
    let failures = 0;
    let stalls = 0;
    let previous = "";
    const frozen = { generation, hostId };
    const valid = () =>
      !disposed && latest.current === runKey && document.visibilityState === "visible";
    const publish = (state: State) => {
      phase = state;
      setResult((old) => ({
        key,
        revision: (old?.key === key ? old.revision : 0) + (state === "settled" ? 1 : 0),
        state,
      }));
    };
    const schedule = (delay: number, task: () => Promise<void>) => {
      clearTimeout(timer);
      if (valid() && phase !== "stopped") {
        timer = setTimeout(() => {
          void task();
        }, delay);
      }
    };

    const batch = async (epoch: number, scheduleNext: (delay: number) => void) => {
      try {
        const refresh = batches === 0;
        batches += 1;
        const value = await api.current?.({ ...frozen, refresh });
        if (!valid() || epoch !== visibilityEpoch) {
          return;
        }
        const parsed = preparationSchema.safeParse(value);
        if (!parsed.success || parsed.data.state === "unavailable") {
          publish("stopped");
          return;
        }
        failures = 0;
        if (parsed.data.state === "settled") {
          refreshAt = Date.now() + REFRESH;
          publish("settled");
          scheduleNext(REFRESH);
          return;
        }
        stalls = previous === parsed.data.progress ? stalls + 1 : 0;
        previous = parsed.data.progress;
        if (stalls >= MAX_FAILURES || batches >= MAX_BATCHES) {
          publish("stopped");
          return;
        }
        scheduleNext(DELAY);
      } catch {
        if (!valid() || epoch !== visibilityEpoch) {
          return;
        }
        if ((failures += 1) >= MAX_FAILURES || batches >= MAX_BATCHES) {
          publish("stopped");
          return;
        }
        scheduleNext(DELAY * 2 ** failures);
      }
    };

    const run = async function run() {
      const scheduleNext = (delay: number) => schedule(delay, run);
      if (!valid() || inFlight || phase === "stopped") {
        return;
      }
      if (phase === "settled") {
        const remaining = refreshAt - Date.now();
        if (remaining > 0) {
          scheduleNext(remaining);
          return;
        }
        stalls = 0;
        failures = 0;
        batches = 0;
        previous = "";
        publish("pending");
      }
      if (batches >= MAX_BATCHES) {
        publish("stopped");
        return;
      }
      const epoch = visibilityEpoch;
      inFlight = true;
      await batch(epoch, scheduleNext).finally(() => {
        inFlight = false;
        const requestRetired = epoch !== visibilityEpoch;
        if (requestRetired) {
          scheduleNext(0);
        }
      });
    };
    const visibility = () => {
      visibilityEpoch += 1;
      clearTimeout(timer);
      if (valid()) {
        schedule(0, run);
      }
    };
    document.addEventListener("visibilitychange", visibility);
    publish("pending");
    // Recheck selection and visibility immediately before the initial dispatch.
    void Promise.resolve().then(run);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [key, runKey, enabled, hostId, generation]);
  return {
    retry: () => setRetry((n) => n + 1),
    revision: result?.key === key ? result.revision : 0,
    state: enabled && result?.key === key ? result.state : null,
  };
};
