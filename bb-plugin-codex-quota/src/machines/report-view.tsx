import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { tokenCountText } from "../token-counts.js";
import { CalendarValues, reportButton } from "../history/calendar/calendar-view.js";
import { useReportPreparation } from "../history/calendar/report-preparation.js";
import { latestStart, shiftDate, validTimezone } from "../history/calendar/calendar-time.js";
import { compactEstimate } from "../history/calendar/calendar-money-view.js";
import type { CalendarQuery } from "../history/calendar/calendar-contract.js";
import type { PreparationRequest } from "../history/report-preparation-contract.js";
import { useMachineReport } from "./use-report.js";
import type { SnapshotReader } from "./use-report.js";

const allMachines = { generation: 0, hostId: "all-machines" };

const shortDayFormat = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const shortDayWithYearFormat = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

const formatDateRange = function formatDateRange(startIso: string, endIso: string): string {
  const startDate = new Date(`${startIso}T00:00:00Z`);
  const endDate = new Date(`${endIso}T00:00:00Z`);
  const sameYear = startDate.getUTCFullYear() === endDate.getUTCFullYear();
  const fmt = sameYear ? shortDayFormat : shortDayWithYearFormat;
  return `${fmt.format(startDate)} – ${fmt.format(endDate)}`;
};

const ChevronLeftIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    aria-hidden="true"
  >
    <path d="m15 18-6-6 6-6" />
  </svg>
);

const ChevronRightIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    aria-hidden="true"
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
);

interface Props {
  now: number;
  read: (input: { query: CalendarQuery; prepare: boolean; refresh: boolean }) => Promise<unknown>;
  snapshot?: SnapshotReader;
  prepare: (input: PreparationRequest) => Promise<unknown>;
  refreshRevision?: number;
}
type MachineReport = ReturnType<typeof useMachineReport>;

const formatPricingTitle = (view: MachineReport["view"]): string | undefined => {
  if (!view || view.summary.records <= 0) {
    return undefined;
  }
  const { pricedRecords, records } = view.summary;
  return pricedRecords === records
    ? `${pricedRecords} of ${records} records priced`
    : `Partial pricing: ${pricedRecords} of ${records} records priced`;
};

