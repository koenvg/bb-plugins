import { useId } from "react";
import type { QuotaStatus } from "./contract.js";
import { visibleView } from "../account/freshness.js";
import { resetCountdown } from "./reset-countdown.js";
import { QuotaSelect } from "./quota-select.js";

export interface QuotaSummaryProps {
  view: QuotaStatus;
  now: number;
  loading?: boolean;
  ready?: boolean;
  selectedHostId: string | null;
  hosts: { id: string; name: string; status: "connected" | "disconnected" | "unknown" }[];
  onHostChange: (hostId: string | null) => void;
  onRefresh: () => void;
}
const observedText = (value: string) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
    timeZoneName: "short",
  }).format(new Date(value));
const statusText = function statusText(view: QuotaStatus, selectedHostId: string | null) {
  if (!selectedHostId) {
    return "Select a host to view Codex quota.";
  }
  if (
    [
      "auth-required",
      "auth-no-token",
      "auth-expired",
      "oauth-refresh-failed",
      "auth-unavailable",
      "credential-store-failed",
    ].includes(view.reason)
  ) {
    return "Pi Codex sign-in required or unavailable on this host.";
  }
  if (view.reason === "host-offline") {
    return "Selected host is offline. Quota unavailable.";
  }
  if (view.reason === "expired") {
    return "Observation expired. Quota unavailable.";
  }
  return "Quota unavailable. Try refreshing or check Codex Usage.";
};
const observationStatus = function observationStatus(
  observedAt: string,
  stale: boolean,
  updating: boolean | undefined,
) {
  if (updating) {
    const phase = stale ? "Stale · updating" : "Updating";
    return `${phase} · last checked ${observedText(observedAt)}`;
  }
  return stale ? `Stale · updated ${observedText(observedAt)}` : "";
};

const snapshotStatus = function snapshotStatus(
  view: QuotaStatus,
  hostId: string | null,
  ready: boolean,
  loading: boolean | undefined,
) {
  if (!ready) {
    return "";
  }
  const { snapshot } = view;
  if (!snapshot) {
    return statusText(view, hostId);
  }
  const remaining = snapshot.bindingRemainingPercent ?? null;
  return [
    remaining === null ? "Allowance unavailable" : "",
    observationStatus(snapshot.observedAt, view.state === "stale", loading),
  ]
    .filter(Boolean)
    .join(" · ");
};
export const QuotaSummary = ({
  view,
  selectedHostId,
  hosts,
  loading,
  ready = true,
  now,
  onHostChange,
  onRefresh,
}: QuotaSummaryProps) => {
  const accountNote = useId();
  const visible = visibleView(view, now);
  const snapshot = ready ? visible.snapshot : null;
  const binding = snapshot?.general.find((window) => window.id === snapshot.bindingWindowId);
  const hostLabel = selectedHostId ? "Allowance unavailable" : "No host selected";
  const missingAllowanceLabel = ready ? hostLabel : "Allowance pending";
  const status = snapshotStatus(visible, selectedHostId, ready, loading);
  const remaining = snapshot?.bindingRemainingPercent ?? null;
  return (
    <header className="flex flex-col items-start gap-3 @[32rem]:flex-row @[32rem]:justify-between">
      <section
        className="min-w-0 w-full @[32rem]:flex-1 text-xs text-muted-foreground"
        aria-label="Codex allowance summary"
        aria-busy={!ready}
      >
        <div className="flex min-w-0 items-center gap-2">
          <h2
            className="min-w-0 text-2xl font-semibold tabular-nums text-foreground sm:text-3xl"
            aria-label={remaining === null ? missingAllowanceLabel : undefined}
          >
            {remaining === null ? "—" : `${Math.round(remaining)}% remaining`}
          </h2>
          <button
            type="button"
            className="inline-flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            aria-label="Refresh allowance"
            title="Refresh allowance"
            disabled={!selectedHostId || !!loading}
            onClick={onRefresh}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5" />
            </svg>
          </button>
        </div>
        {binding && (
          <p className="mt-1">
            {resetCountdown(binding.resetAt, now)} · {binding.name} window
          </p>
        )}
        <a
          className="mt-1 inline-flex h-9 pointer-coarse:h-11 items-center leading-none font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          aria-label="Open Codex Usage"
          aria-describedby={accountNote}
          href="https://chatgpt.com/settings/usage?tab=overview"
          target="_blank"
          rel="noopener noreferrer"
        >
          Codex Usage
        </a>
        <output
          className={
            status
              ? `mt-2 ${visible.state === "stale" && !loading ? "text-destructive" : ""}`
              : "sr-only"
          }
        >
          {status}
        </output>
        <p className="sr-only" id={accountNote}>
          Browser account may differ from this host.
        </p>
      </section>
      <QuotaSelect
        aria-label="Codex host"
        containerClassName="w-full @[32rem]:w-44"
        title={hosts.find((host) => host.id === selectedHostId)?.name}
        value={selectedHostId ?? ""}
        onChange={(event) => onHostChange(event.target.value || null)}
      >
        <option value="">Select host</option>
        {hosts.map((host) => (
          <option key={host.id} value={host.id}>
            {host.name}
            {host.status === "disconnected" ? " (offline)" : ""}
          </option>
        ))}
      </QuotaSelect>
    </header>
  );
};
