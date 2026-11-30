import { Icon } from "@/components/ui/icon";
import type { TaskDurationResult } from "../../shared/task-duration.js";

const formatDuration = function formatDuration(milliseconds: number) {
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 1) {
    return { accessible: "Less than one minute", compact: "<1m" };
  }
  const units = [
    { name: "day", short: "d", value: Math.floor(minutes / 1440) },
    { name: "hour", short: "h", value: Math.floor((minutes % 1440) / 60) },
    { name: "minute", short: "m", value: minutes % 60 },
  ]
    .filter(({ value }) => value > 0)
    .slice(0, 2);
  return {
    accessible: units
      .map(({ value, name }) => `${value} ${name}${value === 1 ? "" : "s"}`)
      .join(" "),
    compact: units.map(({ value, short }) => `${value}${short}`).join(" "),
  };
};

const unavailableReasons = {
  "invalid-timestamp": "Status history has invalid or out-of-order timestamps.",
  "missing-completion": "Status history is missing the final completion.",
  "missing-start": "No recorded first start in status history.",
};

const durationDisplay = function durationDisplay(duration: TaskDurationResult): {
  value: { compact: string; accessible?: string };
  interrupted?: boolean;
  explanation: string;
} {
  switch (duration.kind) {
    case "completed": {
      return {
        explanation: duration.interrupted
          ? "Returned to todo or backlog after starting. Excluded from median and average."
          : "First start to last done. Includes review time and the reopened period.",
        interrupted: duration.interrupted,
        value: formatDuration(duration.milliseconds),
      };
    }
    case "unfinished": {
      return {
        explanation: "Shown when the task is done. No live timer.",
        interrupted: duration.interrupted,
        value: { compact: "Not completed" },
      };
    }
    case "excluded": {
      return {
        explanation: "Canceled tasks have no duration and are excluded from median and average.",
        interrupted: duration.interrupted,
        value: { compact: "Excluded" },
      };
    }
    case "unavailable": {
      return {
        explanation: unavailableReasons[duration.reason],
        interrupted: duration.interrupted,
        value: { compact: "Duration unavailable" },
      };
    }
    default: {
      throw new Error("Unknown task duration kind");
    }
  }
};

export const TaskDurationStrip = ({
  duration,
  pendingStatus,
}: {
  duration: TaskDurationResult;
  pendingStatus: boolean;
}) => {
  const display = pendingStatus
    ? {
        explanation: "Duration updates after the status is saved.",
        value: { compact: "Awaiting status save" },
      }
    : durationDisplay(duration);
  return (
    <section
      aria-label="Task duration"
      className="mb-5 min-h-28 border-y border-border py-4 sm:min-h-24"
    >
      <div className="flex items-start gap-3">
        <Icon name="Clock" aria-hidden className="mt-1 size-4 shrink-0 text-primary" />
        <div className="min-w-0">
          <div className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-xs text-muted-foreground">Duration</span>
            <strong
              className="text-base font-bold tabular-nums"
              aria-label={display.value.accessible}
            >
              {display.value.compact}
            </strong>
            {display.interrupted && (
              <span className="rounded-sm bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning">
                Interrupted
              </span>
            )}
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{display.explanation}</p>
        </div>
      </div>
    </section>
  );
};