const ReportHeader = ({
  view,
  metric,
  setMetric,
  start,
  end,
  timezone,
  loading,
  selectStart,
}: {
  view: MachineReport["view"];
  metric: "tokens" | "cost";
  setMetric: (next: "tokens" | "cost") => void;
  start: string;
  end: string;
  timezone: string;
  loading: boolean;
  selectStart: (next: string) => void;
}) => {
  const tokenSubtotal =
    view && (view.summary.totalTokens > 0 || view.days.every((day) => day.coverage.zero))
      ? tokenCountText(view.summary.totalTokens)
      : null;
  const pricingTitle = formatPricingTitle(view);
  const capturedCost = view?.summary.capturedCost;
  const hasCost = typeof capturedCost === "number";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <h2 className="text-sm font-semibold">Recorded usage</h2>
        <span
          className={`text-sm tabular-nums ${
            metric === "tokens"
              ? "font-semibold text-foreground"
              : "font-medium text-muted-foreground"
          }`}
        >
          <span
            aria-label="Recorded token subtotal"
            title={tokenSubtotal ? `${tokenSubtotal.exact} tokens` : undefined}
          >
            {view ? (tokenSubtotal?.readable ?? "Unknown") : "—"}
          </span>
          {tokenSubtotal ? " tokens" : ""}
        </span>
        <span className="text-xs text-muted-foreground" aria-hidden="true">
          ·
        </span>
        <span
          className={`min-w-0 max-w-full text-sm tabular-nums [overflow-wrap:anywhere] ${
            metric === "cost"
              ? "font-semibold text-foreground"
              : "font-medium text-muted-foreground"
          }`}
        >
          <span aria-label="Captured cost subtotal" title={pricingTitle}>
            {hasCost ? compactEstimate(capturedCost) : "Unknown"}
          </span>
          {hasCost ? " est." : ""}
        </span>
        {metric === "cost" && (
          <span
            className="hidden text-xs text-muted-foreground @min-[36rem]:inline"
            title={pricingTitle}
          >
            Codex Pi est.
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground tabular-nums" title={`${start} – ${end}`}>
          {formatDateRange(start, end)}
        </span>
        <div className="inline-flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-label="Previous 30 days"
            disabled={loading || !view?.previous}
            onClick={() => selectStart(shiftDate(start, -30))}
            className="inline-flex size-7 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] shrink-0 items-center justify-center rounded-md border border-border text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
          >
            <ChevronLeftIcon />
          </button>
          <button
            type="button"
            aria-label="Next 30 days"
            disabled={loading || !view?.next}
            onClick={() => selectStart(shiftDate(start, 30))}
            className="inline-flex size-7 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] shrink-0 items-center justify-center rounded-md border border-border text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
          >
            <ChevronRightIcon />
          </button>
          <button
            type="button"
            onClick={() => selectStart(latestStart(Date.now(), timezone))}
            className="inline-flex min-h-7 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] shrink-0 items-center justify-center rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
          >
            Latest
          </button>
        </div>
        <fieldset
          className="m-0 inline-flex min-w-0 max-w-full flex-wrap rounded-md border-0 bg-muted p-0.5"
          aria-label="Chart metric"
        >
          {(
            [
              ["tokens", "Tokens"],
              ["cost", "Cost"],
            ] as const
          ).map(([value, label]) => (
            <button
              type="button"
              key={value}
              className="min-h-7 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] rounded px-2.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground"
              aria-pressed={metric === value}
              onClick={() => setMetric(value)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      </div>
    </div>
  );
};

const ReportStatus = ({ report }: { report: MachineReport }) => {
  const { current, view, loading, refreshing } = report;
  const empty = !loading && !view;
  const cacheUnavailable = current?.cache === "unavailable";
  return (
    <div className="mt-2 min-h-5 text-xs text-muted-foreground" aria-live="polite">
      {loading && <p>Loading recorded usage…</p>}
      {refreshing && <p>Refreshing…</p>}
      {empty && <p>No usable recorded history for this range. Account allowance is independent.</p>}
      {cacheUnavailable && (
        <p className="mt-1">
          Summary cache could not be saved. Offline totals may be unavailable after restart. Retry
          the chart.
        </p>
      )}
    </div>
  );
};

const ReportActions = ({ report }: { report: MachineReport }) => {
  const { view, loading, failed, retry: handleRetry } = report;
  return (failed || !view) && !loading ? (
    <button type="button" className={`${reportButton} mt-2`} onClick={handleRetry}>
      Retry chart
    </button>
  ) : null;
};

/** Existing visible-page preparation owns ingestion. Date and metric changes remain read-only. */
export const MachineReportPanel = ({
  now,
  read,
  snapshot,
  prepare,
  refreshRevision = 0,
}: Props) => {
  const [range, setRange] = useState(() => {
    let timezone: string;
    try {
      const value = Intl.DateTimeFormat().resolvedOptions().timeZone;
      timezone = validTimezone(value) ? value : "";
    } catch {
      timezone = "";
    }
    return { start: timezone ? latestStart(now, timezone) : "1970-01-01", timezone };
  });
  const { timezone, start } = range;
  const selectStart = function selectStart(next: string) {
    if (next !== start) {
      setRange({ start: next, timezone });
    }
  };
  const preparation = useReportPreparation(
    timezone ? allMachines : { generation: 0, hostId: null },
    false,
    0,
    prepare,
  );
  const preparationRef = useRef(preparation);
  useLayoutEffect(() => {
    preparationRef.current = preparation;
  }, [preparation]);
  const handledRefresh = useRef(refreshRevision);
  useEffect(() => {
    if (refreshRevision === handledRefresh.current) {
      return;
    }
    handledRefresh.current = refreshRevision;
    if (preparationRef.current.state === "stopped" || preparationRef.current.state === "settled") {
      preparationRef.current.retry();
    }
  }, [refreshRevision]);
  const [metric, setMetric] = useState<"tokens" | "cost">("tokens");
  const query = useMemo<CalendarQuery>(
    () => ({
      group: "workspace",
      includeUncertain: true,
      scope: { kind: "host" },
      startDate: start,
      timezone: timezone || "UTC",
    }),
    [start, timezone],
  );
  const report = useMachineReport(
    timezone ? query : null,
    preparation.revision + refreshRevision,
    read,
    snapshot,
  );
  const { view, loading, refreshing } = report;
  const end = shiftDate(start, 29);

  if (!timezone) {
    return (
      <section
        aria-label="All-machine recorded usage"
        className="min-h-[400px] text-sm text-muted-foreground"
      >
        Viewer time zone unavailable. Reopen the dashboard after you set a valid time zone.
      </section>
    );
  }
  return (
    <section
      className="@container flex min-h-0 min-w-0 flex-1 flex-col text-sm"
      aria-label="All-machine recorded usage"
      aria-busy={loading || refreshing}
    >
      <ReportHeader
        view={view}
        metric={metric}
        setMetric={setMetric}
        start={start}
        end={end}
        timezone={timezone}
        loading={loading}
        selectStart={selectStart}
      />
      <div className="mt-3 flex min-h-[320px] flex-1 flex-col @min-[40rem]:min-h-[clamp(380px,54dvh,680px)]">
        {view && <CalendarValues view={view} metric={metric} />}
      </div>
      <ReportStatus report={report} />
      <ReportActions report={report} />
    </section>
  );
};
