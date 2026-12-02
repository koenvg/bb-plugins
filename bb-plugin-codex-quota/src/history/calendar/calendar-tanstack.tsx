import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { barY, createMark, defineChart, stack } from "@tanstack/charts";
import type { SceneRect } from "@tanstack/charts";
import { decorative } from "@tanstack/charts/mark/decorative";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { Chart } from "@tanstack/charts/react/tooltip";
import { tooltip } from "@tanstack/charts/tooltip";
import { portal } from "@tanstack/charts/tooltip/portal";
import { UsageTooltip, displayValue } from "./calendar-tooltip.js";
import { axisValue, dateTick, weekdayTick, metricName } from "./calendar-chart-data.js";
import type { chartData, TokenMetric } from "./calendar-chart-data.js";
type ChartData = ReturnType<typeof chartData>;
type DailyRow = ChartData["rows"][number];
interface DrawingRow {
  date: string;
  series: string;
  height: number;
  color: string;
  uncertain: boolean;
}
const dailyInspection = function dailyInspection(
  rows: DailyRow[],
  models: ChartData["models"][number][],
  metric: TokenMetric,
) {
  return createMark<DailyRow, string, number>(() => ({
    channels: { x: { scale: "x", values: rows.map((row) => row.date) } },
    id: "calendar-days",
    render: ({ scales, chart }) => {
      const nodes: SceneRect[] = [];
      const points = rows.map((row, datumIndex) => {
        const x = scales.x.map(row.date);
        const y = scales.y.map(0);
        const height =
          metric === "tokens" || metric === "cost"
            ? models.reduce((sum, series) => sum + (row.modelHeights[series.key] ?? 0), 0) +
              row.uncertainHeight
            : (row.height ?? 0);
        const positive =
          metric === "tokens" || metric === "cost"
            ? (metric !== "cost" || row.value !== null) &&
              (models.some((series) => (row.modelFacts[series.key] ?? 0) > 0) ||
                row.uncertainHeight > 0)
            : (row.value ?? 0) > 0;
        if (positive && height * chart.height < 2) {
          nodes.push({
            ariaHidden: true,
            className: "calendar-positive-usage",
            height: 2,
            key: `positive:${row.date}`,
            kind: "rect",
            style: { fill: "currentColor" },
            width: 6,
            x: x - 3,
            y: y - 2,
          });
        }
        return {
          color: "currentColor",
          datum: row,
          datumIndex,
          group: null,
          groupLabel: row.date,
          key: row.date,
          markId: "calendar-days",
          x,
          xValue: row.date,
          y,
          yValue: 0,
        };
      });
      return { nodes, points };
    },
  }));
};
export const CalendarChart = ({
  data,
  visibleModels,
  metric,
  includeUncertain,
  helpId,
}: {
  data: ChartData;
  visibleModels: ChartData["models"][number][];
  metric: TokenMetric;
  includeUncertain: boolean;
  helpId?: string;
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [chartHeight, setChartHeight] = useState(400);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    const measure = () => {
      const measured = Math.floor(host.clientHeight);
      if (measured <= 0) {
        setChartHeight(400);
        return;
      }
      const max = host.clientWidth > 0 && host.clientWidth < 640 ? 420 : 680;
      const next = Math.max(320, Math.min(max, measured));
      setChartHeight((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => {
      observer.disconnect();
    };
  }, []);
  const definition = useMemo(() => {
    const modelMetric = metric === "tokens" || metric === "cost";
    const maximum = modelMetric
      ? Math.max(
          0,
          ...data.rows.map(
            (row) =>
              (metric === "cost" && row.value === null
                ? 0
                : visibleModels.reduce(
                    (sum, series) => sum + (row.modelFacts[series.key] ?? 0),
                    0,
                  )) +
              (includeUncertain && metric === "tokens" ? (row.day.uncertain?.totalTokens ?? 0) : 0),
          ),
        )
      : data.maximum;
    // Rebuild coordinates from facts; an all-model ratio may already have underflowed.
    let rows;
    if (modelMetric) {
      rows = data.rows.map((row) => ({
        ...row,
        modelHeights: Object.fromEntries(
          visibleModels.map(({ key }) => {
            if ((row.modelHeights[key] ?? null) === null) {
              return [key, null];
            }
            return [key, maximum ? (row.modelFacts[key] ?? 0) / maximum : 0];
          }),
        ),
        uncertainHeight:
          includeUncertain && metric === "tokens" && maximum
            ? (row.day.uncertain?.totalTokens ?? 0) / maximum
            : 0,
      }));
    } else {
      rows = data.rows;
    }
    const drawing: DrawingRow[] = rows.flatMap((row) => {
      let recorded: DrawingRow[];
      if (metric === "tokens" || metric === "cost") {
        recorded = visibleModels.flatMap((series) => {
          const height = row.modelHeights[series.key];
          return height === null || height === undefined
            ? []
            : [
                {
                  color: series.color,
                  date: row.date,
                  height,
                  series: series.key,
                  uncertain: false,
                },
              ];
        });
      } else if (row.height === null || row.height === undefined) {
        recorded = [];
      } else {
        recorded = [
          {
            color: "var(--primary)",
            date: row.date,
            height: row.height,
            series: "recorded",
            uncertain: false,
          },
        ];
      }
      return includeUncertain && metric === "tokens" && row.uncertainHeight > 0
        ? [
            ...recorded,
            {
              color: "var(--muted)",
              date: row.date,
              height: row.uncertainHeight,
              series: "uncertain",
              uncertain: true,
            },
          ]
        : recorded;
    });
    let ticks = maximum < 4 ? [0, 1] : [0, 0.25, 0.5, 0.75, 1];
    if (modelMetric && maximum === 0) {
      ticks = [0];
    }
    return defineChart({
      focus: "nearest-x",
      margin: { bottom: 38, right: 12, top: 16 },
      marks: [
        decorative(
          barY(drawing, {
            fill: (row) => row.color,
            id: "calendar-bars",
            key: (row) => JSON.stringify([row.date, row.series]),
            layout: stack({
              order: [...data.models.map((series) => series.key), "recorded", "uncertain"],
            }),
            maxThickness: 52,
            radius: metric === "tokens" || metric === "cost" ? 0 : { end: 3 },
            stroke: (row) => (row.uncertain ? "var(--muted-foreground)" : "none"),
            strokeDasharray: (row) => (row.uncertain ? "3 2" : ""),
            x: "date",
            y: "height",
            z: "series",
          }),
        ),
        dailyInspection(rows, visibleModels, metric),
      ],
      maxFocusDistance: Number.POSITIVE_INFINITY,
      scales: {
        x: {
          axis: {
            line: { stroke: "currentColor", strokeOpacity: 0.2 },
            tickLabels: {
              anchor: ({ index }) => {
                if (index === 0) {
                  return "start";
                }
                if (index === data.rows.length - 1) {
                  return "end";
                }
                return "middle";
              },
              fontSize: 11,
              opacity: 1,
              thin: { minGap: 12, priority: "ends" },
            },
            ticks: {
              format: (date) => `${weekdayTick(date)} ${dateTick(date)}`,
              line: false,
              padding: 8,
            },
          },
          scale: scaleBand<string>()
            .domain(data.rows.map((row) => row.date))
            .padding(0.2),
        },
        y: {
          axis: {
            label: { fontSize: 11, offset: 64, text: metricName(metric) },
            line: false,
            tickLabels: { fontSize: 12, opacity: 1 },
            ticks: {
              format: (value) => axisValue(value * maximum, metric),
              line: false,
              values: ticks,
            },
          },
          grid: { stroke: "currentColor", strokeOpacity: 0.1 },
          scale: scaleLinear().domain([0, 1]),
        },
      },
      theme: { background: "var(--background)", foreground: "currentColor", muted: "currentColor" },
      tooltip: {
        className: "calendar-tooltip",
        format: (point) => `${point.datum.date}: ${displayValue(point.datum.day, metric)}`,
        placement: "top",
        portal,
        unstyled: true,
        use: tooltip,
      },
    });
  }, [data, visibleModels, metric, includeUncertain]);
  return (
    <div
      ref={hostRef}
      className="relative min-h-[320px] max-h-[420px] w-full flex-1 @min-[40rem]:min-h-[clamp(380px,54dvh,680px)] @min-[40rem]:max-h-[680px]"
    >
      <div className="absolute inset-x-0 top-0">
        <Chart
          definition={definition}
          height={chartHeight}
          initialWidth={320}
          ariaLabel={`Daily usage chart: ${metricName(metric)}`}
          ariaDescription={
            helpId
              ? "Graph filters affect bars only. Recorded totals and table include all series."
              : undefined
          }
          renderTooltipBody={({ primaryPoint, pinned }) => {
            const row = primaryPoint
              ? data.rows.find((candidate) => candidate.date === primaryPoint.datum.date)
              : undefined;
            if (!row) {
              return null;
            }
            return (
              <div data-bb-plugin="codex-quota">
                <UsageTooltip
                  day={row.day}
                  pinned={pinned}
                  metric={metric}
                  modelView={{
                    costFacts: row.costFacts,
                    series: data.models,
                    values: row.modelFacts,
                  }}
                />
              </div>
            );
          }}
        />
      </div>
    </div>
  );
};
