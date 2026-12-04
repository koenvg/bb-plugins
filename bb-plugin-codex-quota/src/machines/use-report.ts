import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import { latestStart } from "../history/calendar/calendar-time.js";
import { compactRetentionCutoff } from "../history/storage/retention-policy.js";
import { reportsSchema } from "./machines-contract.js";
import type { MachineReports } from "./machines-contract.js";
import { combineReports } from "./combined-report.js";

export type ReportReader = (input: {
  query: CalendarQuery;
  prepare: boolean;
  refresh: boolean;
}) => Promise<unknown>;
export type SnapshotReader = (input: { query: CalendarQuery }) => Promise<unknown>;
const lastKnown = (value: MachineReports): MachineReports => ({
  ...value,
  machines: value.machines.map((row) => ({ ...row, cached: row.report.state !== "unavailable" })),
});
/** Keep responses tied to their query, including during navigation and scope changes. */
export const useMachineReport = function useMachineReport(
  query: CalendarQuery | null,
  revision: number,
  read: ReportReader,
  snapshot?: SnapshotReader,
  now?: number,
) {
  const key = JSON.stringify(query);
  const [source, setSource] = useState<{ key: string; value: MachineReports } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const schedule = useRef<(() => void) | null>(null);
  const trigger = JSON.stringify([key, revision, attempt]);
  const requestInputs = useRef({ query, read, snapshot, trigger });
  useLayoutEffect(() => {
    requestInputs.current = { query, read, snapshot, trigger };
  }, [read, snapshot, query, trigger]);
  const scheduled = useRef(trigger);
  useEffect(() => {
    const { query: currentQuery, trigger: currentTrigger } = requestInputs.current;
    scheduled.current = currentTrigger;
    if (!currentQuery) {
      schedule.current = null;
      return;
    }
    let active = true;
    let livePublished = false;
    let running = false;
    let trailing = false;
    const validate = (raw: unknown) => {
      const value = reportsSchema.parse(raw);
      combineReports(value, currentQuery);
      return value;
    };
    const request = () => {
      if (!active) {
        return;
      }
      if (running) {
        trailing = true;
        return;
      }
      running = true;
      setPending(true);
      void Promise.resolve()
        .then(() =>
          active
            ? requestInputs.current.read({ prepare: false, query: currentQuery, refresh: false })
            : null,
        )
        .then((raw) => {
          if (!active) {
            return;
          }
          const value = validate(raw);
          livePublished = true;
          setSource({ key, value });
          return setFailed(false);
        })
        .catch(() => {
          if (active) {
            setFailed(true);
            setSource((old) => (old?.key === key ? { key, value: lastKnown(old.value) } : old));
          }
        })
        .finally(() => {
          if (!active) {
            return;
          }
          running = false;
          if (trailing) {
            trailing = false;
            request();
          } else {
            setPending(false);
          }
        });
    };
    schedule.current = request;
    setFailed(false);
    // Neither optional storage nor remote collection can hold the other's first result.
    if (requestInputs.current.snapshot) {
      void Promise.resolve()
        .then(() => (active ? requestInputs.current.snapshot?.({ query: currentQuery }) : null))
        .then((raw) => {
          if (!active || livePublished) {
            return;
          }
          const value = lastKnown(validate(raw));
          return setSource((old) =>
            old?.key === key && combineReports(old.value, currentQuery) ? old : { key, value },
          );
        })
        .catch(() => null);
    }
    request();
    return () => {
      active = false;
      schedule.current = null;
    };
  }, [key]);
  useEffect(() => {
    if (scheduled.current === trigger) {
      return;
    }
    scheduled.current = trigger;
    schedule.current?.();
  }, [trigger]);
  const latest = query && now !== undefined ? latestStart(now, query.timezone) : undefined;
  const compactCutoff = now === undefined ? undefined : compactRetentionCutoff(now);
  const bounds = useMemo(
    () => (latest && compactCutoff ? { compactCutoff, latest } : undefined),
    [compactCutoff, latest],
  );
  const current = source?.key === key && query ? source.value : null;
  const view = useMemo(
    () => (current && query ? combineReports(current, query, bounds) : null),
    [bounds, current, query],
  );
  return {
    current,
    failed,
    loading: query !== null && pending && !view,
    refreshing: query !== null && pending && !!view,
    retry: () => setAttempt((value) => value + 1),
    view,
  };
};
